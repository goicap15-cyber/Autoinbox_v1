/**
 * PhoneCaptureService.js (spec 035)
 * Idempotent transaction that turns a first-time-persisted incoming
 * customer message into durable phone-capture evidence, filling an empty
 * contact phone without ever overwriting a manual/legacy/already-selected
 * value. Pure persistence - callers (server.js) own emitting any live
 * event, matching how OutboundConfirmationService is used elsewhere.
 */

let defaultDb;
function getDefaultDb() {
  if (!defaultDb) defaultDb = require('../database/db');
  return defaultDb;
}

const { findPhoneNumbers, RULE_VERSION, INTL_RULE_VERSION } = require('../utils/vietnamPhone');
const { resolveInternalThreadId } = require('../utils/threadIdResolver');
const ContactPhoneCaptureRepository = require('../repositories/ContactPhoneCaptureRepository');

function parseDbTimestampMs(value) {
  if (!value) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 ? value : 0;
  const raw = String(value).trim();
  if (!raw) return 0;
  if (/^\d{10,13}$/.test(raw)) {
    const n = Number(raw);
    return raw.length === 10 ? n * 1000 : n;
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw) ? `${raw}Z` : raw;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function classifyPhoneAge({
  messageTimestampMs = 0,
  capturedAt = null,
  sourceCreatedAt = null,
  accountCreatedAt = null,
  isSuperseded = false,
  phoneSource = null,
} = {}) {
  if (phoneSource === 'manual') {
    return { category: 'manual', label: 'Nhập tay' };
  }
  if (isSuperseded) {
    return { category: 'old', label: 'Số cũ' };
  }
  const todayStartMs = new Date().setHours(0, 0, 0, 0);
  const baselineMs = parseDbTimestampMs(sourceCreatedAt) || parseDbTimestampMs(accountCreatedAt) || 0;
  const msgTs = Number(messageTimestampMs) > 0
    ? Number(messageTimestampMs)
    : parseDbTimestampMs(capturedAt);

  if (msgTs <= 0) {
    return phoneSource === 'legacy'
      ? { category: 'old', label: 'Số cũ' }
      : { category: 'new', label: 'Số mới' };
  }

  // Số khách nhắn trong ngày hôm nay hoặc sau khi kết nối Page/tài khoản vào CRM -> Số mới.
  // Số có sẵn trong lịch sử tin nhắn từ các ngày trước khi cài/kết nối Page -> Số cũ.
  if (msgTs >= todayStartMs || (baselineMs > 0 && msgTs >= baselineMs - 5 * 60 * 1000)) {
    return { category: 'new', label: 'Số mới' };
  }
  return { category: 'old', label: 'Số cũ' };
}

class PhoneCaptureService {
  /**
   * @param {object} params
   * @param {string} params.threadId - raw thread id as reported by the
   *   inbound message (may be a bare PSID for personal-Messenger DOM
   *   observations - resolved to the CRM's internal thread_id before any
   *   write, exactly like OutboundConfirmationService already does).
   * @param {string} params.accountId
   * @param {string} params.messageId - stable source message identity
   *   (fb_message_id). Required - no identity, no capture.
   * @param {string} params.content - already-cleaned incoming message text.
   * @param {number} [params.messageTimestampMs]
   * @param {object} [options]
   * @param {object} [options.database]
   * @returns {{ threadId: string|null, captures: object[] }} captures newly
   *   inserted or replayed for this message (empty array if nothing valid
   *   was found or the message/content was missing).
   */
  static processIncomingMessage(
    { threadId: rawThreadId, accountId, messageId, content, messageTimestampMs },
    { database = getDefaultDb() } = {}
  ) {
    if (!messageId || !content) return { threadId: null, captures: [], createdCaptures: [] };
    const found = findPhoneNumbers(content);
    if (found.length === 0) return { threadId: null, captures: [], createdCaptures: [] };

    const threadId = resolveInternalThreadId(database, accountId, rawThreadId);
    const capturedAt = new Date(Number(messageTimestampMs) || Date.now()).toISOString();
    const captures = [];
    const createdCaptures = [];

    const txn = database.transaction(() => {
      for (const candidate of found) {
        const { row, created } = ContactPhoneCaptureRepository.insertIfNew({
          threadId,
          normalizedPhone: candidate.normalized,
          rawPhone: candidate.raw,
          messageId,
          messageTimestampMs: Number(messageTimestampMs) || 0,
          ruleVersion: candidate.country ? INTL_RULE_VERSION : RULE_VERSION
        }, database);

        if (!created) {
          // Replay of an already-processed (message_id, normalized_phone)
          // pair - nothing new to persist or select (FR-004/SC-005).
          captures.push(row);
          continue;
        }

        // Fill an empty contact phone; COALESCE(NULLIF(contacts.phone, ''), ...)
        // keeps whatever the contact already has whenever it's non-empty -
        // manual, legacy or a previously selected capture always wins over
        // this new one (FR-006). Mirrors the exact guard the code this
        // replaces already used, just with the priority flipped: automated
        // capture may only fill a gap, never overwrite.
        database.prepare(`
          INSERT INTO contacts (thread_id, phone, phone_source, phone_capture_id, phone_captured_at)
          VALUES (?, ?, 'message_capture', ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET
            phone = COALESCE(NULLIF(contacts.phone, ''), excluded.phone),
            phone_source = CASE WHEN contacts.phone IS NULL OR contacts.phone = '' THEN excluded.phone_source ELSE contacts.phone_source END,
            phone_capture_id = CASE WHEN contacts.phone IS NULL OR contacts.phone = '' THEN excluded.phone_capture_id ELSE contacts.phone_capture_id END,
            phone_captured_at = CASE WHEN contacts.phone IS NULL OR contacts.phone = '' THEN excluded.phone_captured_at ELSE contacts.phone_captured_at END
        `).run(threadId, candidate.normalized, row.id, capturedAt);

        const nowSelected = database.prepare(
          'SELECT phone_capture_id FROM contacts WHERE thread_id = ?'
        ).get(threadId);
        const selectionState = nowSelected && nowSelected.phone_capture_id === row.id ? 'selected' : 'candidate';
        ContactPhoneCaptureRepository.setSelectionState(row.id, selectionState, database);
        row.selection_state = selectionState;
        captures.push(row);
        createdCaptures.push(row);
      }
    });
    txn();

    return { threadId, captures, createdCaptures };
  }

  /**
   * Read-side view matching contracts/phone-capture.md's contact payload
   * shape: current selected phone + provenance, plus dated candidates
   * (every capture whose normalized value differs from the selected one).
   */
  static getContactPhoneView(threadId, database = getDefaultDb()) {
    const contact = database.prepare(
      'SELECT phone, phone_source, phone_capture_id, phone_captured_at FROM contacts WHERE thread_id = ?'
    ).get(threadId);
    let threadOrigin = null;
    try {
      threadOrigin = database.prepare(`
        SELECT s.created_at AS source_created_at, a.created_at AS account_created_at
        FROM threads t
        LEFT JOIN inbox_sources s ON s.id = t.source_id
        LEFT JOIN accounts a ON a.id = t.account_id
        WHERE t.id = ?
      `).get(threadId);
    } catch (_) {}

    const allCaptures = ContactPhoneCaptureRepository.listForThread(threadId, database);
    const maxCaptureTs = allCaptures.reduce(
      (maxTs, item) => Math.max(maxTs, Number(item.message_timestamp_ms) || parseDbTimestampMs(item.detected_at)),
      0
    );

    const annotateCapture = (capture) => {
      if (!capture) return null;
      const capTs = Number(capture.message_timestamp_ms) || parseDbTimestampMs(capture.detected_at);
      const hasNewerDistinctPhone = allCaptures.some(
        (other) => other.normalized_phone !== capture.normalized_phone
          && (Number(other.message_timestamp_ms) || parseDbTimestampMs(other.detected_at)) > capTs + 1000
      );
      const age = classifyPhoneAge({
        messageTimestampMs: capture.message_timestamp_ms,
        capturedAt: capture.detected_at,
        sourceCreatedAt: threadOrigin?.source_created_at,
        accountCreatedAt: threadOrigin?.account_created_at,
        isSuperseded: hasNewerDistinctPhone,
        phoneSource: 'message_capture',
      });
      return {
        ...capture,
        phone_category: age.category,
        phone_category_label: age.label,
      };
    };

    const annotatedAll = allCaptures.map(annotateCapture);
    const selectedCapture = contact && contact.phone_capture_id
      ? annotatedAll.find((c) => c.id === contact.phone_capture_id) || null
      : null;

    // Deduplicate candidate phones by normalized_phone (keep latest capture per number)
    const seenCandidatePhones = new Set();
    if (contact?.phone) seenCandidatePhones.add(String(contact.phone));
    const candidates = [];
    for (const c of annotatedAll) {
      if (!c || seenCandidatePhones.has(String(c.normalized_phone))) continue;
      seenCandidatePhones.add(String(c.normalized_phone));
      candidates.push(c);
    }

    let primaryCategory = null;
    let primaryCategoryLabel = null;
    if (contact && contact.phone) {
      if (selectedCapture) {
        primaryCategory = selectedCapture.phone_category;
        primaryCategoryLabel = selectedCapture.phone_category_label;
      } else {
        const primaryTs = parseDbTimestampMs(contact.phone_captured_at);
        const isSuperseded = primaryTs > 0 && maxCaptureTs > primaryTs + 1000 && candidates.length > 0;
        const age = classifyPhoneAge({
          messageTimestampMs: primaryTs,
          capturedAt: contact.phone_captured_at,
          sourceCreatedAt: threadOrigin?.source_created_at,
          accountCreatedAt: threadOrigin?.account_created_at,
          isSuperseded,
          phoneSource: contact.phone_source,
        });
        primaryCategory = age.category;
        primaryCategoryLabel = age.label;
      }
    }

    return {
      phone: contact ? contact.phone : null,
      phone_source: contact ? contact.phone_source : null,
      phone_captured_at: contact ? contact.phone_captured_at : null,
      phone_category: primaryCategory,
      phone_category_label: primaryCategoryLabel,
      phone_capture: selectedCapture,
      phone_candidates: candidates
    };
  }
}

PhoneCaptureService.classifyPhoneAge = classifyPhoneAge;
PhoneCaptureService.parseDbTimestampMs = parseDbTimestampMs;

module.exports = PhoneCaptureService;
