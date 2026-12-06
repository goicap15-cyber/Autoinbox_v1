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
        const incomingTsMs = Number(messageTimestampMs) || 0;
        const { row, created } = ContactPhoneCaptureRepository.insertIfNew({
          threadId,
          normalizedPhone: candidate.normalized,
          rawPhone: candidate.raw,
          messageId,
          messageTimestampMs: incomingTsMs,
          ruleVersion: candidate.country ? INTL_RULE_VERSION : RULE_VERSION
        }, database);

        if (!created) {
          captures.push(row);
          continue;
        }

        const existingContact = database.prepare(
          'SELECT phone, phone_source, phone_capture_id, phone_captured_at FROM contacts WHERE thread_id = ?'
        ).get(threadId);
        const hasExistingPhone = Boolean(existingContact && String(existingContact.phone || '').trim());

        let shouldPromoteToPrimary = !hasExistingPhone;
        if (hasExistingPhone && existingContact.phone_source === 'message_capture') {
          let currentPrimaryTsMs = 0;
          if (existingContact.phone_capture_id) {
            const prevCap = ContactPhoneCaptureRepository.getById(existingContact.phone_capture_id, database);
            currentPrimaryTsMs = Number(prevCap?.message_timestamp_ms) || parseDbTimestampMs(prevCap?.detected_at);
          }
          if (!currentPrimaryTsMs) {
            currentPrimaryTsMs = parseDbTimestampMs(existingContact.phone_captured_at);
          }
          // Ưu tiên SĐT mới nhất lên đầu: tin mới hơn (timestamp lớn hơn) tự động thay lên SĐT chính,
          // đẩy số cũ xuống danh sách phụ bên dưới; tin lịch sử cũ hơn quét sau không bao giờ đè số mới.
          if (incomingTsMs > 0 && incomingTsMs > currentPrimaryTsMs) {
            shouldPromoteToPrimary = true;
          }
        }

        if (!existingContact) {
          database.prepare(`
            INSERT INTO contacts (thread_id, phone, phone_source, phone_capture_id, phone_captured_at)
            VALUES (?, ?, 'message_capture', ?, ?)
          `).run(threadId, candidate.normalized, row.id, capturedAt);
        } else if (shouldPromoteToPrimary) {
          if (existingContact.phone_capture_id && existingContact.phone_capture_id !== row.id) {
            database.prepare(
              "UPDATE contact_phone_captures SET selection_state = 'candidate' WHERE id = ? AND selection_state = 'selected'"
            ).run(existingContact.phone_capture_id);
          }
          database.prepare(`
            UPDATE contacts
            SET phone = ?, phone_source = 'message_capture', phone_capture_id = ?, phone_captured_at = ?
            WHERE thread_id = ?
          `).run(candidate.normalized, row.id, capturedAt, threadId);
        }

        const selectionState = shouldPromoteToPrimary ? 'selected' : 'candidate';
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
   * Đồng bộ lại toàn bộ liên hệ dùng message_capture để SĐT mới nhất luôn nằm trên đầu,
   * các SĐT cũ hơn tự động được đẩy xuống danh sách phụ bên dưới.
   */
  static reconcileNewestSelectedPhones(database = getDefaultDb()) {
    let promoted = 0;
    try {
      const rows = database.prepare(`
        SELECT c.thread_id, c.phone, c.phone_capture_id
        FROM contacts c
        WHERE c.phone_source = 'message_capture'
          AND EXISTS (SELECT 1 FROM contact_phone_captures pc WHERE pc.thread_id = c.thread_id)
      `).all();
      const txn = database.transaction(() => {
        for (const c of rows) {
          const captures = ContactPhoneCaptureRepository.listForThread(c.thread_id, database);
          if (!captures.length) continue;
          const newest = captures[0];
          if (!newest || (c.phone === newest.normalized_phone && c.phone_capture_id === newest.id)) continue;
          const newestTs = Number(newest.message_timestamp_ms) || parseDbTimestampMs(newest.detected_at) || Date.now();
          database.prepare(
            "UPDATE contact_phone_captures SET selection_state = 'candidate' WHERE thread_id = ? AND selection_state = 'selected' AND id != ?"
          ).run(c.thread_id, newest.id);
          database.prepare(
            "UPDATE contact_phone_captures SET selection_state = 'selected' WHERE id = ?"
          ).run(newest.id);
          database.prepare(`
            UPDATE contacts
            SET phone = ?, phone_capture_id = ?, phone_captured_at = ?
            WHERE thread_id = ? AND phone_source = 'message_capture'
          `).run(newest.normalized_phone, newest.id, new Date(newestTs).toISOString(), c.thread_id);
          promoted += 1;
        }
      });
      txn();
    } catch (_) {}
    return promoted;
  }

  /**
   * Read-side view matching contracts/phone-capture.md's contact payload
   * shape: current selected phone + provenance, plus dated candidates
   * (every older/other capture ordered newest -> oldest below the primary phone).
   */
  static getContactPhoneView(threadId, database = getDefaultDb()) {
    const contact = database.prepare(
      'SELECT phone, phone_source, phone_capture_id, phone_captured_at FROM contacts WHERE thread_id = ?'
    ).get(threadId);
    const allCaptures = ContactPhoneCaptureRepository.listForThread(threadId, database);
    const selectedCapture = contact && contact.phone_capture_id
      ? allCaptures.find((c) => c.id === contact.phone_capture_id) || null
      : null;

    // Deduplicate candidate phones by normalized_phone (keep latest capture per number, ordered newest -> oldest)
    const seenCandidatePhones = new Set();
    if (contact?.phone) seenCandidatePhones.add(String(contact.phone));
    const candidates = [];
    for (const c of allCaptures) {
      if (!c || seenCandidatePhones.has(String(c.normalized_phone))) continue;
      seenCandidatePhones.add(String(c.normalized_phone));
      candidates.push(c);
    }

    return {
      phone: contact ? contact.phone : null,
      phone_source: contact ? contact.phone_source : null,
      phone_captured_at: contact ? contact.phone_captured_at : null,
      phone_capture: selectedCapture,
      phone_candidates: candidates
    };
  }
}

PhoneCaptureService.classifyPhoneAge = classifyPhoneAge;
PhoneCaptureService.parseDbTimestampMs = parseDbTimestampMs;

module.exports = PhoneCaptureService;
