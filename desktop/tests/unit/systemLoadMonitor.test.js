const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeCpuPercent,
  createSystemLoadMonitor,
} = require('../../backend/runtime/systemLoadMonitor');
const {
  setPerformanceMode,
  resetPerformanceModeCache,
  resetLiveLoadState,
} = require('../../backend/runtime/performanceProfile');

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

function makeCpus(count, idlePerCore, busyPerCore) {
  return Array.from({ length: count }, () => ({
    times: { user: busyPerCore, nice: 0, sys: 0, idle: idlePerCore, irq: 0 },
  }));
}

test('computeCpuPercent computes accurate busy percentage from os.cpus tick deltas', () => {
  assert.equal(computeCpuPercent({ idle: 1000, total: 2000 }, { idle: 1200, total: 3000 }), 80);
  assert.equal(computeCpuPercent({ idle: 1000, total: 2000 }, { idle: 1900, total: 3000 }), 10);
  assert.equal(computeCpuPercent({ idle: 1000, total: 2000 }, { idle: 1000, total: 2000 }), 0);
});

test('systemLoadMonitor applies hysteresis: ignores single spike, downgrades after 2 critical ticks, recovers after 3 cool ticks', () => {
  const prevEnv = process.env.FB_CRM_PERF_MODE;
  delete process.env.FB_CRM_PERF_MODE;
  resetPerformanceModeCache();
  resetLiveLoadState();

  let idleTicks = 1000;
  let busyTicks = 1000;
  let freeBytes = 6000 * MB;
  let chromes = 2;

  const monitor = createSystemLoadMonitor({
    downgradeConfirmTicks: 2,
    upgradeConfirmTicks: 3,
    getCpus: () => makeCpus(8, idleTicks, busyTicks),
    getFreeMem: () => freeBytes,
    getTotalMem: () => 16 * GB,
    getRunningChromes: () => chromes,
  });

  const applied = [];
  const emitted = [];
  const deps = {
    InboxSyncScheduler: { applyPerformanceProfile: (p) => applied.push(p.effectiveProfile) },
    io: { emit: (ev, p) => emitted.push({ ev, effective: p.effectiveProfile }) },
  };

  try {
    // 1st critical spike (90% CPU) -> should NOT downgrade yet (hysteresis = 2)
    idleTicks += 100;
    busyTicks += 900;
    const s1 = monitor.sample(deps);
    assert.equal(s1.snapshot.cpuPercent, 90);
    assert.equal(s1.snapshot.dynamicProfile, null);

    // 2nd consecutive critical tick (90% CPU) -> downgrades to ultra_low
    idleTicks += 100;
    busyTicks += 900;
    const s2 = monitor.sample(deps);
    assert.equal(s2.snapshot.dynamicProfile, 'ultra_low');
    assert.equal(s2.snapshot.pressure, 'critical');
    assert.match(s2.snapshot.throttledReason, /CPU 90%/);

    // 1st & 2nd cool ticks (20% CPU) -> still stays ultra_low (needs 3 cool ticks)
    idleTicks += 800; busyTicks += 200;
    assert.equal(monitor.sample(deps).snapshot.dynamicProfile, 'ultra_low');
    idleTicks += 800; busyTicks += 200;
    assert.equal(monitor.sample(deps).snapshot.dynamicProfile, 'ultra_low');

    // 3rd consecutive cool tick -> recovers back to base profile (dynamicProfile = null)
    idleTicks += 800; busyTicks += 200;
    const s5 = monitor.sample(deps);
    assert.equal(s5.snapshot.dynamicProfile, null);
    assert.equal(s5.snapshot.pressure, 'normal');
  } finally {
    monitor.stop();
    resetLiveLoadState();
    resetPerformanceModeCache();
    if (prevEnv !== undefined) process.env.FB_CRM_PERF_MODE = prevEnv;
  }
});

test('systemLoadMonitor downgrades 16GB machine with >=4 Chromes in auto mode, but never overrides manual mode', () => {
  const prevEnv = process.env.FB_CRM_PERF_MODE;
  delete process.env.FB_CRM_PERF_MODE;
  resetPerformanceModeCache();
  resetLiveLoadState();

  let idleTicks = 1000;
  let busyTicks = 1000;
  let chromes = 5;

  const monitor = createSystemLoadMonitor({
    downgradeConfirmTicks: 2,
    upgradeConfirmTicks: 3,
    getCpus: () => makeCpus(8, idleTicks, busyTicks),
    getFreeMem: () => 5000 * MB,
    getTotalMem: () => 16 * GB,
    getRunningChromes: () => chromes,
  });

  try {
    // Auto mode: 2 ticks with 5 Chromes -> dynamicProfile drops to 'low'
    idleTicks += 700; busyTicks += 300;
    monitor.sample();
    idleTicks += 700; busyTicks += 300;
    const autoSample = monitor.sample();
    assert.equal(autoSample.snapshot.dynamicProfile, 'low');
    assert.match(autoSample.snapshot.throttledReason, /5 Chrome/);

    // User manually locks mode = 'high' -> effectiveProfile MUST stay 'high'
    const locked = setPerformanceMode('high', null);
    assert.equal(locked.mode, 'high');
    assert.equal(locked.effectiveProfile, 'high');
    assert.equal(locked.liveMetrics.dynamicProfile, null);
  } finally {
    monitor.stop();
    resetLiveLoadState();
    resetPerformanceModeCache();
    if (prevEnv !== undefined) process.env.FB_CRM_PERF_MODE = prevEnv;
  }
});
