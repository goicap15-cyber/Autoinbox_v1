const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  resolveStartupChromeConcurrency,
  scheduleBackgroundHideAfterConnect,
  launchAccountsWithBoundedConcurrency,
} = require('../../backend/runtime/startupChromePool');

test('resolveStartupChromeConcurrency picks safe defaults by RAM and clamps env override', () => {
  const gb = 1024 * 1024 * 1024;
  assert.equal(resolveStartupChromeConcurrency('', 8 * gb), 2);
  assert.equal(resolveStartupChromeConcurrency('', 16 * gb), 3);
  assert.equal(resolveStartupChromeConcurrency('1', 32 * gb), 1);
  assert.equal(resolveStartupChromeConcurrency('4', 8 * gb), 4);
  assert.equal(resolveStartupChromeConcurrency('99', 32 * gb), 4);
});

test('launchAccountsWithBoundedConcurrency enforces concurrency cap, stagger, and isolates failures', async () => {
  let active = 0;
  let maxActive = 0;
  const startTimes = [];
  const items = [1, 2, 3, 4, 5];

  const results = await launchAccountsWithBoundedConcurrency(items, async (item) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    startTimes.push(Date.now());
    try {
      if (item === 2) throw new Error('simulated checkpoint failure');
      await new Promise((r) => setTimeout(r, 35));
      return { ok: true, item };
    } finally {
      active -= 1;
    }
  }, { concurrency: 2, staggerMs: 20 });

  assert.equal(maxActive, 2);
  assert.equal(results.length, 5);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, false);
  assert.equal(results[4].ok, true);
  // Ensure stagger was applied between launch starts
  assert.ok(startTimes[1] - startTimes[0] >= 15, `expected stagger >=15ms, got ${startTimes[1] - startTimes[0]}`);
});

test('scheduleBackgroundHideAfterConnect is non-blocking and hides once extension connects', async () => {
  const requests = new Map([['acc_1', 12345]]);
  const connections = new Set(['acc_1']);
  let hiddenAccount = null;
  let emittedEvent = null;

  const t0 = Date.now();
  scheduleBackgroundHideAfterConnect({
    accountId: 'acc_1',
    requestedAt: 12345,
    delays: [20, 50],
    backgroundAfterConnectRequests: requests,
    extensionConnections: connections,
    processManager: {
      hideAccountProcess: async (id) => {
        hiddenAccount = id;
        return { success: true };
      },
    },
    io: {
      emit: (evt, payload) => {
        emittedEvent = { evt, payload };
      },
    },
  });
  // Must return immediately (< 15ms) without blocking caller
  assert.ok(Date.now() - t0 < 15);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(hiddenAccount, 'acc_1');
  assert.equal(requests.has('acc_1'), false);
  assert.equal(emittedEvent?.evt, 'ACCOUNT_DISPLAY_CHANGED');
  assert.equal(emittedEvent?.payload?.account_id, 'acc_1');
});

test('ProcessManager supports _inFlightAccountStarts dedup, snapshotRunningChromeProfilesAsync and skipNavigationWait', () => {
  const pmSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/ProcessManager.js'), 'utf8');
  assert.match(pmSrc, /_inFlightAccountStarts/);
  assert.match(pmSrc, /snapshotRunningChromeProfilesAsync/);
  assert.match(pmSrc, /skipNavigationWait/);
  assert.match(pmSrc, /if \(skipNavigationWait\)/);
});
