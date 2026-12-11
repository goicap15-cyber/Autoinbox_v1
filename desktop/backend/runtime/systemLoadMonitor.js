const os = require('os');
const {
  getActivePerformanceProfile,
  setLiveLoadState,
  detectAutoProfile,
} = require('./performanceProfile');

const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;
const PROFILE_ORDER = ['ultra_low', 'low', 'balanced', 'high'];

function snapshotCpuTimes(cpus = os.cpus()) {
  let idle = 0;
  let total = 0;
  for (const cpu of cpus || []) {
    const t = cpu?.times || {};
    idle += Number(t.idle || 0);
    total += Number(t.user || 0) + Number(t.nice || 0) + Number(t.sys || 0) + Number(t.idle || 0) + Number(t.irq || 0);
  }
  return { idle, total };
}

function computeCpuPercent(prev, curr) {
  if (!prev || !curr) return 0;
  const deltaTotal = curr.total - prev.total;
  const deltaIdle = curr.idle - prev.idle;
  if (deltaTotal <= 0) return 0;
  const busy = Math.max(0, deltaTotal - Math.max(0, deltaIdle));
  return Math.max(0, Math.min(100, Math.round((busy / deltaTotal) * 100)));
}

function countRunningChromes(processManager) {
  if (!processManager) return 0;
  if (typeof processManager.getRunningCount === 'function') {
    return Math.max(0, Number(processManager.getRunningCount()) || 0);
  }
  if (processManager.processes && typeof processManager.processes.values === 'function') {
    let count = 0;
    for (const entry of processManager.processes.values()) {
      if (entry && entry.status === 'RUNNING') count += 1;
    }
    return count;
  }
  return 0;
}

function evaluateLoadPressure({ cpuPercent, freeRamMb, totalMemBytes, runningChromes }) {
  const reasons = [];
  const isUpTo16Gb = Number(totalMemBytes || 0) <= 17 * GB;

  const isCriticalCpu = cpuPercent >= 85;
  const isCriticalRam = freeRamMb < 250;
  const isCriticalChromes = isUpTo16Gb && runningChromes >= 6;
  if (isCriticalCpu) reasons.push(`CPU ${cpuPercent}%`);
  if (isCriticalRam) reasons.push(`RAM trống ${freeRamMb} MB`);
  if (isCriticalChromes) reasons.push(`${runningChromes} Chrome đang chạy`);
  if (isCriticalCpu || isCriticalRam || isCriticalChromes) {
    return { pressure: 'critical', reason: reasons.join(', ') };
  }

  const isHighCpu = cpuPercent >= 70;
  const isHighRam = freeRamMb < 500;
  const isHighChromes = runningChromes >= 4;
  if (isHighCpu) reasons.push(`CPU ${cpuPercent}%`);
  if (isHighRam) reasons.push(`RAM trống ${freeRamMb} MB`);
  if (isHighChromes) reasons.push(`${runningChromes} Chrome đang chạy`);
  if (isHighCpu || isHighRam || isHighChromes) {
    return { pressure: 'high', reason: reasons.join(', ') };
  }

  if (cpuPercent < 55 && freeRamMb >= 700 && runningChromes < 4) {
    return { pressure: 'normal', reason: null };
  }

  return { pressure: 'moderate', reason: null };
}

function resolveTargetProfileForPressure(baseProfile, pressure) {
  const baseIdx = Math.max(0, PROFILE_ORDER.indexOf(baseProfile));
  if (pressure === 'critical') return 'ultra_low';
  if (pressure === 'high') {
    const lowIdx = PROFILE_ORDER.indexOf('low');
    return PROFILE_ORDER[Math.min(baseIdx, lowIdx)];
  }
  return baseProfile;
}

function createSystemLoadMonitor({
  intervalMs = 10000,
  downgradeConfirmTicks = 2,
  upgradeConfirmTicks = 3,
  getCpus = () => os.cpus(),
  getFreeMem = () => os.freemem(),
  getTotalMem = () => os.totalmem(),
  getRunningChromes = null,
} = {}) {
  let prevCpuSnap = snapshotCpuTimes(getCpus());
  let timer = null;
  let activeDynamicProfile = null;
  let activePressure = 'normal';
  let activeReason = null;
  let highStreak = 0;
  let criticalStreak = 0;
  let coolStreak = 0;
  let lastSnapshot = null;

  function sample({ db = null, processManager = null, InboxSyncScheduler = null, io = null } = {}) {
    const currCpuSnap = snapshotCpuTimes(getCpus());
    const cpuPercent = computeCpuPercent(prevCpuSnap, currCpuSnap);
    prevCpuSnap = currCpuSnap;

    const totalMemBytes = Number(getTotalMem()) || 0;
    const freeMemBytes = Math.max(0, Number(getFreeMem()) || 0);
    const freeRamMb = Math.round(freeMemBytes / MB);
    const cpuCount = Math.max(1, (getCpus() || []).length);
    const runningChromes = typeof getRunningChromes === 'function'
      ? Math.max(0, Number(getRunningChromes()) || 0)
      : countRunningChromes(processManager);

    const baseProfile = detectAutoProfile(totalMemBytes, cpuCount);
    const { pressure, reason } = evaluateLoadPressure({
      cpuPercent,
      freeRamMb,
      totalMemBytes,
      runningChromes,
    });

    if (pressure === 'critical') {
      criticalStreak += 1;
      highStreak += 1;
      coolStreak = 0;
    } else if (pressure === 'high') {
      criticalStreak = 0;
      highStreak += 1;
      coolStreak = 0;
    } else if (pressure === 'normal') {
      criticalStreak = 0;
      highStreak = 0;
      coolStreak += 1;
    } else {
      // moderate: hold steady, neither downgrade nor recover
      criticalStreak = 0;
      highStreak = 0;
      coolStreak = 0;
    }

    const prevProfileBefore = getActivePerformanceProfile(db);
    let nextDynamicProfile = activeDynamicProfile;
    let nextPressure = activePressure;
    let nextReason = activeReason;

    if (criticalStreak >= downgradeConfirmTicks) {
      nextDynamicProfile = resolveTargetProfileForPressure(baseProfile, 'critical');
      nextPressure = 'critical';
      nextReason = reason;
    } else if (highStreak >= downgradeConfirmTicks) {
      const target = resolveTargetProfileForPressure(baseProfile, 'high');
      const curIdx = PROFILE_ORDER.indexOf(nextDynamicProfile || baseProfile);
      const targetIdx = PROFILE_ORDER.indexOf(target);
      if (targetIdx < curIdx || !nextDynamicProfile) {
        nextDynamicProfile = target;
      }
      nextPressure = 'high';
      nextReason = reason;
    } else if (coolStreak >= upgradeConfirmTicks && activeDynamicProfile) {
      nextDynamicProfile = null;
      nextPressure = 'normal';
      nextReason = null;
    }

    activeDynamicProfile = nextDynamicProfile === baseProfile ? null : nextDynamicProfile;
    activePressure = activeDynamicProfile ? nextPressure : 'normal';
    activeReason = activeDynamicProfile ? nextReason : null;

    lastSnapshot = {
      cpuPercent,
      freeRamMb,
      freeRamGb: Math.round((freeMemBytes / GB) * 10) / 10,
      runningChromes,
      pressure: activePressure,
      rawPressure: pressure,
      dynamicProfile: activeDynamicProfile,
      baseProfile,
      throttledReason: activeReason,
      sampledAt: Date.now(),
    };
    setLiveLoadState(lastSnapshot);

    const nextProfileAfter = getActivePerformanceProfile(db);
    const effectiveChanged = prevProfileBefore.effectiveProfile !== nextProfileAfter.effectiveProfile;
    if (effectiveChanged && nextProfileAfter.mode === 'auto') {
      if (InboxSyncScheduler && typeof InboxSyncScheduler.applyPerformanceProfile === 'function') {
        InboxSyncScheduler.applyPerformanceProfile(nextProfileAfter);
      }
      io?.emit?.('PERFORMANCE_MODE_UPDATED', nextProfileAfter);
      console.log(
        `[SystemLoad] Auto-adjusted performance profile: ${prevProfileBefore.effectiveProfile} -> ${nextProfileAfter.effectiveProfile} `
        + `(CPU=${cpuPercent}%, freeRAM=${freeRamMb}MB, chromes=${runningChromes}${activeReason ? ', reason=' + activeReason : ''})`
      );
    }

    return {
      snapshot: lastSnapshot,
      profile: nextProfileAfter,
      effectiveChanged,
    };
  }

  function start(deps = {}) {
    if (timer) return;
    prevCpuSnap = snapshotCpuTimes(getCpus());
    timer = setInterval(() => {
      try {
        sample(deps);
      } catch (_) {}
    }, Math.max(1000, Number(intervalMs) || 10000));
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getLastSnapshot() {
    return lastSnapshot ? { ...lastSnapshot } : null;
  }

  return {
    start,
    stop,
    sample,
    getLastSnapshot,
  };
}

const defaultMonitor = createSystemLoadMonitor();

module.exports = {
  PROFILE_ORDER,
  snapshotCpuTimes,
  computeCpuPercent,
  countRunningChromes,
  evaluateLoadPressure,
  resolveTargetProfileForPressure,
  createSystemLoadMonitor,
  start: (deps) => defaultMonitor.start(deps),
  stop: () => defaultMonitor.stop(),
  sample: (deps) => defaultMonitor.sample(deps),
  getLastSnapshot: () => defaultMonitor.getLastSnapshot(),
};
