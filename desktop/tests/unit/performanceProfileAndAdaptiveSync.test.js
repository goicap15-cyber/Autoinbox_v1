const test = require('node:test');
const assert = require('node:assert/strict');
const { getTestDatabase } = require('../helpers/testDatabase');
const {
  resolvePerformanceProfile,
  setPerformanceMode,
  getActivePerformanceProfile,
  resetPerformanceModeCache,
  checkMemoryGuard,
} = require('../../backend/runtime/performanceProfile');
const { InboxSyncScheduler } = require('../../backend/services/InboxSyncScheduler');
const processManager = require('../../backend/services/ProcessManager');

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

test('resolvePerformanceProfile auto-detects ultra_low, low, balanced, and high profiles from RAM & CPU', () => {
  const ultraLowRam = resolvePerformanceProfile({ mode: 'auto', totalMemBytes: 4 * GB, cpuCount: 4, freeMemBytes: 900 * MB });
  assert.equal(ultraLowRam.effectiveProfile, 'ultra_low');
  assert.equal(ultraLowRam.startupChromeConcurrency, 1);
  assert.equal(ultraLowRam.startupChromeStaggerMs, 4000);
  assert.equal(ultraLowRam.backgroundMediaPrefetch, false);
  assert.equal(ultraLowRam.ui.reduceEffects, true);
  assert.equal(ultraLowRam.sqlite.cacheSizeKb, -4000);
  assert.equal(ultraLowRam.sqlite.mmapSize, 0);

  const ultraLowCpu = resolvePerformanceProfile({ mode: 'auto', totalMemBytes: 8 * GB, cpuCount: 2 });
  assert.equal(ultraLowCpu.effectiveProfile, 'ultra_low');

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

test('ultra_low mode keeps Chrome fingerprint safe (no --disable-gpu / no imagesEnabled=false) and checkMemoryGuard warns below threshold', () => {
  const prevEnv = process.env.FB_CRM_PERF_MODE;
  process.env.FB_CRM_PERF_MODE = 'ultra_low';
  resetPerformanceModeCache();
  try {
    const args = processManager.getCommonChromeArgs();
    assert.ok(!args.includes('--disable-gpu'));
    assert.ok(!args.includes('--disable-gpu-compositing'));
    assert.ok(!args.some((a) => a.includes('imagesEnabled=false')));
    assert.ok(!args.some((a) => a.includes('--max-old-space-size=256')));

    const ultraProfile = resolvePerformanceProfile({ mode: 'ultra_low', totalMemBytes: 4 * GB, cpuCount: 2, freeMemBytes: 150 * MB });
    assert.equal(ultraProfile.memoryGuard.lowMemory, true);
    assert.match(ultraProfile.memoryGuard.warningMessage, /150 MB/);

    // 394 MB free on Windows (with Standby cache available) should NOT false-alarm
    const okWindowsGuard = checkMemoryGuard(ultraProfile, 394 * MB);
    assert.equal(okWindowsGuard.lowMemory, false);
    assert.equal(okWindowsGuard.warningMessage, null);

    // Verify 2s -> 10s -> 30s adaptive backoff for ultra_low
    const scheduler = new InboxSyncScheduler({ adaptiveIntervals: ultraProfile.syncIntervals, enableAdaptiveBackoff: true });
    scheduler.registerAccount('acc_old_pc');
    try {
      const state = scheduler.accounts.get('acc_old_pc');
      const now = Date.now();
      state.lastActivityAt = now - 5000;
      assert.equal(scheduler.getEffectiveTickDelayMs(state, now), 2000);
      state.lastActivityAt = now - 90000;
      assert.equal(scheduler.getEffectiveTickDelayMs(state, now), 10000);
      state.lastActivityAt = now - 400000;
      assert.equal(scheduler.getEffectiveTickDelayMs(state, now), 30000);
    } finally {
      scheduler.unregisterAccount('acc_old_pc');
    }
  } finally {
    if (prevEnv === undefined) delete process.env.FB_CRM_PERF_MODE;
    else process.env.FB_CRM_PERF_MODE = prevEnv;
    resetPerformanceModeCache();
  }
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

test('ProcessManager.getCommonChromeArgs keeps safe cache sizing without squeezing V8 or renderer limits across all modes', () => {
  const prevEnv = process.env.FB_CRM_PERF_MODE;
  try {
    for (const mode of ['ultra_low', 'low', 'balanced', 'high']) {
      process.env.FB_CRM_PERF_MODE = mode;
      resetPerformanceModeCache();
      const args = processManager.getCommonChromeArgs();
      assert.ok(!args.some((a) => a.startsWith('--renderer-process-limit=')));
      assert.ok(!args.some((a) => a.includes('--max-old-space-size=')));
      assert.ok(!args.includes('--disable-gpu'));
      assert.ok(args.includes('--disable-background-timer-throttling'));
    }
    process.env.FB_CRM_PERF_MODE = 'low';
    resetPerformanceModeCache();
    const lowArgs = processManager.getCommonChromeArgs();
    assert.ok(lowArgs.includes('--disk-cache-size=33554432'));
    assert.ok(lowArgs.includes('--media-cache-size=16777216'));
  } finally {
    if (prevEnv === undefined) delete process.env.FB_CRM_PERF_MODE;
    else process.env.FB_CRM_PERF_MODE = prevEnv;
    resetPerformanceModeCache();
  }
});

test('crmResources.controller updatePerformanceMode hot-applies new profile directly to InboxSyncScheduler singleton', () => {
  const db = getTestDatabase(':memory:');
  const prevEnv = process.env.FB_CRM_PERF_MODE;
  delete process.env.FB_CRM_PERF_MODE;
  const singletonScheduler = require('../../backend/services/InboxSyncScheduler');
  const { createCrmResourcesController } = require('../../backend/controllers/crmResources.controller');
  try {
    resetPerformanceModeCache();
    const emitted = [];
    const ctrl = createCrmResourcesController({
      db,
      io: { emit: (ev, payload) => emitted.push({ ev, payload }) },
    });
    let jsonPayload = null;
    ctrl.updatePerformanceMode(
      { body: { mode: 'ultra_low' } },
      {
        status: () => ({ json: (v) => { jsonPayload = v; } }),
        json: (v) => { jsonPayload = v; },
      }
    );
    assert.equal(jsonPayload?.success, true);
    assert.equal(jsonPayload?.effectiveProfile, 'ultra_low');
    assert.equal(singletonScheduler.adaptiveConfig.deepIdleMs, 30000);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].ev, 'PERFORMANCE_MODE_UPDATED');
  } finally {
    resetPerformanceModeCache();
    if (prevEnv !== undefined) process.env.FB_CRM_PERF_MODE = prevEnv;
    db.close();
  }
});
