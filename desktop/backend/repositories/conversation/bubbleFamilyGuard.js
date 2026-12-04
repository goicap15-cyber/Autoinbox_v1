const { normalizePreviewText } = require('../../utils/unreadGuard');

let defaultDb;
function getDefaultDb() {
  if (!defaultDb) defaultDb = require('../../database/db');
  return defaultDb;
}

let directionFlipCandidates = new Map();
const scanIdCache = new Map();
const threadGenerations = new Map();
const SCAN_ID_TTL_MS = 10 * 60 * 1000;

function cleanExpiredScanIds() {
  const now = Date.now();
  for (const [id, ts] of scanIdCache.entries()) {
    if (now - ts > SCAN_ID_TTL_MS) {
      scanIdCache.delete(id);
    }
  }
}

function shouldCommitDirectionFlip(stableMessageId, existingIsOutgoing, proposedIsOutgoing) {
  if (Number(!!existingIsOutgoing) === Number(!!proposedIsOutgoing)) {
    directionFlipCandidates.delete(stableMessageId);
    return false;
  }
  const proposed = proposedIsOutgoing ? 1 : 0;
  if (directionFlipCandidates.get(stableMessageId) === proposed) {
    directionFlipCandidates.delete(stableMessageId);
    return true;
  }
  directionFlipCandidates.set(stableMessageId, proposed);
  return false;
}

const GEOMETRY_FLIP_COOLDOWN_MS = 120 * 1000;
let geometryFlipLedger = new Map();

function geometryFlipAllowed(stableMessageId, proposedOutgoing) {
  const record = geometryFlipLedger.get(stableMessageId);
  if (!record) return true;
  if (Number(record.direction) === Number(proposedOutgoing)) return true;
  if (Date.now() - record.at > GEOMETRY_FLIP_COOLDOWN_MS) {
    geometryFlipLedger.delete(stableMessageId);
    return true;
  }
  return false;
}

function rememberGeometryFlip(stableMessageId, committedOutgoing) {
  const existing = geometryFlipLedger.get(stableMessageId);
  if (existing && Number(existing.direction) === Number(committedOutgoing)) return;
  geometryFlipLedger.set(stableMessageId, { direction: committedOutgoing ? 1 : 0, at: Date.now() });
  directionFlipCandidates.delete(stableMessageId);
  if (geometryFlipLedger.size > 500) geometryFlipLedger.delete(geometryFlipLedger.keys().next().value);
}

const shared = {
  getDefaultDb,
  directionFlipCandidates,
  scanIdCache,
  threadGenerations,
  cleanExpiredScanIds,
  shouldCommitDirectionFlip,
  geometryFlipAllowed,
  rememberGeometryFlip,
};

function createBubbleFamilyGuardMethods(ConversationRepository) {
  return {
    bubbleFamilyId(messageId) {
    return String(messageId || '')
      .replace(/__bubble_\d+$/, '')
      .replace(/^[^@]+@(?:msgr|g\.us)\.(\d{15,22})$/, '$1');
  },

    extractSnowflakeBigInt(fbMessageId) {
    const raw = String(fbMessageId || '').replace(/__bubble_\d+$/, '').replace(/_media(?:_\d+)?$/, '').trim();
    const midMatch = raw.match(/^mid\.\$([A-Za-z0-9_-]{20,44})$/);
    if (midMatch) {
      try {
        const b64 = midMatch[1].replace(/-/g, '+').replace(/_/g, '/');
        const buf = Buffer.from(b64, 'base64');
        if (buf.length >= 16) {
          const last8 = buf.readBigUInt64BE(buf.length - 8);
          const sf = (last8 & 0x03ffffffffffffffn) << 6n;
          const ts = Number(sf >> 22n);
          if (ts >= 1577836800000 && ts <= Date.now() + 86400000) return sf;
        }
      } catch (_) {}
    }
    const m = raw.match(/(?:@(?:msgr|g\.us)\.|^)(\d{15,21})$/);
    if (!m) return null;
    try {
      const sf = BigInt(m[1]);
      const ts = Number(sf >> 22n);
      if (ts >= 1577836800000 && ts <= Date.now() + 86400000) return sf;
    } catch (_) {}
    return null;
  },

    extractSnowflakeTimestampMs(fbMessageId) {
    const sf = ConversationRepository.extractSnowflakeBigInt(fbMessageId);
    return sf !== null ? Number(sf >> 22n) : 0;
  },

    bubbleOccurrenceId(messageId) {
    const value = String(messageId || '');
    const match = value.match(/__bubble_(\d+)$/);
    return match ? Number(match[1]) : 0;
  },

    findEquivalentBubbleMessage({ threadId, fbMessageId, content, isOutgoing, timestampMs }, database = getDefaultDb()) {
    const messageId = String(fbMessageId || '');
    if (!messageId) return null;
    const familyId = this.bubbleFamilyId(messageId);
    const rows = database.prepare(`
      SELECT id, fb_message_id, client_message_id, timestamp_ms
      FROM messages
      WHERE thread_id = ? AND COALESCE(content, '') = COALESCE(?, '') AND is_outgoing = ?
        AND (? <= 0 OR COALESCE(timestamp_ms, 0) <= 0 OR ABS(timestamp_ms - ?) <= 2000)
      ORDER BY id DESC LIMIT 30
    `).all(threadId, content ?? '', isOutgoing ? 1 : 0, Number(timestampMs) || 0, Number(timestampMs) || 0);
    const occurrenceId = this.bubbleOccurrenceId(messageId);
    return rows.find((row) => this.bubbleFamilyId(row.fb_message_id) === familyId
      && this.bubbleOccurrenceId(row.fb_message_id) === occurrenceId) || null;
  },

    findEquivalentCrossSourceMessage({ threadId, fbMessageId, content, mediaUrl, isOutgoing, timestampMs }, database = getDefaultDb()) {
    const incomingId = String(fbMessageId || '');
    if (!threadId || !incomingId) return null;
    const isSynthetic = (value) => /^(?:dom_|sidebar_preview_)/.test(String(value || ''));
    const observedTimestamp = Number(timestampMs) || 0;
    const rows = database.prepare(`
      SELECT id, fb_message_id, client_message_id, timestamp_ms
      FROM messages
      WHERE thread_id = ? AND is_outgoing = ?
        AND (
          (? IS NOT NULL AND ? <> '' AND media_url = ?)
          OR ((? IS NULL OR ? = '') AND COALESCE(content, '') = COALESCE(?, ''))
        )
        AND (? <= 0 OR COALESCE(timestamp_ms, 0) <= 0 OR ABS(timestamp_ms - ?) <= 90000)
      ORDER BY id DESC LIMIT 10
    `).all(threadId, isOutgoing ? 1 : 0,
      mediaUrl || null, mediaUrl || null, mediaUrl || null,
      mediaUrl || null, mediaUrl || null, content ?? '',
      observedTimestamp, observedTimestamp);
    return rows.find((row) => isSynthetic(incomingId) !== isSynthetic(row.fb_message_id)) || null;
  },

    dedupeBubbleFamilyMessages(messages = []) {
    const result = [];
    const indexes = new Map();
    for (const message of messages) {
      const key = [
        this.bubbleFamilyId(message.fb_message_id),
        this.bubbleOccurrenceId(message.fb_message_id),
        message.is_outgoing ? 1 : 0,
        String(message.content || ''),
        String(message.media_type || 'text')
      ].join('\u0000');
      const existingIndex = indexes.get(key);
      if (existingIndex === undefined) {
        indexes.set(key, result.length);
        result.push(message);
        continue;
      }
      const existing = result[existingIndex];
      const existingIsBase = this.bubbleFamilyId(existing.fb_message_id) === String(existing.fb_message_id || '');
      const currentIsBase = this.bubbleFamilyId(message.fb_message_id) === String(message.fb_message_id || '');
      if ((!existing.client_message_id && message.client_message_id) || (!existingIsBase && currentIsBase)) {
        result[existingIndex] = message;
      }
    }
    return result;
  },

    promoteSidebarPreview({ threadId, fbMessageId, content, isOutgoing }, database = getDefaultDb()) {
    if (!threadId || !fbMessageId || !content || String(fbMessageId).startsWith('sidebar_preview_')) return null;
    const candidates = database.prepare(`
      SELECT id, fb_message_id FROM messages
      WHERE thread_id = ? AND fb_message_id LIKE 'sidebar_preview_%'
        AND is_outgoing = ? AND COALESCE(content, '') = COALESCE(?, '')
      ORDER BY id DESC LIMIT 2
    `).all(threadId, isOutgoing ? 1 : 0, content);
    let chosen = candidates.length === 1 ? candidates[0] : null;
    if (!chosen) {
      // Messenger can truncate long sidebar previews, so the stored preview text
      // may be a prefix of the real message text. Require a long-enough prefix
      // and exactly one candidate so a short repeat ("ok") can never claim it.
      const incomingText = String(content).trim();
      if (incomingText.length >= 24) {
        const previews = database.prepare(`
          SELECT id, fb_message_id, content FROM messages
          WHERE thread_id = ? AND fb_message_id LIKE 'sidebar_preview_%' AND is_outgoing = ?
          ORDER BY id DESC LIMIT 20
        `).all(threadId, isOutgoing ? 1 : 0);
        const matches = previews.filter((row) => {
          const previewText = String(row.content || '').trim().replace(/(?:\u2026|\.{3})$/, '').trimEnd();
          return previewText.length >= 24 && incomingText.startsWith(previewText);
        });
        if (matches.length === 1) chosen = matches[0];
      }
    }
    if (!chosen) return null;
    try {
      database.prepare('UPDATE messages SET fb_message_id = ? WHERE id = ?').run(String(fbMessageId), chosen.id);
      return { id: chosen.id, previousFbMessageId: chosen.fb_message_id, fbMessageId: String(fbMessageId) };
    } catch (_) {
      return null;
    }
  },

    absorbMatchedSidebarPreviews(threadId, realContents, database = getDefaultDb()) {
    if (!threadId || !Array.isArray(realContents)) return 0;
    // unreadGuard.normalizePreviewText không lowercase - absorb gói thêm để
    // bắt biến thể hoa/thường sidebar hay trôi ("Jjjjjj" vs "jjjjjj").
    const norm = (text) => {
      const cleaned = normalizePreviewText(text);
      return cleaned ? cleaned.toLocaleLowerCase('vi-VN') : '';
    };
    const normalized = [...new Set(realContents.map(norm).filter(Boolean))];
    if (!normalized.length) return 0;
    const previews = database.prepare(`
      SELECT id, content FROM messages
      WHERE thread_id = ? AND fb_message_id LIKE 'sidebar_preview_%'
    `).all(threadId);
    if (!previews.length) return 0;
    const deletePreview = database.prepare('DELETE FROM messages WHERE id = ?');
    let absorbed = 0;
    for (const preview of previews) {
      const previewText = norm(preview.content);
      if (previewText && normalized.includes(previewText)) {
        deletePreview.run(preview.id);
        absorbed += 1;
      }
    }
    return absorbed;
  },

    hasNewerOutgoingAfterMatchingIncoming(threadId, content, database = getDefaultDb()) {
    if (!threadId || !content) return false;
    return Boolean(database.prepare(`
      SELECT 1
      FROM messages incoming
      WHERE incoming.thread_id = ? AND incoming.is_outgoing = 0
        AND incoming.fb_message_id NOT LIKE 'sidebar_preview_%'
        AND COALESCE(incoming.content, '') = COALESCE(?, '')
        AND EXISTS (
          SELECT 1 FROM messages outgoing
          WHERE outgoing.thread_id = incoming.thread_id AND outgoing.is_outgoing = 1
            AND (
              COALESCE(outgoing.timestamp_ms, 0) > COALESCE(incoming.timestamp_ms, 0)
              OR (COALESCE(outgoing.timestamp_ms, 0) = COALESCE(incoming.timestamp_ms, 0) AND outgoing.id > incoming.id)
            )
        )
      ORDER BY incoming.id DESC LIMIT 1
    `).get(threadId, content));
  },

    hasRecentMatchingOutgoing(threadId, content, database = getDefaultDb(), options = {}) {
    const normalizedContent = String(content || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
    if (!threadId || !normalizedContent) return false;
    const nowMs = Number(options.nowMs) || Date.now();
    const windowMs = Math.max(1000, Number(options.windowMs) || 120000);
    const configuredFutureTolerance = Number(options.futureToleranceMs);
    const futureToleranceMs = Math.max(0, Number.isFinite(configuredFutureTolerance) ? configuredFutureTolerance : 30000);
    const lowerBound = nowMs - windowMs;
    const upperBound = nowMs + futureToleranceMs;
    const candidates = database.prepare(`
      SELECT content, timestamp_ms, created_at
      FROM messages
      WHERE thread_id = ? AND is_outgoing = 1
        AND (media_type IS NULL OR media_type = 'text')
        AND (
          COALESCE(timestamp_ms, 0) BETWEEN ? AND ?
          OR COALESCE(CAST(strftime('%s', created_at) AS INTEGER) * 1000, 0) BETWEEN ? AND ?
        )
      ORDER BY id DESC LIMIT 30
    `).all(threadId, lowerBound, upperBound, lowerBound, upperBound);
    return candidates.some((row) => String(row.content || '')
      .replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN') === normalizedContent);
  },

    hasMatchingOutgoingText(threadId, content, database = getDefaultDb()) {
    const normalizedContent = String(content || '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN');
    if (!threadId || !normalizedContent) return false;
    const candidates = database.prepare(`
      SELECT content
      FROM messages
      WHERE thread_id = ? AND is_outgoing = 1
        AND (media_type IS NULL OR media_type = 'text')
      ORDER BY id DESC LIMIT 100
    `).all(threadId);
    return candidates.some((row) => String(row.content || '')
      .replace(/\s+/g, ' ').trim().toLocaleLowerCase('vi-VN') === normalizedContent);
  },

    collapseFlippedBubbleSiblings(threadId, insertedMessageId, content, database = getDefaultDb()) {
    const familyId = String(insertedMessageId || '').replace(/__bubble_\d+$/, '');
    if (!threadId || familyId.length < 12) return 0;
    const normalized = String(content || '').replace(/\s+/g, ' ').trim();
    if (!normalized) return 0;
    if (/^(?=[\s\S]*\p{Extended_Pictographic})[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(normalized)) return 0;
    const baseRow = database.prepare(`
      SELECT is_outgoing, content, media_type, media_url FROM messages
      WHERE thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE '%.' || ?)
      ORDER BY id DESC LIMIT 1
    `).get(threadId, familyId, familyId);
    if (!baseRow) return 0;
    if (String(baseRow.content || '').replace(/\s+/g, ' ').trim() !== normalized) return 0;
    if (baseRow.media_type && baseRow.media_type !== 'text') return 0;
    const flippedRows = database.prepare(`
      SELECT id, fb_message_id, content, media_type, media_url FROM messages
      WHERE thread_id = ? AND is_outgoing != ?
    `).all(threadId, Number(baseRow.is_outgoing) ? 1 : 0);
    let deleted = 0;
    for (const row of flippedRows) {
      const rowId = String(row.fb_message_id || '');
      if (!rowId.startsWith(`${familyId}__bubble_`)) continue;
      if (row.media_type && row.media_type !== 'text') continue;
      if (row.media_url) continue;
      if (String(row.content || '').replace(/\s+/g, ' ').trim() !== normalized) continue;
      database.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
      deleted += 1;
    }
    return deleted;
  },

    _resetDirectionFlipTracking() {
    directionFlipCandidates = new Map();
    geometryFlipLedger = new Map();
  }
  };
}

module.exports = { shared, createBubbleFamilyGuardMethods };
