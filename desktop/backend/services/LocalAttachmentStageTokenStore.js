const crypto = require('crypto');
const fs = require('fs');

const TOKEN_TTL_MS = 15 * 60 * 1000;
const tokens = new Map();

function pruneExpired(now = Date.now()) {
  for (const [key, entry] of tokens.entries()) {
    if (!entry || entry.expiresAt <= now) {
      tokens.delete(key);
    }
  }
}

function issueStageUrl(filePath, mimeType, fileName) {
  if (!filePath) return null;
  const now = Date.now();
  pruneExpired(now);
  const token = crypto.randomBytes(24).toString('hex');
  tokens.set(token, {
    filePath: String(filePath),
    mimeType: String(mimeType || 'application/octet-stream'),
    fileName: String(fileName || 'attachment'),
    expiresAt: now + TOKEN_TTL_MS,
  });
  const port = Number(process.env.PORT) || 5050;
  return `http://127.0.0.1:${port}/api/internal/staged-attachment/${token}`;
}

function resolveStageToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return null;
  const now = Date.now();
  pruneExpired(now);
  const entry = tokens.get(clean);
  if (!entry) return null;
  if (!fs.existsSync(entry.filePath)) {
    tokens.delete(clean);
    return null;
  }
  return entry;
}

module.exports = {
  issueStageUrl,
  resolveStageToken,
};
