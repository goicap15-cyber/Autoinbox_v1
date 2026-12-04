const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function normalizeBase32Secret(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/[\s\-=]+/g, '');
}

function decodeBase32(rawSecret) {
  const cleaned = normalizeBase32Secret(rawSecret);
  if (!cleaned || cleaned.length < 8) {
    throw new Error('Mã khóa 2FA (Base32) không hợp lệ.');
  }
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (idx === -1) {
      throw new Error(`Ký tự không hợp lệ trong mã khóa 2FA: "${cleaned[i]}"`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * Sinh mã TOTP 6 chữ số chuẩn RFC 6238 (SHA-1, chu kỳ 30 giây).
 */
function generateTotp(rawSecret, { timestampMs = Date.now(), stepSeconds = 30, digits = 6 } = {}) {
  const key = decodeBase32(rawSecret);
  const counter = Math.floor(Math.floor(timestampMs / 1000) / stepSeconds);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  counterBuf.writeUInt32BE(counter >>> 0, 4);

  const hmac = crypto.createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binCode =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  const mod = 10 ** digits;
  return String(binCode % mod).padStart(digits, '0');
}

function isValidBase32Secret(rawSecret) {
  try {
    decodeBase32(rawSecret);
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = {
  normalizeBase32Secret,
  decodeBase32,
  generateTotp,
  isValidBase32Secret,
};
