import {
  extractBareSnowflakeId,
  extractSnowflakeTimestampMs,
  messageTime,
  sortMessagesChronologically,
  messageIdentities,
  filterRenderableMessages,
} from '../models/index.js';

// Live chat is append-only. Database/history snapshots are completeness
// updates, not a reason to rebuild and sort the visible conversation. Keep
// every bubble already on screen at its exact array position, patch it only
// when the same durable identity is observed, then append genuinely unseen
// rows in the order supplied by the backend.
/**
 * Preserves an existing non-empty caption/text when a synced media DOM row
 * or confirmation update arrives with an empty content string.
 */
export function resolveMergedMessageContent(incoming, existing) {
  const incomingContent = incoming?.content;
  const existingContent = existing?.content;
  if (String(incomingContent || '').trim()) return incomingContent;
  const hasMedia = Boolean(
    incoming?.attachment_id || existing?.attachment_id ||
    incoming?.local_media_path || existing?.local_media_path ||
    incoming?.media_url || existing?.media_url ||
    (incoming?.media_type && incoming.media_type !== 'text') ||
    (existing?.media_type && existing.media_type !== 'text')
  );
  if (hasMedia && String(existingContent || '').trim()) {
    return existingContent;
  }
  return incomingContent ?? existingContent;
}

const mergeMessagesWithoutReordering = (existing = [], incoming = []) => {
  const cleanIncoming = filterRenderableMessages(incoming);
  if (!existing.length) return sortMessagesChronologically(cleanIncoming);
  const result = filterRenderableMessages(existing);
  let newestVisibleSequence = existing.reduce((maximum, message) => {
    const sequence = Number(message?.sequence_order ?? message?.id);
    return Number.isFinite(sequence) ? Math.max(maximum, sequence) : maximum;
  }, Number.NEGATIVE_INFINITY);
  const indexByIdentity = new Map();
  result.forEach((message, index) => messageIdentities(message).forEach((key) => indexByIdentity.set(key, index)));

  cleanIncoming.forEach((message) => {
    let matchedIndex = messageIdentities(message)
      .map((key) => indexByIdentity.get(key))
      .find((index) => index !== undefined);
    const msgFbId = String(message?.fb_message_id || '');
    if (matchedIndex === undefined && message?.is_outgoing && (msgFbId.startsWith('mid.') || msgFbId.includes('@msgr.'))) {
      const incomingText = String(message.content || '').trim();
      const incomingAt = Number(message.timestamp_ms) || Date.parse(message.created_at || '') || 0;
      const optimisticIdx = result.findIndex((candidate) => {
        if (!candidate?.is_outgoing) return false;
        const candFbId = String(candidate?.fb_message_id || '');
        const candClientId = String(candidate?.client_message_id || '');
        const hasOfficialFbId = candFbId.startsWith('mid.') || candFbId.includes('@msgr.');
        const isTemporary = !hasOfficialFbId && (Boolean(candClientId) || candFbId.startsWith('pending_') || !candFbId);
        if (!isTemporary) return false;
        if (String(candidate.content || '').trim() !== incomingText) return false;
        const candidateAt = Number(candidate.timestamp_ms) || Date.parse(candidate.created_at || '') || 0;
        if (incomingAt && candidateAt && incomingAt < candidateAt - 15000) return false;
        return !incomingAt || !candidateAt || Math.abs(incomingAt - candidateAt) <= 120000;
      });
      if (optimisticIdx >= 0) {
        matchedIndex = optimisticIdx;
      }
    }
    if (matchedIndex === undefined) {
      const incomingSequence = Number(message?.sequence_order ?? message?.id);
      const previousId = String(message?.dom_previous_message_id || '');
      const nextId = String(message?.dom_next_message_id || '');
      const previousIndex = message?.dom_position_confirmed && previousId
        ? result.findIndex((candidate) => String(candidate?.fb_message_id || '') === previousId)
        : -1;
      const nextIndex = message?.dom_position_confirmed && nextId
        ? result.findIndex((candidate) => String(candidate?.fb_message_id || '') === nextId)
        : -1;
      if (previousIndex >= 0 || nextIndex >= 0) {
        const insertAt = previousIndex >= 0 ? previousIndex + 1 : nextIndex;
        result.splice(insertAt, 0, message);
        indexByIdentity.clear();
        result.forEach((candidate, index) => messageIdentities(candidate)
          .forEach((key) => indexByIdentity.set(key, index)));
        if (Number.isFinite(incomingSequence)) newestVisibleSequence = Math.max(newestVisibleSequence, incomingSequence);
        return;
      }
      // Missing older rows are completeness backfill, not a new arrival.
      // Insert it at its durable sequence without rebuilding/re-sorting the
      // rest of the live chat. This must apply to text too; otherwise a blank
      // conversation only becomes visible after the operator sends a new
      // message, and the fetched older rows end up in the wrong place.
      if (Number.isFinite(newestVisibleSequence) && Number.isFinite(incomingSequence)
        && incomingSequence <= newestVisibleSequence) {
        const insertAt = result.findIndex((candidate) => {
          const candidateSequence = Number(candidate?.sequence_order ?? candidate?.id);
          return Number.isFinite(candidateSequence) && candidateSequence > incomingSequence;
        });
        result.splice(insertAt >= 0 ? insertAt : result.length, 0, message);
        indexByIdentity.clear();
        result.forEach((candidate, index) => messageIdentities(candidate)
          .forEach((key) => indexByIdentity.set(key, index)));
        return;
      }
      const appendedIndex = result.length;
      result.push(message);
      if (Number.isFinite(incomingSequence)) newestVisibleSequence = Math.max(newestVisibleSequence, incomingSequence);
      messageIdentities(message).forEach((key) => indexByIdentity.set(key, appendedIndex));
      return;
    }
    const previous = result[matchedIndex];
    const incomingStatus = String(message?.delivery_status || message?.status || '').toLowerCase();
    const incomingIsTerminalSuccess = ['sent', 'delivered', 'read'].includes(incomingStatus);
    const mergedAttachmentId = message.attachment_id || previous.attachment_id;
    result[matchedIndex] = {
      ...previous,
      ...message,
      content: resolveMergedMessageContent(message, previous),
      client_message_id: message.client_message_id || previous.client_message_id,
      attachment_id: mergedAttachmentId,
      local_media_path: mergedAttachmentId ? null : (message.local_media_path || previous.local_media_path),
      media_url: previous.attachment_id ? (previous.media_url || message.media_url) : (message.media_url || previous.media_url),
      status: incomingIsTerminalSuccess
        ? incomingStatus
        : (message.status || message.delivery_status || previous.status),
      delivery_status: incomingIsTerminalSuccess
        ? incomingStatus
        : (message.delivery_status || message.status || previous.delivery_status),
      error: incomingIsTerminalSuccess ? null : (message.error ?? previous.error),
      ui_render_key: previous.ui_render_key || message.ui_render_key,
      ui_position_locked: previous.ui_position_locked || message.ui_position_locked,
      order_anchor_ms: previous.order_anchor_ms,
      sequence_order: message.sequence_order ?? previous.sequence_order
    };
    messageIdentities(result[matchedIndex]).forEach((key) => indexByIdentity.set(key, matchedIndex));
  });
  return sortMessagesChronologically(result);
};

// Snapshot DB trả về đúng thứ tự chuẩn hóa, nhưng merge append-only có thể
// đã "đóng băng" một thứ tự sai trên màn hình. Nếu thứ tự các tin đang hiển
// thị lệch với thứ tự DB trả về thì sắp lại theo thời gian để tự lành.
const snapshotOrderConflicts = (existing = [], incoming = []) => {
  const positionByIdentity = new Map();
  existing.forEach((message, index) => {
    messageIdentities(message).forEach((key) => {
      if (!positionByIdentity.has(key)) positionByIdentity.set(key, index);
    });
  });
  let lastSeen = -1;
  for (const message of incoming) {
    const key = messageIdentities(message).find((candidate) => positionByIdentity.has(candidate));
    if (key === undefined) continue;
    const position = positionByIdentity.get(key);
    if (position < lastSeen) return true;
    lastSeen = position;
  }
  return false;
};

const mergeSnapshotSelfHealing = (existing = [], incoming = []) => {
  const cleanIncoming = filterRenderableMessages(incoming);
  if (!existing.length) return sortMessagesChronologically(cleanIncoming);
  const merged = mergeMessagesWithoutReordering(existing, cleanIncoming);
  if (snapshotOrderConflicts(existing, cleanIncoming)) {
    return sortMessagesChronologically(merged);
  }
  return merged;
};

const isSyntheticId = (messageOrId) => {
  const id = typeof messageOrId === 'string'
    ? messageOrId
    : String(messageOrId?.fb_message_id || messageOrId?.id || '');
  return !id || /^(?:dom_|history_|sidebar_preview_|pending_|network_|websocket_|mercury_|xhr_)/i.test(id) || (!id.startsWith('mid.') && !id.startsWith('m_'));
};

// A CRM text send can briefly arrive twice: once as the local/client row and
// once as Messenger's DOM row carrying only an fb_message_id. Merge only that
// asymmetric pair. Two real sends both have their own client_message_id, so
// repeated identical messages are intentionally preserved.
const reconcileOutgoingTextEchoes = (items = []) => {
  const result = [];
  const normalizedText = (message) => String(message?.content || '')
    .replace(/[\u200B-\u200D\uFEFF\u2060]/g, '')
    .replace(/\s+/g, ' ').trim();
  const isPlainText = (message) => !(
    message?.attachment_id || message?.media_url || message?.local_media_path
    || (message?.media_type && message.media_type !== 'text')
  );
  // SQLite/network payloads may encode the flag as 0/1 or as a string. Never
  // use JavaScript truthiness here: Boolean("0") is true and was the reason
  // an incoming history echo could survive the old filter.
  const isOutgoing = (message) => message?.is_outgoing === true
    || message?.is_outgoing === 1
    || String(message?.is_outgoing || '').toLowerCase() === 'true'
    || String(message?.is_outgoing || '') === '1';
  const outgoingTextKeys = new Set(items
    .filter((message) => isOutgoing(message) && isPlainText(message) && normalizedText(message))
    .map((message) => normalizedText(message).toLocaleLowerCase('vi-VN')));
  const hasNativeMid = (message) => {
    const mid = String(message?.fb_message_id || '');
    return Boolean(mid) && !mid.startsWith('sidebar_preview_') && !mid.startsWith('dom_');
  };
  const withoutIncomingEchoes = items.filter((message) => {
    if (isOutgoing(message) || !isPlainText(message)) return true;
    // Tin khách mang MID THẬT là tin thật của Facebook: hai mid khác nhau =
    // hai tin nhắn khác nhau, KỂ CẢ nội dung trùng (hoa/thường) với tin
    // operator đã gửi ("alo" vs "Alo" - reproduce 2026-10-07 14:58: 2 tin
    // "Alo" của khách nằm trong DB nhưng UI không render vì filter này
    // coi trùng text là echo). Chỉ drop bản PROVISIONAL (sidebar_preview_/
    // dom_) mirror lại tin mình gửi.
    if (hasNativeMid(message)) return true;
    const contentKey = normalizedText(message).toLocaleLowerCase('vi-VN');
    if (contentKey && outgoingTextKeys.has(contentKey)) return false;
    return true;
  });

  withoutIncomingEchoes.forEach((message) => {
    if (!isOutgoing(message)) {
      result.push(message);
      return;
    }
    if (!isPlainText(message)) {
      const messageAt = messageTime(message);
      const mediaType = String(message?.media_type || 'image').toLowerCase();
      const stripSuffix = (v) => String(v || '').replace(/_media(?:_\d+)?$/, '').replace(/__bubble_\d+$/, '').trim();
      const msgCleanFb = stripSuffix(message?.fb_message_id);
      const msgBareSf = extractBareSnowflakeId(msgCleanFb);
      const mediaMatchIndex = result.findIndex((candidate) => {
        if (!isOutgoing(candidate) || isPlainText(candidate)) return false;
        const candMediaType = String(candidate?.media_type || 'image').toLowerCase();
        if (candMediaType !== mediaType) return false;
        const candCleanFb = stripSuffix(candidate?.fb_message_id);
        const candBareSf = extractBareSnowflakeId(candCleanFb);
        if (candCleanFb.startsWith('mid.') && msgCleanFb.startsWith('mid.') && candCleanFb !== msgCleanFb) return false;
        if (candBareSf && msgBareSf && candBareSf !== msgBareSf) return false;
        const asymmetricClientEcho = Boolean(candidate.client_message_id || candidate.attachment_id)
          !== Boolean(message.client_message_id || message.attachment_id);
        if (!asymmetricClientEcho) return false;
        const candidateAt = messageTime(candidate);
        return !candidateAt || !messageAt || Math.abs(candidateAt - messageAt) <= 45000;
      });
      if (mediaMatchIndex < 0) {
        result.push(message);
        return;
      }
      const previous = result[mediaMatchIndex];
      const crmRow = (previous.client_message_id || previous.attachment_id) ? previous : message;
      const domRow = crmRow === previous ? message : previous;
      const domFbId = String(domRow.fb_message_id || '');
      const crmFbId = String(crmRow.fb_message_id || '');
      const preferredFbId = (domFbId && !domFbId.startsWith('pending_') && !domFbId.includes('__bubble_'))
        ? domFbId
        : (crmFbId || domFbId);
      const mergedAttId = crmRow.attachment_id || domRow.attachment_id;
      result[mediaMatchIndex] = {
        ...domRow,
        ...crmRow,
        id: crmRow.id ?? domRow.id,
        client_message_id: crmRow.client_message_id || domRow.client_message_id,
        attachment_id: mergedAttId,
        media_url: crmRow.media_url || domRow.media_url,
        local_media_path: mergedAttId ? null : (crmRow.local_media_path || domRow.local_media_path),
        fb_message_id: preferredFbId,
        timestamp_ms: extractSnowflakeTimestampMs(preferredFbId) || crmRow.timestamp_ms || domRow.timestamp_ms,
        ui_render_key: previous.ui_render_key || message.ui_render_key,
        ui_position_locked: previous.ui_position_locked || message.ui_position_locked,
        order_anchor_ms: previous.order_anchor_ms || message.order_anchor_ms,
        sequence_order: previous.sequence_order ?? message.sequence_order
      };
      return;
    }
    if (!normalizedText(message)) {
      result.push(message);
      return;
    }
    const messageAt = messageTime(message);
    const matchIndex = result.findIndex((candidate) => {
      if (!candidate?.is_outgoing || !isPlainText(candidate)) return false;
      if (normalizedText(candidate) !== normalizedText(message)) return false;
      const asymmetricClientEcho = Boolean(candidate.client_message_id) !== Boolean(message.client_message_id);
      const syntheticDomEcho = isSyntheticId(candidate) || isSyntheticId(message);
      if (!asymmetricClientEcho && !syntheticDomEcho) return false;
      const candidateAt = messageTime(candidate);
      // Echo DOM của một lần gửi chỉ render lại trong vài GIÂY sau khi gửi.
      // Window 120s cũ gộp nhầm 2 lần gửi "alo" CÁCH NHAU 47s của operator
      // (reproduce 2026-10-07 14:57) - siết còn 20s.
      return !candidateAt || !messageAt || Math.abs(candidateAt - messageAt) <= 20000;
    });
    if (matchIndex < 0) {
      result.push(message);
      return;
    }
    const previous = result[matchIndex];
    const clientRow = previous.client_message_id ? previous : message;
    const observedRow = previous.client_message_id ? message : previous;
    const clientFbId = String(clientRow.fb_message_id || '');
    const observedFbId = String(observedRow.fb_message_id || '');
    const clientIsTemporary = !clientFbId || clientFbId.startsWith('pending_') || !clientFbId.startsWith('mid.');
    if (!clientIsTemporary && observedFbId && clientFbId !== observedFbId
      && !isSyntheticId(previous) && !isSyntheticId(message)) {
      result.push(message);
      return;
    }
    const officialRow = [previous, message].find((row) => String(row?.fb_message_id || '').startsWith('mid.'));
    // The Messenger DOM echo only confirms transport. Its observation time
    // must not move the already-visible bubble below newer messages (same
    // rule as the media companion merge), so the stable row owns display time.
    const stableTimeRow = !isSyntheticId(clientRow) ? clientRow : (!isSyntheticId(observedRow) ? observedRow : clientRow);
    result[matchIndex] = {
      ...clientRow,
      ...observedRow,
      client_message_id: clientRow.client_message_id,
      fb_message_id: officialRow?.fb_message_id || observedRow.fb_message_id || clientRow.fb_message_id,
      timestamp_ms: stableTimeRow.timestamp_ms || clientRow.timestamp_ms || observedRow.timestamp_ms,
      created_at: stableTimeRow.created_at || clientRow.created_at || observedRow.created_at,
      order_anchor_ms: clientRow.order_anchor_ms,
      sequence_order: previous.sequence_order ?? message.sequence_order,
      status: observedRow.status || observedRow.delivery_status || clientRow.status || 'sent',
      delivery_status: observedRow.delivery_status || clientRow.delivery_status || 'sent'
    };
  });
  return result;
};

export {
  mergeMessagesWithoutReordering,
  snapshotOrderConflicts,
  mergeSnapshotSelfHealing,
  isSyntheticId,
  reconcileOutgoingTextEchoes,
};
