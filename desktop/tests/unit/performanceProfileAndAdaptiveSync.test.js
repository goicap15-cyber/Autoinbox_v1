const test = require('node:test');
const assert = require('node:assert/strict');
const { getTestDatabase } = require('../helpers/testDatabase');
const {
  resolvePerformanceProfile,
  setPerformanceMode,
  getActivePerformanceProfile,
  resetPerformanceModeCache,
} = require('../../backend/runtime/performanceProfile');
const { InboxSyncScheduler } = require('../../backend/services/InboxSyncScheduler');
const processManager = require('../../backend/services/ProcessManager');

const GB = 1024 * 1024 * 1024;

test('resolvePerformanceProfile auto-detects low, balanced, and high profiles from RAM & CPU', () => {
  const lowRam = resolvePerformanceProfile({ mode: 'auto', totalMemBytes: 8 * GB, cpuCount: 8 });
  assert.equal(lowRam.effectiveProfile, 'low');
  assert.equal(lowRam.startupChromeConcurrency, 1);
  assert.equal(lowRam.backgroundMediaPrefetch, false);

  const lowCpu = resolvePerformanceProfile({ mode: 'auto', totalMemBytes: 16 * GB, cpuCount: 4 });
  assert.equal(lowCpu.effectiveProfile, 'low');

  const balanced = resolvePerformanceProfile({ mode: 'auto', totalMemBytes: 12 * GB, cpuCount: 6 });
  assert.equal(balanced.effectiveProfile, 'balanced');
  assert.equal(balanced.startupChromeConcurrency, 2);
  assert.equal(balanced.backgroundMediaPrefetch, true);

  const high = resolvePerformanceProfile({ mode: 'auto', totalMemBytes: 16 * GB, cpuCount: 8 });
  assert.equal(high.effectiveProfile, 'high');
  assert.equal(high.startupChromeConcurrency, 3);
  assert.equal(high.backgroundMediaPrefetch, true);
});

test('setPerformanceMode persists to system_settings and overrides auto-detection', () => {
  const db = getTestDatabase(':memory:');
  const prevEnv = process.env.FB_CRM_PERF_MODE;
  delete process.env.FB_CRM_PERF_MODE;
  try {
    resetPerformanceModeCache();
    const saved = setPerformanceMode('low', db);
    assert.equal(saved.mode, 'low');
    assert.equal(saved.effectiveProfile, 'low');

    resetPerformanceModeCache();
    const reloaded = getActivePerformanceProfile(db);
    assert.equal(reloaded.mode, 'low');
    assert.equal(reloaded.effectiveProfile, 'low');

    const switched = setPerformanceMode('high', db);
    assert.equal(switched.mode, 'high');
    assert.equal(switched.effectiveProfile, 'high');
  } finally {
    resetPerformanceModeCache();
    if (prevEnv !== undefined) process.env.FB_CRM_PERF_MODE = prevEnv;
    db.close();
  }
});

test('InboxSyncScheduler backs off idle accounts and wakes immediately on markAccountActive', () => {
  const lowProfile = resolvePerformanceProfile({ mode: 'low', totalMemBytes: 8 * GB, cpuCount: 4 });
  const scheduler = new InboxSyncScheduler({
    adaptiveIntervals: lowProfile.syncIntervals,
    enableAdaptiveBackoff: true,
  });
  scheduler.registerAccount('acc_idle');
  try {
    const state = scheduler.accounts.get('acc_idle');
    const now = Date.now();

    state.lastActivityAt = now - 5000;
    assert.equal(scheduler.getEffectiveTickDelayMs(state, now), 2000);

    state.lastActivityAt = now - 90000;
    assert.equal(scheduler.getEffectiveTickDelayMs(state, now), 6000);

    state.lastActivityAt = now - 400000;
    assert.equal(scheduler.getEffectiveTickDelayMs(state, now), 15000);

    // Simulate sleeping on deep idle, then wake up immediately on activity
    state.currentDelayMs = 15000;
    scheduler.markAccountActive('acc_idle', now);
    assert.equal(state.currentDelayMs, 2000);
    assert.equal(scheduler.getEffectiveTickDelayMs(state, now), 2000);

    // Live profile switch updates active interval without restart
    const highProfile = resolvePerformanceProfile({ mode: 'high', totalMemBytes: 16 * GB, cpuCount: 8 });
    scheduler.applyPerformanceProfile(highProfile);
    assert.equal(scheduler.sidebarIntervalMs, 2000);
  } finally {
    scheduler.unregisterAccount('acc_idle');
  }
});

test('ProcessManager.getCommonChromeArgs applies Low-RAM Chrome flags in low performance mode', () => {
  const prevEnv = process.env.FB_CRM_PERF_MODE;
  process.env.FB_CRM_PERF_MODE = 'low';
  resetPerformanceModeCache();
  try {
    const args = processManager.getCommonChromeArgs();
    assert.ok(args.includes('--disk-cache-size=33554432'));
    assert.ok(args.includes('--media-cache-size=16777216'));
    assert.ok(args.includes('--renderer-process-limit=2'));
    assert.ok(args.includes('--js-flags=--max-old-space-size=384'));
    assert.ok(args.includes('--disable-background-timer-throttling'));
  } finally {
    if (prevEnv === undefined) delete process.env.FB_CRM_PERF_MODE;
    else process.env.FB_CRM_PERF_MODE = prevEnv;
    resetPerformanceModeCache();
  }
});
