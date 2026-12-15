const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  setAccountPinRuntimeStatus,
  getAccountPinRuntimeStatus,
  clearAccountPinRuntimeStatus,
  isAccountSyncPausedForPin,
} = require('../../backend/utils/accountPinGate');

const ROOT = path.resolve(__dirname, '../../..');

test('accountPinGate runtime status tracks Chrome E2EE PIN prompt state and clears cleanly', () => {
  const accId = 'test_acc_pin_runtime';
  clearAccountPinRuntimeStatus(accId);
  assert.equal(getAccountPinRuntimeStatus(accId).pinRequired, false);
  assert.equal(isAccountSyncPausedForPin(accId), false);
  assert.equal(isAccountSyncPausedForPin('page:123'), false);

  setAccountPinRuntimeStatus(accId, { pinRequired: true, reason: 'pin_banner_visible' });
  assert.equal(getAccountPinRuntimeStatus(accId).pinRequired, true);
  assert.equal(getAccountPinRuntimeStatus(accId).reason, 'pin_banner_visible');
  assert.equal(isAccountSyncPausedForPin(accId), true);

  setAccountPinRuntimeStatus(accId, { pinRequired: true, reason: 'invalid_pin' });
  assert.equal(getAccountPinRuntimeStatus(accId).reason, 'invalid_pin');
  assert.equal(isAccountSyncPausedForPin(accId), true);

  setAccountPinRuntimeStatus(accId, { pinRequired: false });
  assert.equal(getAccountPinRuntimeStatus(accId).pinRequired, false);
  assert.equal(getAccountPinRuntimeStatus(accId).reason, null);
  assert.equal(isAccountSyncPausedForPin(accId), false);

  clearAccountPinRuntimeStatus(accId);
});

test('backend personal sync handlers do NOT hard-block accounts without a saved PIN', () => {
  const wiringSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'backend', 'bootstrap', 'workerAndSyncWiring.js'), 'utf8');
  const threadsSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'backend', 'ws', 'handlers', 'personal', 'syncThreadsResult.ws.js'), 'utf8');
  const historySrc = fs.readFileSync(path.join(ROOT, 'desktop', 'backend', 'ws', 'handlers', 'personal', 'threadMessagesSynced.ws.js'), 'utf8');
  const newMsgSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'backend', 'ws', 'handlers', 'personal', 'newMessageReceived.ws.js'), 'utf8');

  assert.doesNotMatch(wiringSrc, /SYNC_DISPATCH_SKIP_NO_PIN/);
  assert.doesNotMatch(threadsSrc, /hasAccountMessengerPin/);
  assert.doesNotMatch(historySrc, /HISTORY_BLOCKED_NO_PIN/);
  assert.doesNotMatch(newMsgSrc, /NEW_MESSAGE_BLOCKED_NO_PIN/);
});

test('content.js detects real Messenger PIN input (#mw-numeric-code-input-prevent-composer-focus-steal) and auto-fills once via React setter', () => {
  const contentSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'extension', 'content.js'), 'utf8');
  assert.match(contentSrc, /input#mw-numeric-code-input-prevent-composer-focus-steal/);
  assert.match(contentSrc, /autocomplete="one-time-code"\]\[maxlength="6"\]/);
  assert.match(contentSrc, /\[role="button"\]\[aria-label="Nhập mã PIN"\]/);
  assert.match(contentSrc, /Thiếu lịch sử chat/);
  assert.match(contentSrc, /bannerBtn\.click\(\)/);
  assert.match(contentSrc, /aria-invalid/);
  assert.match(contentSrc, /HTMLInputElement\.prototype,\s*'value'/);
  assert.match(contentSrc, /attemptedPins\.has\(cleanPin\)/);
  assert.match(contentSrc, /CRM_E2EE_PIN_STATUS/);
});

test('background.js and accountSession.ws.js bridge E2EE_PIN_STATUS and SET_MESSENGER_PIN live without F5', () => {
  const bgSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'extension', 'background.js'), 'utf8');
  assert.match(bgSrc, /CRM_E2EE_PIN_STATUS/);
  assert.match(bgSrc, /case 'SET_MESSENGER_PIN':/);
  assert.match(bgSrc, /CRM_AUTOFILL_MESSENGER_PIN/);

  const sessionSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'backend', 'ws', 'handlers', 'accountSession.ws.js'), 'utf8');
  assert.match(sessionSrc, /case 'E2EE_PIN_STATUS':/);
  assert.match(sessionSrc, /ACCOUNT_PIN_STATUS_UPDATED/);

  const modalSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'frontend', 'components', 'AccountManagerModal.jsx'), 'utf8');
  assert.match(modalSrc, /ACCOUNT_PIN_STATUS_UPDATED/);
});
