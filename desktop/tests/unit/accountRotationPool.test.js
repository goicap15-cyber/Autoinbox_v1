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
