const os = require('os');

const SETTINGS_KEY = 'performance_mode';
const VALID_MODES = new Set(['auto', 'ultra_low', 'low', 'balanced', 'high']);
const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

let cachedMode = null;
let liveLoadState = null;

function setLiveLoadState(snapshot) {
  liveLoadState = snapshot ? { ...snapshot } : null;
}

function getLiveLoadState() {
  return liveLoadState ? { ...liveLoadState } : null;
}

function resetLiveLoadState() {
  liveLoadState = null;
}

function normalizeMode(value) {
  const raw = String(value || '').trim().toLowerCase();
  return VALID_MODES.has(raw) ? raw : 'auto';
}

function getHardwareInfo(
  totalMemBytes = os.totalmem(),
  cpuCount = (os.cpus() || []).length,
  freeMemBytes = os.freemem()
) {
  const bytes = Number(totalMemBytes) || 0;
  const freeBytes = Math.max(0, Number(freeMemBytes) || 0);
  const totalRamGb = Math.max(1, Math.round((bytes / GB) * 10) / 10);
  const freeRamGb = Math.round((freeBytes / GB) * 10) / 10;
  const freeRamMb = Math.round(freeBytes / MB);
  const cpuCores = Math.max(1, Number(cpuCount) || 1);
  return {
    totalRamGb,
    freeRamGb,
    freeRamMb,
    cpuCores,
    totalMemBytes: bytes,
    freeMemBytes: freeBytes,
  };
}

function getRecommendedMaxActiveChromes(totalMemBytes = os.totalmem()) {
  const bytes = Number(totalMemBytes) || 0;
  if (bytes <= 4.5 * GB) return 2;
  if (bytes <= 8.5 * GB) return 3;
  if (bytes <= 17 * GB) return 6;
  return 12;
}

function detectAutoProfile(totalMemBytes = os.totalmem(), cpuCount = (os.cpus() || []).length) {
  const bytes = Number(totalMemBytes) || 0;
  const cores = Math.max(1, Number(cpuCount) || 1);
  if (bytes <= 4.5 * GB || cores <= 2) return 'ultra_low';
  if (bytes <= 8.5 * GB || cores <= 4) return 'low';
  if (bytes >= 15.5 * GB && cores >= 8) return 'high';
  return 'balanced';
}

const PROFILE_PRESETS = {
  ultra_low: {
    startupChromeConcurrency: 1,
    startupChromeStaggerMs: 4000,
    maxRecommendedChromes: 2,
    lowFreeRamWarningMb: 220,
    autoReconnectMinFreeRamMb: 200,
    syncIntervals: {
      activeMs: 2000,
      warmIdleMs: 10000,
      deepIdleMs: 30000,
      warmIdleAfterMs: 60000,
      deepIdleAfterMs: 300000,
    },
    // Giữ Chrome hoàn toàn tự nhiên (không ép --disable-gpu, không chặn ảnh, không bóp V8 256MB)
    // để đảm bảo an toàn tối đa chống Facebook Checkpoint.
    chrome: {
      diskCacheBytes: 0, // Let Chrome auto-manage disk cache like normal desktop Chrome
      mediaCacheBytes: 0,
      rendererProcessLimit: 0,
      v8MaxOldSpaceMb: 0,
    },
    sqlite: {
      cacheSizeKb: -4000, // 4 MB
      busyTimeoutMs: 5000,
      mmapSize: 0,
    },
    ui: {
      reduceEffects: true,
    },
    backgroundMediaPrefetch: false,
  },
  low: {
    startupChromeConcurrency: 2,
    startupChromeStaggerMs: 800,
    maxRecommendedChromes: 4,
    lowFreeRamWarningMb: 220,
    autoReconnectMinFreeRamMb: 0,
    syncIntervals: {
      activeMs: 2000,
      warmIdleMs: 6000,
      deepIdleMs: 15000,
      warmIdleAfterMs: 60000,
      deepIdleAfterMs: 300000,
    },
    chrome: {
      diskCacheBytes: 0, // Let Chrome auto-manage disk cache like normal desktop Chrome
      mediaCacheBytes: 0,
      rendererProcessLimit: 0,
      v8MaxOldSpaceMb: 0,
    },
    sqlite: {
      cacheSizeKb: -16000, // 16 MB
      busyTimeoutMs: 5000,
      mmapSize: null,
    },
    ui: {
      reduceEffects: false,
    },
    backgroundMediaPrefetch: false,
  },
  balanced: {
    startupChromeConcurrency: 2,
    startupChromeStaggerMs: 500,
    maxRecommendedChromes: 8,
    lowFreeRamWarningMb: 200,
    autoReconnectMinFreeRamMb: 0,
    syncIntervals: {
      activeMs: 2000,
      warmIdleMs: 5000,
      deepIdleMs: 10000,
      warmIdleAfterMs: 60000,
      deepIdleAfterMs: 300000,
    },
    chrome: {
      diskCacheBytes: 0,
      mediaCacheBytes: 0,
      rendererProcessLimit: 0,
      v8MaxOldSpaceMb: 0,
    },
    sqlite: {
      cacheSizeKb: -32000, // 32 MB
      busyTimeoutMs: 5000,
      mmapSize: null,
    },
    ui: {
      reduceEffects: false,
    },
    backgroundMediaPrefetch: true,
  },
  high: {
    startupChromeConcurrency: 3,
    startupChromeStaggerMs: 400,
    maxRecommendedChromes: 16,
    lowFreeRamWarningMb: 180,
    autoReconnectMinFreeRamMb: 0,
    syncIntervals: {
      activeMs: 2000,
      warmIdleMs: 4000,
      deepIdleMs: 8000,
      warmIdleAfterMs: 90000,
      deepIdleAfterMs: 300000,
    },
    chrome: {
      diskCacheBytes: 0,
      mediaCacheBytes: 0,
      rendererProcessLimit: 0,
      v8MaxOldSpaceMb: 0,
    },
    sqlite: {
      cacheSizeKb: -64000, // 64 MB
      busyTimeoutMs: 5000,
      mmapSize: null,
    },
    ui: {
      reduceEffects: false,
    },
    backgroundMediaPrefetch: true,
  },
};

function checkMemoryGuard(profile, freeMemBytes = os.freemem()) {
  const thresholdMb = Number(profile?.lowFreeRamWarningMb) || 220;
  const freeRamMb = Math.max(0, Math.round((Number(freeMemBytes) || 0) / MB));
  const lowMemory = freeRamMb < thresholdMb;
  return {
    lowMemory,
    freeRamMb,
    thresholdMb,
    warningMessage: lowMemory
      ? `RAM trống chỉ còn ${freeRamMb} MB (dưới mức an toàn ${thresholdMb} MB) — nên tắt bớt tài khoản đang rảnh để tránh giật/đơ máy.`
      : null,
  };
}

function resolvePerformanceProfile({
  mode = 'auto',
  totalMemBytes = os.totalmem(),
  cpuCount = (os.cpus() || []).length,
  freeMemBytes = os.freemem(),
  liveLoad = liveLoadState,
} = {}) {
  const normalizedMode = normalizeMode(mode);
  const autoDetected = detectAutoProfile(totalMemBytes, cpuCount);
  const dynamicProfile = (normalizedMode === 'auto' && liveLoad?.dynamicProfile && PROFILE_PRESETS[liveLoad.dynamicProfile])
    ? liveLoad.dynamicProfile
    : null;
  const effectiveProfile = normalizedMode === 'auto' ? (dynamicProfile || autoDetected) : normalizedMode;
  const preset = PROFILE_PRESETS[effectiveProfile] || PROFILE_PRESETS.balanced;
  const hardware = getHardwareInfo(totalMemBytes, cpuCount, freeMemBytes);
  const recommendedMaxActiveChromes = getRecommendedMaxActiveChromes(totalMemBytes);
  const profile = {
    mode: normalizedMode,
    effectiveProfile,
    autoDetected,
    hardware,
    recommendedMaxActiveChromes,
    liveMetrics: liveLoad ? {
      cpuPercent: liveLoad.cpuPercent,
      freeRamMb: liveLoad.freeRamMb,
      freeRamGb: liveLoad.freeRamGb,
      runningChromes: liveLoad.runningChromes,
      pressure: normalizedMode === 'auto' ? liveLoad.pressure : 'normal',
      throttledReason: normalizedMode === 'auto' ? liveLoad.throttledReason : null,
      dynamicProfile: normalizedMode === 'auto' ? dynamicProfile : null,
      sampledAt: liveLoad.sampledAt,
    } : null,
    ...preset,
    syncIntervals: { ...preset.syncIntervals },
    chrome: { ...preset.chrome },
    sqlite: { ...preset.sqlite },
    ui: { ...(preset.ui || { reduceEffects: false }) },
  };
  profile.memoryGuard = checkMemoryGuard(profile, freeMemBytes);
  return profile;
}

function readStoredMode(db) {
  if (process.env.FB_CRM_PERF_MODE) {
    return normalizeMode(process.env.FB_CRM_PERF_MODE);
  }
  if (cachedMode) return cachedMode;
  if (!db || typeof db.prepare !== 'function') return 'auto';
  try {
    const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(SETTINGS_KEY);
    cachedMode = normalizeMode(row?.value);
    return cachedMode;
  } catch (_) {
    return 'auto';
  }
}

function setPerformanceMode(mode, db) {
  const normalized = normalizeMode(mode);
  cachedMode = normalized;
  if (db && typeof db.prepare === 'function') {
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS system_settings (
          key TEXT PRIMARY KEY,
          value TEXT,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      db.prepare(`
        INSERT INTO system_settings (key, value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `).run(SETTINGS_KEY, normalized);
    } catch (_) {}
  }
  return resolvePerformanceProfile({ mode: normalized });
}

function getActivePerformanceProfile(db = null) {
  const mode = readStoredMode(db);
  return resolvePerformanceProfile({ mode });
}

function resetPerformanceModeCache() {
  cachedMode = null;
}

module.exports = {
  SETTINGS_KEY,
  VALID_MODES,
  PROFILE_PRESETS,
  normalizeMode,
  getHardwareInfo,
  getRecommendedMaxActiveChromes,
  detectAutoProfile,
  checkMemoryGuard,
  resolvePerformanceProfile,
  getActivePerformanceProfile,
  setPerformanceMode,
  resetPerformanceModeCache,
  setLiveLoadState,
  getLiveLoadState,
  resetLiveLoadState,
};
