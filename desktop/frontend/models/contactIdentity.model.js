// Domain & message ordering models for Desktop CRM Frontend (MVCS Model layer)

export function isPlaceholderContactName(value) {
  const normalized = String(value || '').trim().toLocaleLowerCase('vi-VN');
  return (
    !normalized
    || normalized === 'khách hàng'
    || normalized.startsWith('khách hàng (')
    || normalized === 'customer'
    || normalized === 'người dùng facebook'
    || normalized === 'facebook user'
  );
}

export function getVerifiedContactName(contact) {
  const name = String(contact?.name || contact?.contact_name || '').trim();
  return isPlaceholderContactName(name) ? '' : name;
}

export const extractBareSnowflakeId = (fbMessageId) => {
  const raw = String(fbMessageId || '').trim();
  if (!raw || raw.includes('__bubble_') || raw.endsWith('_media')) return null;
  const cleaned = raw.replace(/::[^:]+$/, '');
  const m = cleaned.match(/^(?:\d+@msgr\.)?(\d{15,21})$/);
  return m ? m[1] : null;
};

export const extractSnowflakeBigInt = (fbMessageId) => {
  const raw = String(fbMessageId || '').replace(/__bubble_\d+$/, '').trim();
  const m = raw.match(/(?:@msgr\.|^)(\d{17,21})$/);
  if (!m) return null;
  try {
    const sf = BigInt(m[1]);
    const ts = Number(sf >> 22n);
    if (ts >= 1577836800000 && ts <= Date.now() + 86400000) return sf;
  } catch (_) {}
  return null;
};

export const extractSnowflakeTimestampMs = (fbMessageId) => {
  const sf = extractSnowflakeBigInt(fbMessageId);
  return sf !== null ? Number(sf >> 22n) : 0;
};

export const messageTime = (message) => {
  const anchor = Number(message?.order_anchor_ms);
  if (Number.isFinite(anchor) && anchor > 0) return anchor;
  const sfTs = extractSnowflakeTimestampMs(message?.fb_message_id);
  if (sfTs > 0) return sfTs;
  const numeric = Number(message?.timestamp_ms);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const parsed = Date.parse(message?.created_at || '');
  return Number.isFinite(parsed) ? parsed : 0;
};

export const messageMinuteMs = (message) => {
  const t = messageTime(message);
  return t > 0 ? Math.floor(t / 60000) : 0;
};

export const sortMessagesChronologically = (items = []) => items
  .map((message, originalIndex) => ({ message, originalIndex }))
  .sort((left, right) => {
    const sfA = extractSnowflakeBigInt(left.message?.fb_message_id);
    const sfB = extractSnowflakeBigInt(right.message?.fb_message_id);
    if (sfA !== null && sfB !== null && sfA !== sfB) {
      return sfA < sfB ? -1 : 1;
    }
    const tsA = messageTime(left.message);
    const tsB = messageTime(right.message);
    if ((sfA !== null || sfB !== null) && tsA > 0 && tsB > 0 && tsA !== tsB) {
      return tsA - tsB;
    }
    const minuteA = messageMinuteMs(left.message);
    const minuteB = messageMinuteMs(right.message);
    if (minuteA > 0 && minuteB > 0 && minuteA !== minuteB) return minuteA - minuteB;
    if ((minuteA > 0) !== (minuteB > 0)) return minuteA > 0 ? -1 : 1;
    const sequenceA = Number(left.message?.sequence_order ?? left.message?.id);
    const sequenceB = Number(right.message?.sequence_order ?? right.message?.id);
    if (Number.isFinite(sequenceA) && Number.isFinite(sequenceB) && sequenceA !== sequenceB) {
      return sequenceA - sequenceB;
    }
    return left.originalIndex - right.originalIndex;
  })
  .map(({ message }) => message);

export const messageIdentities = (message) => {
  const bareSf = extractBareSnowflakeId(message?.fb_message_id);
  return [
    message?.client_message_id ? `client:${message.client_message_id}` : null,
    message?.attachment_id ? `attachment:${message.attachment_id}` : null,
    message?.fb_message_id ? `fb:${message.fb_message_id}` : null,
    bareSf ? `sf:${bareSf}` : null,
    message?.id != null ? `id:${message.id}` : null,
  ].filter(Boolean);
};

export const messageSnapshotSignature = (items = []) => items.map((message) => JSON.stringify([
  messageIdentities(message),
  message?.content,
  message?.text_content,
  message?.media_url,
  message?.local_media_path,
  message?.attachment_id,
  message?.attachment,
  message?.media_type,
  message?.timestamp_ms,
  message?.sequence_order,
  message?.is_outgoing,
  message?.status,
  message?.delivery_status,
  message?.error,
])).join('\u001e');

export const messageText = (message) => String(
  message?.content ?? message?.text_content ?? message?.text ?? message?.message ?? ''
).trim();

export const hasRenderableMessagePayload = (message) => Boolean(
  messageText(message)
  || message?.media_url
  || message?.local_media_path
  || message?.attachment_id
  || message?.attachment?.preview_url
  || message?.attachment?.media_url
  || message?.attachment?.local_media_path
  || message?.attachment?.id
  || message?.media_type === 'call'
);

export const filterRenderableMessages = (items = []) => items.filter((message) => {
  if (hasRenderableMessagePayload(message)) return true;
  const status = String(message?.status || message?.delivery_status || '').toLowerCase();
  return Boolean(message?.client_message_id && ['sending', 'pending', 'failed'].includes(status));
});

export const preserveOrderAnchors = (incoming = [], existing = []) => {
  const byClientId = new Map(existing.filter((m) => m?.client_message_id).map((m) => [String(m.client_message_id), m]));
  const byFacebookId = new Map(existing.filter((m) => m?.fb_message_id).map((m) => [String(m.fb_message_id), m]));
  return incoming.map((message) => {
    const previous = (message.client_message_id && byClientId.get(String(message.client_message_id)))
      || (message.fb_message_id && byFacebookId.get(String(message.fb_message_id)));
    return previous?.order_anchor_ms
      ? { ...message, order_anchor_ms: previous.order_anchor_ms }
      : message;
  });
};
