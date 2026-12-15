const { decryptToken } = require('./tokenEncryption');

const pinRuntimeStatus = new Map();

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

function setAccountPinRuntimeStatus(accountId, { pinRequired = false, reason = null } = {}) {
  const id = String(accountId || '').trim();
  if (!id) return { pinRequired: false, reason: null, updatedAt: null };
  const entry = {
    pinRequired: Boolean(pinRequired),
    reason: pinRequired ? (reason ? String(reason) : 'pin_prompt_visible') : null,
    updatedAt: Date.now(),
  };
  pinRuntimeStatus.set(id, entry);
  return entry;
}

function getAccountPinRuntimeStatus(accountId) {
  const id = String(accountId || '').trim();
  const entry = id ? pinRuntimeStatus.get(id) : null;
  if (!entry) return { pinRequired: false, reason: null, updatedAt: null };
  return entry;
}

function clearAccountPinRuntimeStatus(accountId) {
  const id = String(accountId || '').trim();
  if (id) pinRuntimeStatus.delete(id);
}

function isAccountSyncPausedForPin(accountId) {
  const id = String(accountId || '').trim();
  if (!id || id.startsWith('page:')) return false;
  return getAccountPinRuntimeStatus(id).pinRequired === true;
}

module.exports = {
  isValidMessengerPin,
  hasAccountMessengerPin,
  getAccountMessengerPin,
  setAccountPinRuntimeStatus,
  getAccountPinRuntimeStatus,
  clearAccountPinRuntimeStatus,
  isAccountSyncPausedForPin,
};
