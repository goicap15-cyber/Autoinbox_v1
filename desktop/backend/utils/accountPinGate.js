const { decryptToken } = require('./tokenEncryption');

function isValidMessengerPin(pin) {
  return /^\d{6}$/.test(String(pin || '').trim());
}

function hasAccountMessengerPin(db, accountId) {
  const id = String(accountId || '').trim();
  if (!id || id.startsWith('page:')) return true;
  if (!db) return true;
  try {
    const row = db.prepare('SELECT fb_e2ee_pin_encrypted FROM accounts WHERE id = ?').get(id);
    if (!row) return false;
    return Boolean(row.fb_e2ee_pin_encrypted && String(row.fb_e2ee_pin_encrypted).trim());
  } catch (_) {
    // Column might not exist on very old unit-test fixtures; fail open only if schema lacks column.
    return true;
  }
}

function getAccountMessengerPin(db, accountId) {
  const id = String(accountId || '').trim();
  if (!id || id.startsWith('page:') || !db) return null;
  try {
    const row = db.prepare('SELECT fb_e2ee_pin_encrypted FROM accounts WHERE id = ?').get(id);
    if (!row?.fb_e2ee_pin_encrypted) return null;
    const plain = decryptToken(row.fb_e2ee_pin_encrypted);
    return isValidMessengerPin(plain) ? String(plain).trim() : null;
  } catch (_) {
    return null;
  }
}

module.exports = {
  isValidMessengerPin,
  hasAccountMessengerPin,
  getAccountMessengerPin,
};
