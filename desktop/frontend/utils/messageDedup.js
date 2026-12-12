// Provisional sidebar rows use the observation time, not the Facebook message
// time. Keep an hour of exact outbound context; a real incoming repeat is kept
// once native history replaces the provisional sidebar id.
// Facebook sidebar timestamps can be stale by many hours. A sidebar row is provisional, so an exact outgoing match wins.
const SIDEBAR_OUTBOUND_ECHO_WINDOW_MS = 2 * 60 * 1000;
const OUTGOING_MEDIA_ECHO_WINDOW_MS = 2 * 60 * 1000;

function messageTimeMs(message) {
  const timestampMs = Number(message?.timestamp_ms || message?.order_anchor_ms || 0);
  if (Number.isFinite(timestampMs) && timestampMs > 0) return timestampMs;
  const rawCreatedAt = String(message?.created_at || '').trim();
  if (!rawCreatedAt) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(rawCreatedAt)
    ? rawCreatedAt.replace(' ', 'T') + 'Z'
    : rawCreatedAt;
  return Date.parse(normalized) || 0;
}

// Optimistic attachment rows can inherit an old Facebook timeline timestamp.
// Their database creation time is the reliable correlation clock, while native
// Messenger rows retain their Facebook timestamp for normal history ordering.
function mediaObservationTimeMs(message) {
  const rawCreatedAt = String(message?.created_at || '').trim();
  if (rawCreatedAt) {
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(rawCreatedAt)
      ? rawCreatedAt.replace(' ', 'T') + 'Z'
      : rawCreatedAt;
    const createdAtMs = Date.parse(normalized);
    if (Number.isFinite(createdAtMs) && createdAtMs > 0) return createdAtMs;
  }
  return messageTimeMs(message);
}
export function collapseSidebarOutboundEchoes(messages = []) {
  const durableByContent = new Map();
  const addDurableKey = (key, timestampMs) => {
    if (!key) return;
    const timestamps = durableByContent.get(key) || [];
    timestamps.push(timestampMs);
    durableByContent.set(key, timestamps);
  };
  for (const message of messages) {
    const fbId = String(message?.fb_message_id || '');
    if (fbId.startsWith('sidebar_preview_')) continue;
    const isOutgoing = message?.is_outgoing === true || message?.is_outgoing === 1;
    const isDurableNative = fbId.startsWith('mid.') || fbId.includes('@msgr.');
    if (!isOutgoing && !isDurableNative) continue;
    const content = String(message?.content || '').trim();
    const timestampMs = messageTimeMs(message);
    if (!content) continue;
    addDurableKey(content, timestampMs);
    const pollWithoutAction = content.match(/^(.*?\b(?:cuộc thăm dò ý kiến|in the poll)\b)\.\s*(?:Xem cuộc thăm dò ý kiến|View poll)\.?$/i);
    if (pollWithoutAction && pollWithoutAction[1]) {
      addDurableKey(pollWithoutAction[1].trim(), timestampMs);
    }
    const senderName = String(message?.sender_name || '').trim();
    if (senderName) {
      addDurableKey(`${senderName}: ${content}`, timestampMs);
    }
    if (isOutgoing) {
      addDurableKey(`Bạn: ${content}`, timestampMs);
      addDurableKey(`You: ${content}`, timestampMs);
    }
  }

  return messages.filter((message) => {
    const isProvisionalIncoming = !(message?.is_outgoing === true || message?.is_outgoing === 1)
      && String(message?.fb_message_id || '').startsWith('sidebar_preview_');
    if (!isProvisionalIncoming) return true;
    const content = String(message?.content || '').trim();
    const timestampMs = messageTimeMs(message);
    if (!content) return true;
    if (/^[^:\n]{1,60}:\s*$/.test(content)) return false;
    const candidates = [content];
    const prefixed = content.match(/^[^:\n]{1,60}:\s+([\s\S]+)$/);
    if (prefixed && prefixed[1]) {
      candidates.push(prefixed[1].trim());
    }
    return !candidates.some((candidate) =>
      (durableByContent.get(candidate) || []).some(
        (durableTimestampMs) => Math.abs(timestampMs - durableTimestampMs) <= SIDEBAR_OUTBOUND_ECHO_WINDOW_MS
      )
    );
  });
}

export function collapseNearbyOutgoingMediaEchoes(messages = []) {
  const mediaKind = (message) => {
    const kind = String(message?.media_type || '').toLowerCase();
    return kind === 'image' || kind === 'video' ? kind : null;
  };
  const isOutgoing = (message) => message?.is_outgoing === true || message?.is_outgoing === 1;
  const crmCandidates = messages.filter((message) =>
    isOutgoing(message)
    && mediaKind(message)
    && Boolean(message?.client_message_id || message?.attachment_id)
  );
  const nativeMedia = messages.filter((message) =>
    isOutgoing(message)
    && mediaKind(message)
    && !message?.client_message_id
    && !message?.attachment_id
    && String(message?.fb_message_id || '').startsWith('mid.')
    && Boolean(message?.media_url || message?.local_media_path)
  );

  return messages.filter((message) => {
    // Keep Messenger's durable media row: its native sequence/timestamp is the
    // source of truth for chat order. Hide only the one matching CRM bubble.
    if (!crmCandidates.includes(message)) return true;
    const candidateAt = mediaObservationTimeMs(message);
    if (!candidateAt) return true;
    const pairedNative = nativeMedia.find((native) => {
      if (mediaKind(native) !== mediaKind(message) || !mediaObservationTimeMs(native)) return false;
      if (Math.abs(candidateAt - mediaObservationTimeMs(native)) > OUTGOING_MEDIA_ECHO_WINDOW_MS) return false;
      // Never hide an intentional rapid second media send. The native row must
      // have exactly one CRM candidate in its creation-time window.
      const candidateCount = crmCandidates.filter((candidate) =>
        mediaKind(candidate) === mediaKind(native)
        && mediaObservationTimeMs(candidate)
        && Math.abs(mediaObservationTimeMs(candidate) - mediaObservationTimeMs(native)) <= OUTGOING_MEDIA_ECHO_WINDOW_MS
      ).length;
      return candidateCount === 1;
    });
    return !pairedNative;
  });
}
export function collapseMessengerMediaCompanions(messages = []) {
  // Hide only provisional sidebar rows that mirror a nearby outbound. Native
  // customer messages keep their Facebook id and are never filtered here.
  messages = collapseSidebarOutboundEchoes(messages);
  messages = collapseNearbyOutgoingMediaEchoes(messages);
  // Reconcile a local optimistic image with the persisted Facebook-confirmed
  // image. They can carry different client ids, but share the attachment/path.
  const mediaSlots = new Map();
  const withoutOptimisticDuplicates = [];
  for (const message of messages) {
    const isOutgoingMedia = Boolean(message?.is_outgoing) && Boolean(
      message?.attachment_id || message?.local_media_path || message?.media_url ||
      (message?.media_type && message.media_type !== 'text')
    );
    const mediaKey = message?.attachment_id
      ? `attachment:${message.attachment_id}`
      : message?.local_media_path
        ? `local:${message.local_media_path}`
        : null;
    if (!isOutgoingMedia || !mediaKey) {
      withoutOptimisticDuplicates.push(message);
      continue;
    }
    const existingIndex = mediaSlots.get(mediaKey);
    if (existingIndex == null) {
      mediaSlots.set(mediaKey, withoutOptimisticDuplicates.length);
      withoutOptimisticDuplicates.push(message);
      continue;
    }
    const existing = withoutOptimisticDuplicates[existingIndex];
    const isDurableFbId = (id) => /^(?:mid\.|\d+@(?:msgr|g\.us)\.\d+)/.test(String(id || ''));
    const existingFbId = String(existing?.fb_message_id || '');
    const incomingFbId = String(message?.fb_message_id || '');
    if (isDurableFbId(existingFbId) && isDurableFbId(incomingFbId) && existingFbId !== incomingFbId) {
      withoutOptimisticDuplicates.push(message);
      continue;
    }
    const existingDurable = existing?.id != null || existingFbId.startsWith('mid.');
    const incomingDurable = message?.id != null || incomingFbId.startsWith('mid.');
    if (!existingDurable || incomingDurable) {
      withoutOptimisticDuplicates[existingIndex] = {
        ...existing,
        ...message,
        content: String(message.content || '').trim()
          ? message.content
          : (existing.content || message.content || ''),
        client_message_id: existing.client_message_id || message.client_message_id,
        ui_render_key: existing.ui_render_key || message.ui_render_key,
        ui_position_locked: existing.ui_position_locked || message.ui_position_locked,
        order_anchor_ms: existing.order_anchor_ms || message.order_anchor_ms,
        sequence_order: existing.sequence_order ?? message.sequence_order
      };
    }
  }
  messages = withoutOptimisticDuplicates;

  const byFacebookId = new Map(
    messages
      .filter((message) => message?.fb_message_id)
      .map((message) => [String(message.fb_message_id), message])
  );

  // Filter out orphan placeholders with empty content, no media URL/path, and no call
  messages = messages.filter((msg) => {
    const hasText = Boolean(String(msg?.content ?? msg?.text_content ?? msg?.text ?? msg?.message ?? '').trim());
    const hasMediaUrl = Boolean(msg?.media_url || msg?.local_media_path || msg?.attachment?.preview_url || msg?.attachment?.media_url || msg?.attachment?.local_media_path);
    const isCall = Boolean(msg?.media_type === 'call');
    return hasText || hasMediaUrl || isCall;
  });

  // Group poll card __bubble_1..N fragments into one poll_card bubble.
  const pollCollapsedById = new Map();
  const pollDroppedIds = new Set();
  const pollChildrenByParent = new Map();
  for (const msg of messages) {
    const fbId = String(msg?.fb_message_id || '');
    const m = fbId.match(/^(.+)__bubble_(\d+)$/);
    if (!m) continue;
    const parentId = m[1];
    const idx = Number(m[2]);
    const list = pollChildrenByParent.get(parentId) || [];
    list.push({ idx, msg });
    pollChildrenByParent.set(parentId, list);
  }
  for (const [parentId, items] of pollChildrenByParent.entries()) {
    const parent = byFacebookId.get(parentId);
    const parentText = String(parent?.content || '');
    if (!/cuộc thăm dò ý kiến|in the poll|created a poll|đã tạo cuộc thăm dò/i.test(parentText)) continue;
    items.sort((a, b) => a.idx - b.idx);
    const structuredItem = items.find((x) => String(x.msg?.content || '').trim().startsWith('__CRM_POLL__'));
    if (structuredItem) {
      let parsedPoll = null;
      try {
        parsedPoll = JSON.parse(String(structuredItem.msg.content).trim().slice('__CRM_POLL__'.length));
      } catch (_) {}
      if (parsedPoll && parsedPoll.question) {
        pollCollapsedById.set(String(structuredItem.msg.fb_message_id), {
          ...structuredItem.msg,
          poll_card: parsedPoll
        });
        for (const item of items) {
          if (item !== structuredItem) {
            pollDroppedIds.add(String(item.msg?.fb_message_id));
          }
        }
        continue;
      }
    }
    const texts = items.map((x) => String(x.msg?.content || '').trim()).filter((t) => t && !t.startsWith('__CRM_POLL__'));
    if (texts.length < 3) continue;
    const lastText = texts[texts.length - 1];
    if (!/^(?:Bình chọn|Thay đổi bình chọn|Vote|Change vote|Xem cuộc thăm dò ý kiến|View poll)$/i.test(lastText)) continue;
    const optionTexts = texts.slice(1, -1);
    if (optionTexts.length === 0) continue;
    const firstMsg = items[0].msg;
    pollCollapsedById.set(String(firstMsg.fb_message_id), {
      ...firstMsg,
      poll_card: {
        question: texts[0],
        options: optionTexts.map((label) => ({ label, votes: null })),
        buttonLabel: /^(?:Bình chọn|Thay đổi bình chọn|Vote|Change vote)$/i.test(lastText) ? lastText : 'Bình chọn'
      }
    });
    for (let i = 1; i < items.length; i++) {
      pollDroppedIds.add(String(items[i].msg?.fb_message_id));
    }
  }

  const collapsed = messages.flatMap((message) => {
    const facebookId = String(message?.fb_message_id || '');
    if (pollDroppedIds.has(facebookId)) return [];
    if (pollCollapsedById.has(facebookId)) return [pollCollapsedById.get(facebookId)];
    if (facebookId.endsWith('_media')) {
      const parentId = facebookId.slice(0, -'_media'.length);
      return byFacebookId.has(parentId) ? [] : [message];
    }
    // Messenger may emit a second `__bubble_1` text node for a media caption.
    // The parent media row is the canonical bubble, so never render the echo.
    const bubbleParentId = facebookId.replace(/__bubble_\d+$/, '');
    if (bubbleParentId !== facebookId) {
      const parent = byFacebookId.get(bubbleParentId);
      const parentHasMedia = Boolean(parent && (
        parent.media_url || parent.local_media_path || parent.attachment_id ||
        (parent.media_type && parent.media_type !== 'text')
      ));
      if (parentHasMedia) return [];
    }

    const companion = byFacebookId.get(`${facebookId}_media`);
    if (!facebookId || !companion) return [message];
    // message.is_outgoing la nguon chan ly - companion chi la metadata phu, khong override direction
    const msgIsExplicit0 = message.is_outgoing === 0 || message.is_outgoing === false;
    const msgIsExplicit1 = message.is_outgoing === 1 || message.is_outgoing === true;
    const isOutgoing = msgIsExplicit0 ? 0 : msgIsExplicit1 ? 1 : ((companion.is_outgoing === 1 || companion.is_outgoing === true) ? 1 : 0);
    return [{
      ...message,
      is_outgoing: isOutgoing,
      sender_id: isOutgoing ? (companion.sender_id || message.sender_id || 'current_user') : message.sender_id,
      sender_role: isOutgoing ? 'operator' : message.sender_role,
      sender_name: isOutgoing ? (companion.sender_name || 'B\u1ea1n') : message.sender_name,
      ui_render_key: message.ui_render_key || companion.ui_render_key,
      ui_position_locked: message.ui_position_locked || companion.ui_position_locked,
      order_anchor_ms: message.order_anchor_ms || companion.order_anchor_ms,
      sequence_order: message.sequence_order ?? companion.sequence_order,
      media_type: companion.media_type || message.media_type,
      media_url: message.attachment_id ? message.media_url : (companion.media_url || message.media_url),
      local_media_path: message.local_media_path || companion.local_media_path
    }];
  });

  // Messenger moves the live poll card to the latest poll event row, so keep
  // only the latest poll_card per question to avoid duplicate cards in chat.
  const latestPollIdxByQuestion = new Map();
  collapsed.forEach((msg, idx) => {
    let q = msg?.poll_card?.question;
    if (!q && typeof msg?.content === 'string' && msg.content.startsWith('__CRM_POLL__')) {
      try { q = JSON.parse(msg.content.slice('__CRM_POLL__'.length))?.question; } catch (_) {}
    }
    const key = String(q || '').trim().toLowerCase();
    if (key) latestPollIdxByQuestion.set(key, idx);
  });
  return collapsed.filter((msg, idx) => {
    let q = msg?.poll_card?.question;
    if (!q && typeof msg?.content === 'string' && msg.content.startsWith('__CRM_POLL__')) {
      try { q = JSON.parse(msg.content.slice('__CRM_POLL__'.length))?.question; } catch (_) {}
    }
    const key = String(q || '').trim().toLowerCase();
    return !key || latestPollIdxByQuestion.get(key) === idx;
  });
}
