const GRAPH_VERSION = 'v21.0';

class GraphError extends Error {
  constructor(message, graphCode, status = 502) {
    super(message);
    this.code = 'GRAPH_ERROR';
    this.graphCode = graphCode;
    this.status = status;
  }
}

function tokenEncKey() {
  const b64 = process.env.TOKEN_ENC_KEY;
  if (!b64) throw new Error('Thiếu TOKEN_ENC_KEY trong .env (key AES-256-GCM 32 byte)');
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error('TOKEN_ENC_KEY sai định dạng — cần base64 của 32 byte');
  return key;
}

// Định dạng lưu: iv(12) | authTag(16) | ciphertext
function encryptToken(plain) {
  const iv = require('crypto').randomBytes(12);
  const cipher = require('crypto').createCipheriv('aes-256-gcm', tokenEncKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]);
}

function decryptToken(enc) {
  const buf = Buffer.isBuffer(enc) ? enc : Buffer.from(enc);
  if (buf.length < 29) throw new Error('Token mã hóa sai định dạng');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const data = buf.subarray(28);
  const decipher = require('crypto').createDecipheriv('aes-256-gcm', tokenEncKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

async function sendPageText(pageAccessToken, recipientPsid, text) {
  const url = `https://graph.facebook.com/${GRAPH_VERSION}/me/messages?access_token=${encodeURIComponent(pageAccessToken)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      recipient: { id: recipientPsid },
      messaging_type: 'RESPONSE',
      message: { text },
    }),
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* đồ Graph trả về không phải JSON */ }
  if (!res.ok || (json && json.error)) {
    const err = (json && json.error) || {};
    throw new GraphError(err.message || `Graph trả về HTTP ${res.status}`, err.code);
  }
  return json;
}

async function fetchPageConversations(pageAccessToken, pageId, limit = 25) {
  const params = new URLSearchParams({
    fields: 'id,updated_time,unread_count,participants,messages.limit(50){id,message,from,created_time}',
    limit: String(limit),
  });
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${pageId}/conversations?${params}`, {
    headers: { Authorization: `Bearer ${pageAccessToken}` },
  });
  let json = null;
  try { json = await res.json(); } catch (_) { /* khong phai JSON */ }
  if (!res.ok || (json && json.error)) {
    const err = (json && json.error) || {};
    throw new GraphError(err.message || `Graph tra ve HTTP ${res.status}`, err.code);
  }
  return json;
}

module.exports = { GRAPH_VERSION, GraphError, encryptToken, decryptToken, sendPageText, fetchPageConversations };
