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
  if (!raw || raw.includes('__bubble_')) return null;
  const cleaned = raw.replace(/::[^:]+$/, '').replace(/_media(?:_\d+)?$/, '');
  const m = cleaned.match(/^(?:\d+@(?:msgr|g\.us)\.)?(\d{15,21})$/);
  return m ? m[1] : null;
};

export const bubbleOccurrenceId = (fbMessageId) => {
  const value = String(fbMessageId || '');
  const bubbleMatch = value.match(/__bubble_(\d+)$/);
  if (bubbleMatch) return Number(bubbleMatch[1]) || 0;
  const mediaMatch = value.match(/_media_(\d+)$/);
  if (mediaMatch) return Number(mediaMatch[1]) || 0;
  return 0;
};

function decodeBase64FlexibleBytes(b64Input) {
  const clean = String(b64Input || '').replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  const usableLen = clean.length % 4 === 1 ? clean.length - 1 : clean.length;
  if (usableLen < 4) return null;
  const padded = clean.slice(0, usableLen) + '='.repeat((4 - (usableLen % 4)) % 4);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = [];
  for (let i = 0; i < padded.length; i += 4) {
    const c0 = alphabet.indexOf(padded[i]);
    const c1 = alphabet.indexOf(padded[i + 1]);
    const c2 = padded[i + 2] === '=' ? 0 : alphabet.indexOf(padded[i + 2]);
    const c3 = padded[i + 3] === '=' ? 0 : alphabet.indexOf(padded[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) return null;
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    bytes.push((triple >> 16) & 0xff);
    if (padded[i + 2] !== '=') bytes.push((triple >> 8) & 0xff);
    if (padded[i + 3] !== '=') bytes.push(triple & 0xff);
  }
  return bytes;
}

export const extractSnowflakeBigInt = (fbMessageId) => {
  const raw = String(fbMessageId || '')
    .replace(/::[^:]+$/, '')
    .replace(/__bubble_\d+$/, '')
    .replace(/_media(?:_\d+)?$/, '')
    .trim();
  const midMatch = raw.match(/^mid\.\$([A-Za-z0-9_-]{20,44})$/);
  if (midMatch) {
    try {
      const bytes = decodeBase64FlexibleBytes(midMatch[1]);
      if (bytes && bytes.length >= 16) {
        let last8 = 0n;
        for (let i = bytes.length - 8; i < bytes.length; i++) {
          last8 = (last8 << 8n) | BigInt(bytes[i] & 0xff);
        }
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
};

export const extractSnowflakeTimestampMs = (fbMessageId) => {
  const sf = extractSnowflakeBigInt(fbMessageId);
  return sf !== null ? Number(sf >> 22n) : 0;
};

const EXACT_TIMESTAMP_SOURCES = new Set([
  'facebook_payload',
  'facebook_timestamp',
  'client_submit',
  'webhook',
  'graph_api',
]);

export const hasExactMillisecondTimestamp = (message, sf = undefined) => {
  const resolvedSf = sf !== undefined ? sf : extractSnowflakeBigInt(message?.fb_message_id);
  if (resolvedSf !== null) return true;
  if (Number(message?.order_anchor_ms) > 0) return true;
  if (EXACT_TIMESTAMP_SOURCES.has(String(message?.timestamp_source || '').toLowerCase())) return true;
  if (message?.client_message_id || message?.attachment_id) return true;
  return false;
};

export const messageTime = (message) => {
  const anchor = Number(message?.order_anchor_ms);
  if (Number.isFinite(anchor) && anchor > 0) return anchor;
  const sfTs = extractSnowflakeTimestampMs(message?.fb_message_id);
  if (sfTs > 0) return sfTs;
  const numeric = Number(message?.timestamp_ms);
  if (Number.isFinite(numeric) && numeric > 0) return numeric;
  const fbId = String(message?.fb_message_id || '');
  const canTrustCreatedAt = Boolean(
    message?.client_message_id
    || message?.attachment_id
    || fbId.startsWith('pending_')
    || fbId.startsWith('sidebar_preview_')
  );
  if (!canTrustCreatedAt) return 0;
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
    const seqA = Number(left.message?.sequence_order);
    const seqB = Number(right.message?.sequence_order);
    if (Number.isFinite(seqA) && seqA > 0 && Number.isFinite(seqB) && seqB > 0 && seqA !== seqB) {
      return seqA - seqB;
    }
    const sfA = extractSnowflakeBigInt(left.message?.fb_message_id);
    const sfB = extractSnowflakeBigInt(right.message?.fb_message_id);
    if (sfA !== null && sfB !== null) {
      if (sfA !== sfB) return sfA < sfB ? -1 : 1;
      const occA = bubbleOccurrenceId(left.message?.fb_message_id);
      const occB = bubbleOccurrenceId(right.message?.fb_message_id);
      if (occA !== occB) return occA - occB;
    }
    const tsA = messageTime(left.message);
    const tsB = messageTime(right.message);
    if (tsA > 0 && tsB > 0) {
      const exactA = hasExactMillisecondTimestamp(left.message, sfA);
      const exactB = hasExactMillisecondTimestamp(right.message, sfB);
      if (exactA && exactB && tsA !== tsB) {
        return tsA - tsB;
      }
      const minuteA = Math.floor(tsA / 60000);
      const minuteB = Math.floor(tsB / 60000);
      if (minuteA !== minuteB) return minuteA - minuteB;
    } else if ((tsA > 0) !== (tsB > 0)) {
      const seqA = Number(left.message?.sequence_order);
      const seqB = Number(right.message?.sequence_order);
      if (Number.isFinite(seqA) && Number.isFinite(seqB) && seqA !== seqB) {
        return seqA - seqB;
      }
      return tsA > 0 ? -1 : 1;
    }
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
