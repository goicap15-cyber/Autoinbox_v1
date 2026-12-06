/**
 * Token encryption utility for Page access tokens.
 * Uses AES-256-GCM with server-side secret from PAGE_TOKEN_SECRET env var.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 16;
const DEFAULT_FALLBACK_SECRET = 'default-insecure-key-change-me';
const LEGACY_PACKAGED_SECRET = 'hunghel1oss';

let cachedPersistentSecret = null;

function resolveSecretFilePath() {
  try {
    const { APP_DATA_ROOT } = require('./appDataRoot');
    if (APP_DATA_ROOT) return path.join(APP_DATA_ROOT, 'page-token-secret.key');
  } catch (_) {}
  return null;
}

function getActiveSecret() {
  if (process.env.PAGE_TOKEN_SECRET && String(process.env.PAGE_TOKEN_SECRET).trim()) {
    const envSec = String(process.env.PAGE_TOKEN_SECRET).trim();
    if (!cachedPersistentSecret) {
      cachedPersistentSecret = envSec;
      const secretPath = resolveSecretFilePath();
      if (secretPath && !fs.existsSync(secretPath)) {
        try {
          fs.mkdirSync(path.dirname(secretPath), { recursive: true });
          fs.writeFileSync(secretPath, envSec, 'utf8');
        } catch (_) {}
      }
    }
    return envSec;
  }
  if (cachedPersistentSecret) return cachedPersistentSecret;
  const secretPath = resolveSecretFilePath();
  if (secretPath) {
    try {
      if (fs.existsSync(secretPath)) {
        const stored = fs.readFileSync(secretPath, 'utf8').trim();
        if (stored) {
          cachedPersistentSecret = stored;
          return stored;
        }
      } else {
        fs.mkdirSync(path.dirname(secretPath), { recursive: true });
        fs.writeFileSync(secretPath, LEGACY_PACKAGED_SECRET, 'utf8');
        cachedPersistentSecret = LEGACY_PACKAGED_SECRET;
        return LEGACY_PACKAGED_SECRET;
      }
    } catch (_) {}
  }
  cachedPersistentSecret = LEGACY_PACKAGED_SECRET;
  return cachedPersistentSecret;
}

function deriveKey(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function getKey() {
  return deriveKey(getActiveSecret());
}

function getCandidateKeys() {
  const secrets = [];
  const add = (s) => {
    const v = typeof s === 'string' ? s.trim() : '';
    if (v && !secrets.includes(v)) secrets.push(v);
  };
  add(getActiveSecret());
  add(process.env.PAGE_TOKEN_SECRET);
  add(LEGACY_PACKAGED_SECRET);
  add(DEFAULT_FALLBACK_SECRET);
  return secrets.map(deriveKey);
}

/**
 * Encrypt a plaintext string.
 * @param {string} plaintext
 * @returns {string} Format: iv:authTag:ciphertext (all hex)
 */
function encryptToken(plaintext) {
  if (!plaintext) return '';
  const key = getKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

/**
 * Decrypt an encrypted token string, trying all known historical keys so tokens
 * saved in either dev (.env) or packaged (.exe) builds always decrypt cleanly.
 * @param {string} encrypted Format: iv:authTag:ciphertext (all hex)
 * @returns {string} Plaintext token
 */
function decryptToken(encrypted) {
  if (!encrypted) return '';
  const raw = String(encrypted).trim();
  if (/^EA[A-Za-z0-9_-]{20,}$/.test(raw)) return raw;
  const parts = raw.split(':');
  if (parts.length !== 3) {
    console.error('[TOKEN_ENCRYPT] Invalid encrypted token format');
    return '';
  }
  const [ivHex, authTagHex, ciphertext] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const authTag = Buffer.from(authTagHex, 'hex');
  let lastErr = null;
  for (const key of getCandidateKeys()) {
    try {
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
      decipher.setAuthTag(authTag);
      let decrypted = decipher.update(ciphertext, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      if (decrypted) return decrypted;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  return '';
}

module.exports = { encryptToken, decryptToken };
