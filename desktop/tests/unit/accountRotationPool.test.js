const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_SLICE_DURATION_MS,
  AccountRotationPool,
  computeRotationPlan,
  shouldAutoEnableRotation,
} = require('../../backend/runtime/accountRotationPool');

test('computeRotationPlan keeps pinned accounts always active and rotates remaining slots', () => {
  const now = 5_000_000;
  const all = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'a10'];
  const startedAt = new Map([
    ['a1', now - 600_000],
    ['a2', now - 600_000],
    ['a3', now - 240_000], // > 180s slice -> eligible to rotate out
    ['a4', now - 240_000],
  ]);

  const plan = computeRotationPlan({
    allAccountIds: all,
    pinnedAccountIds: ['a1', 'a2'],
    runningAccountIds: ['a1', 'a2', 'a3', 'a4'],
    startedAtByAccount: startedAt,
    maxActiveChromes: 4,
    sliceDurationMs: 180_000,
    rotationCursor: 0,
    now,
  });

  assert.ok(plan.targetActiveIds.includes('a1'));
  assert.ok(plan.targetActiveIds.includes('a2'));
  assert.equal(plan.targetActiveIds.length, 4);
  assert.deepEqual(plan.toStopIds.sort(), ['a3', 'a4']);
  assert.deepEqual(plan.toStartIds.sort(), ['a5', 'a6']);
});

test('computeRotationPlan never stops a busy or visible rotating account', () => {
  const now = 5_000_000;
  const plan = computeRotationPlan({
    allAccountIds: ['a1', 'a2', 'a3', 'a4', 'a5'],
    pinnedAccountIds: ['a1'],
    runningAccountIds: ['a1', 'a2', 'a3'],
    startedAtByAccount: new Map([
      ['a2', now - 300_000],
      ['a3', now - 300_000],
    ]),
    busyAccountIds: new Set(['a2']),
    visibleAccountIds: new Set(['a3']),
    maxActiveChromes: 3,
    sliceDurationMs: 180_000,
    now,
  });

  assert.deepEqual(plan.toStopIds, []);
  assert.ok(plan.targetActiveIds.includes('a2'));
  assert.ok(plan.targetActiveIds.includes('a3'));
});

test('computeRotationPlan wakes temp-pinned account immediately on demand', () => {
  const now = 5_000_000;
  const plan = computeRotationPlan({
    allAccountIds: ['a1', 'a2', 'a3', 'a4', 'a5'],
    pinnedAccountIds: ['a1'],
    tempPinnedUntil: new Map([['a5', now + 600_000]]),
    runningAccountIds: ['a1', 'a2', 'a3'],
    startedAtByAccount: new Map([
      ['a2', now - 300_000],
      ['a3', now - 300_000],
    ]),
    maxActiveChromes: 3,
    sliceDurationMs: 180_000,
    now,
  });

  assert.ok(plan.targetActiveIds.includes('a5'));
  assert.ok(plan.toStartIds.includes('a5'));
});

test('AccountRotationPool defaults to 10-minute slice and smart auto-enables on <=16GB with >=8 accounts unless user opted out', () => {
  assert.equal(DEFAULT_SLICE_DURATION_MS, 600_000);
  const GB = 1024 * 1024 * 1024;
  assert.equal(shouldAutoEnableRotation(10, 16 * GB), true);
  assert.equal(shouldAutoEnableRotation(5, 16 * GB), false);
  assert.equal(shouldAutoEnableRotation(10, 32 * GB), false);

  const pool = new AccountRotationPool();
  const autoCfg = pool.resolveEffectiveConfig(null, 10, 16 * GB);
  assert.equal(autoCfg.enabled, true);
  assert.equal(pool.autoEnabled, true);

  // Explicit user opt-out must be respected
  pool.saveConfig({ enabled: false }, null);
  const afterOptOut = pool.resolveEffectiveConfig(null, 10, 16 * GB);
  assert.equal(afterOptOut.enabled, false);
  assert.equal(pool.autoEnabled, false);
});

test('10-account 1-by-1 rotation visits every account fairly without skipping or immediately reopening stopped accounts', async () => {
  const pool = new AccountRotationPool();
  const allIds = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'a10'];
  const running = new Set(['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  let simNow = 10_000_000;
  allIds.slice(0, 6).forEach((id, idx) => pool.startedAtByAccount.set(id, simNow + idx * 1000));
  simNow += 700_000; // > 10 phút -> cả 6 acc ban đầu đều hết lượt

  pool.saveConfig({ enabled: true, maxActiveChromes: 6, sliceDurationMs: 600_000, pinnedAccountIds: [] }, null);
  pool.rotationCursor = 6; // filterInitialAccounts đã mở 0..5 -> cursor ở a7

  const fakeDb = {
    prepare(sql) {
      if (sql.includes('FROM accounts')) {
        return { all: () => allIds.map((id) => ({ id, profile_dir: `p_${id}` })) };
      }
      if (sql.includes('FROM message_queue')) {
        return { all: () => [] };
      }
      if (sql.includes('SELECT value FROM system_settings')) {
        return { get: () => null };
      }
      return { run: () => {}, get: () => null, all: () => [] };
    },
    exec() {},
  };

  const startedOrder = [];
  const stoppedOrder = [];
  const fakeProcessManager = {
    resolveAccountProfileDir: (dir) => dir,
    hasValidFacebookProfile: () => true,
    getStatus: (id) => (running.has(id) ? 'RUNNING' : 'STOPPED'),
    wasLaunchedByThisRun: () => true,
    processes: new Map(),
    async stopAccountProcessAsync(id) {
      running.delete(id);
      stoppedOrder.push(id);
      return true;
    },
    async startAccountProcess(id) {
      running.add(id);
      startedOrder.push(id);
      return true;
    },
  };

  pool.deps = { db: fakeDb, processManager: fakeProcessManager };

  // Chạy 6 tick liên tiếp (mỗi tick cách 30s) -> phải mở tuần tự a7, a8, a9, a10, a1, a2
  for (let tick = 0; tick < 6; tick++) {
    await pool.reconcile(simNow + tick * 30_000);
  }

  assert.deepEqual(stoppedOrder, ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']);
  assert.deepEqual(startedOrder, ['a7', 'a8', 'a9', 'a10', 'a1', 'a2']);
  assert.equal(running.size, 6);
});

test('computeRotationPlan evicts oldest rotating account past minSliceMs when tempPinned needs a slot', () => {
  const now = 10_000_000;
  const plan = computeRotationPlan({
    allAccountIds: ['a1', 'a2', 'a3', 'a4', 'a5'],
    pinnedAccountIds: ['a1'],
    tempPinnedUntil: new Map([['a5', now + 600_000]]),
    runningAccountIds: ['a1', 'a2', 'a3', 'a4'],
    startedAtByAccount: new Map([
      ['a2', now - 250_000], // > 180s minSlice, < 600s fullSlice -> oldest, phải nhường slot
      ['a3', now - 200_000],
      ['a4', now - 100_000], // < 180s minSlice -> giữ
    ]),
    maxActiveChromes: 4,
    sliceDurationMs: 600_000,
    minSliceMs: 180_000,
    now,
  });

  assert.deepEqual(plan.toStartIds, ['a5']);
  assert.deepEqual(plan.toStopIds, ['a2']);
  assert.equal(plan.targetActiveIds.length, 4);
});
