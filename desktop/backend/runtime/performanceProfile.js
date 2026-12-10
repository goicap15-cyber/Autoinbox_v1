const os = require('os');

const SETTINGS_KEY = 'performance_mode';
const VALID_MODES = new Set(['auto', 'low', 'balanced', 'high']);
const GB = 1024 * 1024 * 1024;

let cachedMode = null;

function normalizeMode(value) {
  const raw = String(value || '').trim().toLowerCase();
  return VALID_MODES.has(raw) ? raw : 'auto';
}

function getHardwareInfo(totalMemBytes = os.totalmem(), cpuCount = (os.cpus() || []).length) {
  const bytes = Number(totalMemBytes) || 0;
  const totalRamGb = Math.max(1, Math.round((bytes / GB) * 10) / 10);
  const cpuCores = Math.max(1, Number(cpuCount) || 1);
  return { totalRamGb, cpuCores, totalMemBytes: bytes };
}

function detectAutoProfile(totalMemBytes = os.totalmem(), cpuCount = (os.cpus() || []).length) {
  const bytes = Number(totalMemBytes) || 0;
  const cores = Math.max(1, Number(cpuCount) || 1);
  if (bytes <= 8.5 * GB || cores <= 4) return 'low';
  if (bytes >= 15.5 * GB && cores >= 8) return 'high';
  return 'balanced';
}

const PROFILE_PRESETS = {
  low: {
    startupChromeConcurrency: 1,
    startupChromeStaggerMs: 2500,
    syncIntervals: {
      activeMs: 2000,
      warmIdleMs: 6000,
      deepIdleMs: 15000,
      warmIdleAfterMs: 60000,
      deepIdleAfterMs: 300000,
    },
    chrome: {
      diskCacheBytes: 33554432, // 32 MB
      mediaCacheBytes: 16777216, // 16 MB
      rendererProcessLimit: 2,
      v8MaxOldSpaceMb: 384,
    },
    sqlite: {
      cacheSizeKb: -16000, // 16 MB
      busyTimeoutMs: 5000,
    },
    backgroundMediaPrefetch: false,
  },
  balanced: {
    startupChromeConcurrency: 2,
    startupChromeStaggerMs: 1500,
    syncIntervals: {
      activeMs: 2000,
      warmIdleMs: 5000,
      deepIdleMs: 10000,
      warmIdleAfterMs: 60000,
      deepIdleAfterMs: 300000,
    },
    chrome: {
      diskCacheBytes: 67108864, // 64 MB
      mediaCacheBytes: 33554432, // 32 MB
      rendererProcessLimit: 4,
      v8MaxOldSpaceMb: 512,
    },
    sqlite: {
      cacheSizeKb: -32000, // 32 MB
      busyTimeoutMs: 5000,
    },
    backgroundMediaPrefetch: true,
  },
  high: {
    startupChromeConcurrency: 3,
    startupChromeStaggerMs: 1200,
    syncIntervals: {
      activeMs: 2000,
      warmIdleMs: 4000,
      deepIdleMs: 8000,
      warmIdleAfterMs: 90000,
      deepIdleAfterMs: 300000,
    },
    chrome: {
      diskCacheBytes: 104857600, // 100 MB
      mediaCacheBytes: 0,
      rendererProcessLimit: 0,
      v8MaxOldSpaceMb: 0,
    },
    sqlite: {
      cacheSizeKb: -64000, // 64 MB
      busyTimeoutMs: 5000,
    },
    backgroundMediaPrefetch: true,
  },
};

function resolvePerformanceProfile({
  mode = 'auto',
  totalMemBytes = os.totalmem(),
  cpuCount = (os.cpus() || []).length,
} = {}) {
  const normalizedMode = normalizeMode(mode);
  const autoDetected = detectAutoProfile(totalMemBytes, cpuCount);
  const effectiveProfile = normalizedMode === 'auto' ? autoDetected : normalizedMode;
  const preset = PROFILE_PRESETS[effectiveProfile] || PROFILE_PRESETS.balanced;
  return {
    mode: normalizedMode,
    effectiveProfile,
    autoDetected,
    hardware: getHardwareInfo(totalMemBytes, cpuCount),
    ...preset,
    syncIntervals: { ...preset.syncIntervals },
    chrome: { ...preset.chrome },
    sqlite: { ...preset.sqlite },
  };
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
  detectAutoProfile,
  resolvePerformanceProfile,
  getActivePerformanceProfile,
  setPerformanceMode,
  resetPerformanceModeCache,
};
