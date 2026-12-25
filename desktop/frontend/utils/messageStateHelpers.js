import {
  extractBareSnowflakeId,
  extractSnowflakeTimestampMs,
  messageTime,
  sortMessagesChronologically,
  messageIdentities,
  preserveOrderAnchors,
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

// A full snapshot can have been read before NEW_MESSAGE or the send ACK.
// Use local observation time, not a possibly skewed Facebook timestamp.
export function retainLiveMessage(message, now) {
  if (message.is_unsent || message.provisional_incoming || String(message.fb_message_id || '').startsWith('sidebar_preview_')) return false;
  const seen = Number(message.live_received_ms || message.order_anchor_ms);
  return seen > 0 && now - seen >= 0 && now - seen < 120000;
}

const isSyntheticId = (messageOrId) => {
  const id = typeof messageOrId === 'string'
    ? messageOrId
    : String(messageOrId?.fb_message_id || messageOrId?.id || '');
  return !id || /^(?:dom_|history_|sidebar_preview_|pending_|network_|websocket_|mercury_|xhr_)/i.test(id) || (!id.startsWith('mid.') && !id.startsWith('m_') && !id.includes('@msgr.'));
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
      if (candidate.client_message_id && message.client_message_id &&
          candidate.client_message_id !== message.client_message_id) return false;
      if (!isSyntheticId(candidate) && !isSyntheticId(message) &&
          candidate.fb_message_id !== message.fb_message_id) return false;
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

export function mergeThreadSnapshot(existing, syncedMsgs, { authoritative, thread_key, account_id }, receivedAt = Date.now()) {
  const mergedMap = new Map();
  const reconciledOptimisticClients = new Set();
  const existingByClient = new Map(existing.filter(m => m.client_message_id).map(m => [String(m.client_message_id), m]));
  const existingByMid = new Map(existing.filter(m => m.fb_message_id).map(m => [String(m.fb_message_id), m]));
  const snapshotClients = new Set((syncedMsgs || []).filter(m => m.client_message_id).map(m => String(m.client_message_id)));


  const messageKey = (message) => {
    if (message.fb_message_id) return `fb_${message.fb_message_id}`;
    if (message.client_message_id) return `client_${message.client_message_id}`;
    if (message.id != null) return `id_${message.id}`;
    return `fallback_${message.timestamp_ms || message.created_at || 0}_${message.is_outgoing ? 1 : 0}_${message.content || ''}`;
  };

  const stripMsgSuffix = (v) => String(v || '').replace(/_media(?:_\d+)?$/, '').replace(/__bubble_\d+$/, '').trim();
  const existingOwnedFbIds = new Set(
    existing
      .map((e) => stripMsgSuffix(e?.fb_message_id))
      .filter((id) => id && !id.startsWith('pending_') && !id.startsWith('dom_'))
  );

  // Nạp tin nhắn vừa sync
  (syncedMsgs || []).forEach(m => {
    let key = messageKey(m);
    const same = (m.fb_message_id && existingByMid.get(String(m.fb_message_id)))
      || (m.client_message_id && existingByClient.get(String(m.client_message_id)));
    let reconciledMessage = m;
    if (same) {
      if (same.client_message_id) reconciledOptimisticClients.add(String(same.client_message_id));
      const success = ['sent','delivered','read'].includes(same.delivery_status);
      const stale = success && ['pending','sending','queued'].includes(m.delivery_status);
      reconciledMessage = {
        ...m,
        delivery_status: stale ? same.delivery_status : m.delivery_status,
        fb_message_id: stale && same.fb_message_id ? same.fb_message_id : m.fb_message_id,
        client_message_id: m.client_message_id || same.client_message_id,
        ui_render_key: same.ui_render_key, live_received_ms: same.live_received_ms,
        order_anchor_ms: same.order_anchor_ms, content: resolveMergedMessageContent(m, same)
      };
    }

    // Messenger and the optimistic CRM image have different ids/URLs.
    // Fold the official observation into the recent pending bubble.
    const syncedFbCleanForGuard = stripMsgSuffix(m.fb_message_id);
    const alreadyOwnedInExisting = Boolean(syncedFbCleanForGuard && existingOwnedFbIds.has(syncedFbCleanForGuard));
    if (m.is_outgoing && !same && !m.client_message_id && !alreadyOwnedInExisting) {
      const syncedIsMedia = !!(m.attachment_id || m.media_url || m.local_media_path || (m.media_type && m.media_type !== 'text'));
      const syncedAt = Number(m.timestamp_ms) || Date.parse(m.created_at || '') || 0;
      const syncedFbClean = syncedFbCleanForGuard;
      const syncedBareSf = extractBareSnowflakeId(syncedFbClean);
      const syncedMediaType = String(m.media_type || '').toLowerCase();
      const optimistic = existing
        .filter((candidate) => {
        if (!candidate.is_outgoing || !candidate.client_message_id || snapshotClients.has(String(candidate.client_message_id))) return false;
        const candFbClean = stripMsgSuffix(candidate.fb_message_id);
        const candBareSf = extractBareSnowflakeId(candFbClean);
        if (candFbClean.startsWith('mid.') && syncedFbClean.startsWith('mid.') && candFbClean !== syncedFbClean) return false;
        if (candBareSf && syncedBareSf && candBareSf !== syncedBareSf) return false;
        const candidatePending = candidate.status === 'sending' || candidate.delivery_status === 'pending' || candFbClean.startsWith('pending_');
        const candidateUsesTemporaryId = !candFbClean.startsWith('mid.') && !candFbClean.includes('@msgr.');
        if (!candidatePending && !candidateUsesTemporaryId) return false;
        if (reconciledOptimisticClients.has(String(candidate.client_message_id))) return false;
        const candidateIsMedia = !!(candidate.attachment_id || candidate.media_url || candidate.local_media_path || (candidate.media_type && candidate.media_type !== 'text'));
        if (candidateIsMedia !== syncedIsMedia) return false;
        if (syncedIsMedia) {
          const candMediaType = String(candidate.media_type || '').toLowerCase();
          if (syncedMediaType && candMediaType && syncedMediaType !== candMediaType) return false;
          if (m.attachment_id && candidate.attachment_id && String(m.attachment_id) !== String(candidate.attachment_id)) return false;
        }
        const candidateAt = Number(candidate.timestamp_ms) || Date.parse(candidate.created_at || '') || 0;
        if (syncedAt && candidateAt && (syncedAt < candidateAt - 15000 || Math.abs(syncedAt - candidateAt) > 120000)) return false;
        if (!syncedIsMedia && (!syncedAt || !candidateAt || Math.abs(syncedAt - candidateAt) > 20000)) return false;
        return syncedIsMedia || String(candidate.content || '') === String(m.content || '');
        })
        .sort((left, right) => {
          const leftAt = Number(left.timestamp_ms) || Date.parse(left.created_at || '') || 0;
          const rightAt = Number(right.timestamp_ms) || Date.parse(right.created_at || '') || 0;
          return (leftAt - rightAt) || (Number(left.id) || 0) - (Number(right.id) || 0);
        })[0];
      if (optimistic) {
        const mergedAttId = m.attachment_id || optimistic.attachment_id;
        key = `client_${optimistic.client_message_id}`;
        reconciledOptimisticClients.add(String(optimistic.client_message_id));
        reconciledMessage = {
          ...optimistic,
          ...m,
          content: resolveMergedMessageContent(m, optimistic),
          attachment_id: mergedAttId,
          client_message_id: optimistic.client_message_id,
          local_media_path: mergedAttId ? null : (m.local_media_path || optimistic.local_media_path),
          media_url: optimistic.attachment_id
            ? (optimistic.media_url || m.media_url)
            : (m.media_url || optimistic.media_url),
          // An authoritative history snapshot owns the final Messenger
          // DOM position. Live confirmations still keep the optimistic
          // bubble stationary until that canonical snapshot arrives.
          sequence_order: authoritative ? m.sequence_order : (optimistic.sequence_order ?? m.sequence_order),
          timestamp_ms: authoritative ? m.timestamp_ms : (optimistic.timestamp_ms || m.timestamp_ms),
          created_at: authoritative ? m.created_at : (optimistic.created_at || m.created_at),
          order_anchor_ms: optimistic.order_anchor_ms,
          delivery_status: 'sent',
          status: 'sent'
        };
      }
    }
    mergedMap.set(key, { ...reconciledMessage, thread_key: m.thread_key || thread_key, account_id: m.account_id || account_id, status: reconciledMessage.delivery_status || reconciledMessage.status || 'sent' });
  });

  // Giữ lại các tin nhắn pending/failed/realtime chưa có trong bản sync
  existing.forEach(m => {
    if (m.client_message_id && reconciledOptimisticClients.has(String(m.client_message_id))) return;
    const key = messageKey(m);
    const keepOptimistic = m.status === 'sending' || m.status === 'failed' || m.delivery_status === 'pending';
    if (!mergedMap.has(key) && (!authoritative || keepOptimistic || retainLiveMessage(m, receivedAt))) {
      mergedMap.set(key, m);
    } else if ((m.status === 'sending' || m.status === 'failed') && !reconciledOptimisticClients.has(String(m.client_message_id || ''))) {
      const durable = mergedMap.get(key);
      const durableStatus = String(durable?.delivery_status || durable?.status || '').toLowerCase();
      if (!['sent', 'delivered', 'read'].includes(durableStatus)) {
        mergedMap.set(key, { ...durable, status: m.status, error: m.error });
      }
    }
  });

  const authoritativeSnapshot = reconcileOutgoingTextEchoes(Array.from(mergedMap.values()));
  // A user-requested older-history page is an authoritative DB snapshot.
  // The append-only merge below intentionally rejects rows older than the
  // visible tail to protect realtime replay, but that also hid every
  // valid historical message just fetched after CRM was scrolled up.
  // Render this complete snapshot in its durable server sequence instead.
  return authoritative
    ? sortMessagesChronologically(preserveOrderAnchors(authoritativeSnapshot, existing))
    : mergeMessagesWithoutReordering(existing, authoritativeSnapshot);
}
