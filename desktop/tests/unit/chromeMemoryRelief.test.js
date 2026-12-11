const test = require('node:test');
const assert = require('node:assert/strict');
const { selectAccountForMemoryRelief } = require('../../backend/runtime/chromeMemoryRelief');

test('selectAccountForMemoryRelief skips visible or busy accounts and picks oldest idle account', () => {
  const now = 10_000_000;
  const picked = selectAccountForMemoryRelief({
    now,
    freeRamMb: 3000,
    lastGlobalReliefAt: 0,
    accounts: [
      { accountId: 'acc_visible', isConnected: true, isVisible: true, isBusy: false, connectedAt: now - 60 * 60 * 1000 },
      { accountId: 'acc_busy', isConnected: true, isVisible: false, isBusy: true, connectedAt: now - 55 * 60 * 1000 },
      { accountId: 'acc_young', isConnected: true, isVisible: false, isBusy: false, connectedAt: now - 10 * 60 * 1000 },
      { accountId: 'acc_old', isConnected: true, isVisible: false, isBusy: false, connectedAt: now - 40 * 60 * 1000 },
    ],
  });
  assert.ok(picked);
  assert.equal(picked.accountId, 'acc_old');
  assert.equal(picked.isLowRam, false);
});

test('selectAccountForMemoryRelief lowers age threshold to 15m when free RAM < 1.5 GB', () => {
  const now = 10_000_000;
  const picked = selectAccountForMemoryRelief({
    now,
    freeRamMb: 900,
    lastGlobalReliefAt: 0,
    accounts: [
      { accountId: 'acc_18m', isConnected: true, isVisible: false, isBusy: false, connectedAt: now - 18 * 60 * 1000 },
    ],
  });
  assert.ok(picked);
  assert.equal(picked.accountId, 'acc_18m');
  assert.equal(picked.isLowRam, true);
});

test('selectAccountForMemoryRelief respects global 90s cooldown', () => {
  const now = 10_000_000;
  const picked = selectAccountForMemoryRelief({
    now,
    freeRamMb: 800,
    lastGlobalReliefAt: now - 30 * 1000,
    accounts: [
      { accountId: 'acc_old', isConnected: true, isVisible: false, isBusy: false, connectedAt: now - 50 * 60 * 1000 },
    ],
  });
  assert.equal(picked, null);
});
