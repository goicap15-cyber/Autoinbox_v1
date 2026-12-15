const os = require('os');
const { getRecommendedMaxActiveChromes } = require('./performanceProfile');
const { scheduleBackgroundHideAfterConnect } = require('./startupChromePool');

const SETTINGS_KEY = 'account_rotation_config';
const GB = 1024 * 1024 * 1024;
const DEFAULT_SLICE_DURATION_MS = 600 * 1000; // 10 phút mỗi lượt xoay vòng (giảm spike CPU/nhiệt)
const DEFAULT_MIN_SLICE_MS = 180 * 1000; // tối thiểu 3 phút để cào đủ tin trước khi nhường slot
const DEFAULT_TICK_MS = 30 * 1000; // kiểm tra vòng xoay mỗi 30s
const DEFAULT_TEMP_PIN_MS = 10 * 60 * 1000; // bật nóng 10 phút khi nhân viên thao tác
const AUTO_ENABLE_ACCOUNT_THRESHOLD = 8;

function shouldAutoEnableRotation(validAccountCount, totalMemBytes = os.totalmem()) {
  const count = Math.max(0, Number(validAccountCount) || 0);
  const mem = Number(totalMemBytes) || 0;
  return mem > 0 && mem <= 17 * GB && count >= AUTO_ENABLE_ACCOUNT_THRESHOLD;
}

function clampMaxActiveChromes(value, fallback = getRecommendedMaxActiveChromes()) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(num) || num < 2) return Math.max(2, Number(fallback) || 6);
  return Math.min(30, Math.max(2, num));
}

function clampSliceDurationMs(value) {
  const num = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(num) || num < 60000) return DEFAULT_SLICE_DURATION_MS;
  return Math.min(30 * 60 * 1000, Math.max(60000, num));
}

function normalizeConfig(raw = {}, fallbackMax = getRecommendedMaxActiveChromes()) {
  const pinnedList = Array.isArray(raw.pinnedAccountIds)
    ? [...new Set(raw.pinnedAccountIds.map((id) => String(id || '').trim()).filter(Boolean))]
    : [];
  return {
    enabled: Boolean(raw.enabled),
    maxActiveChromes: clampMaxActiveChromes(raw.maxActiveChromes, fallbackMax),
    sliceDurationMs: clampSliceDurationMs(raw.sliceDurationMs),
    pinnedAccountIds: pinnedList,
  };
}

/**
 * Pure planner cho cơ chế xoay vòng Chrome (dễ kiểm thử unit test).
 * Chia tài khoản thành nhóm ghim cố định/tạm thời và nhóm xoay vòng theo slot.
 */
function computeRotationPlan({
  allAccountIds = [],
  pinnedAccountIds = [],
  tempPinnedUntil = new Map(),
  runningAccountIds = [],
  startedAtByAccount = new Map(),
  busyAccountIds = new Set(),
  visibleAccountIds = new Set(),
  maxActiveChromes = 6,
  sliceDurationMs = DEFAULT_SLICE_DURATION_MS,
  minSliceMs = DEFAULT_MIN_SLICE_MS,
  rotationCursor = 0,
  now = Date.now(),
} = {}) {
  const all = [...new Set(allAccountIds.map(String).filter(Boolean))];
  const allSet = new Set(all);
  const runningSet = new Set(runningAccountIds.map(String).filter((id) => allSet.has(id)));
  const busySet = new Set([...busyAccountIds].map(String));
  const visibleSet = new Set([...visibleAccountIds].map(String));

  const pinnedSet = new Set(pinnedAccountIds.map(String).filter((id) => allSet.has(id)));
  const activeTempPins = new Set();
  for (const [accId, until] of tempPinnedUntil.entries()) {
    const id = String(accId);
    if (allSet.has(id) && Number(until) > now) {
      activeTempPins.add(id);
    }
  }

  // Nhóm được bảo vệ: ghim cố định + ghim tạm thời khi nhân viên gửi tin
  const protectedIds = [...new Set([...pinnedSet, ...activeTempPins])];
  const protectedSet = new Set(protectedIds);

  // Nhóm xoay vòng
  const rotatingPool = all.filter((id) => !protectedSet.has(id));
  const maxSlots = Math.max(2, Number(maxActiveChromes) || 6);
  const rotatingSlots = Math.max(0, maxSlots - protectedIds.length);

  // Giữ các acc xoay vòng đang chạy mà chưa hết lượt hoặc đang bận/hiển thị,
  // sắp xếp acc chạy lâu nhất lên đầu để luôn nhường slot công bằng.
  const runningRotating = rotatingPool
    .filter((id) => runningSet.has(id))
    .sort((a, b) => Number(startedAtByAccount.get(a) || 0) - Number(startedAtByAccount.get(b) || 0));

  const hardKeepRotating = [];
  const softKeepRotating = [];
  const eligibleToRotateOut = [];

  for (const id of runningRotating) {
    const startedAt = Number(startedAtByAccount.get(id) || 0);
    const elapsed = startedAt > 0 ? (now - startedAt) : sliceDurationMs;
    const isProtectedByState = busySet.has(id) || visibleSet.has(id);
    if (isProtectedByState || elapsed < minSliceMs) {
      hardKeepRotating.push(id);
    } else if (elapsed < sliceDurationMs) {
      softKeepRotating.push(id);
    } else {
      eligibleToRotateOut.push(id);
    }
  }

  // Nếu có acc bật nóng (tempPinned) làm giảm rotatingSlots xuống dưới tổng acc đang giữ mềm,
  // cho phép các acc đã vượt minSliceMs (từ cũ nhất) nhường slot để giữ đúng trần maxActiveChromes.
  if (activeTempPins.size > 0) {
    const excessCount = (hardKeepRotating.length + softKeepRotating.length) - rotatingSlots;
    for (let i = 0; i < excessCount && softKeepRotating.length > 0; i++) {
      eligibleToRotateOut.push(softKeepRotating.shift());
    }
  }

  const eligibleSet = new Set(eligibleToRotateOut);
  const chosenRotating = [...hardKeepRotating, ...softKeepRotating];
  const chosenSet = new Set(chosenRotating);
  const cursor = rotatingPool.length > 0
    ? (((Number(rotationCursor) || 0) % rotatingPool.length) + rotatingPool.length) % rotatingPool.length
    : 0;
  let lastPickedRotatingIdx = -1;
  const pickedNewRotatingIds = [];

  if (rotatingPool.length > 0 && chosenRotating.length < rotatingSlots) {
    for (let step = 0; step < rotatingPool.length && chosenRotating.length < rotatingSlots; step++) {
      const idx = (cursor + step) % rotatingPool.length;
      const candidate = rotatingPool[idx];
      if (!chosenSet.has(candidate) && !eligibleSet.has(candidate)) {
        chosenRotating.push(candidate);
        chosenSet.add(candidate);
        pickedNewRotatingIds.push(candidate);
        lastPickedRotatingIdx = idx;
      }
    }
    // Nếu vẫn thiếu slot (không còn acc rảnh nào ở ngoài) thì giữ lại từ các acc mới chạy nhất trong eligible
    for (let i = eligibleToRotateOut.length - 1; i >= 0 && chosenRotating.length < rotatingSlots; i--) {
      const id = eligibleToRotateOut[i];
      if (!chosenSet.has(id)) {
        chosenRotating.push(id);
        chosenSet.add(id);
      }
    }
  }

  const nextCursor = lastPickedRotatingIdx >= 0
    ? (lastPickedRotatingIdx + 1) % rotatingPool.length
    : cursor;

  const targetActiveIds = [...protectedIds, ...chosenRotating];
  const targetSet = new Set(targetActiveIds);

  const toStartIds = targetActiveIds.filter((id) => !runningSet.has(id));
  const toStopIds = [...runningSet]
    .filter((id) => {
      if (targetSet.has(id)) return false;
      if (busySet.has(id) || visibleSet.has(id)) return false;
      return true;
    })
    .sort((a, b) => Number(startedAtByAccount.get(a) || 0) - Number(startedAtByAccount.get(b) || 0));
  const waitingIds = all.filter((id) => !targetSet.has(id));

  return {
    targetActiveIds,
    toStartIds,
    toStopIds,
    waitingIds,
    protectedIds,
    rotatingPool,
    pickedNewRotatingIds,
    nextCursor,
  };
}

class AccountRotationPool {
  constructor() {
    this.timer = null;
    this.deps = null;
    this.cachedConfig = null;
    this.hasExplicitConfig = false;
    this.autoEnabled = false;
    this.rotationCursor = 0;
    this.startedAtByAccount = new Map();
    this.tempPinnedUntil = new Map();
    this.reconciling = false;
    this.lastPlan = null;
  }

  readConfig(db = this.deps?.db) {
    if (this.cachedConfig) return { ...this.cachedConfig, pinnedAccountIds: [...this.cachedConfig.pinnedAccountIds] };
    const fallbackMax = getRecommendedMaxActiveChromes();
    if (!db || typeof db.prepare !== 'function') {
      this.hasExplicitConfig = false;
      return normalizeConfig({}, fallbackMax);
    }
    try {
      const row = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(SETTINGS_KEY);
      if (row?.value) {
        const parsed = JSON.parse(row.value);
        this.hasExplicitConfig = true;
        this.autoEnabled = false;
        this.cachedConfig = normalizeConfig(parsed, fallbackMax);
        return { ...this.cachedConfig, pinnedAccountIds: [...this.cachedConfig.pinnedAccountIds] };
      }
    } catch (_) {}
    this.hasExplicitConfig = false;
    this.cachedConfig = normalizeConfig({}, fallbackMax);
    return { ...this.cachedConfig, pinnedAccountIds: [...this.cachedConfig.pinnedAccountIds] };
  }

  resolveEffectiveConfig(db = this.deps?.db, validAccountCount = null, totalMemBytes = os.totalmem()) {
    const cfg = this.readConfig(db);
    if (this.hasExplicitConfig) {
      this.autoEnabled = false;
      return cfg;
    }
    let count = validAccountCount;
    if (count == null && db && typeof db.prepare === 'function') {
      try {
        const row = db.prepare("SELECT COUNT(*) AS cnt FROM accounts WHERE profile_dir IS NOT NULL AND profile_dir != ''").get();
        count = Number(row?.cnt || 0);
      } catch (_) {
        count = 0;
      }
    }
    if (shouldAutoEnableRotation(count, totalMemBytes)) {
      this.autoEnabled = true;
      return { ...cfg, enabled: true };
    }
    this.autoEnabled = false;
    return cfg;
  }

  saveConfig(patch = {}, db = this.deps?.db) {
    const current = this.readConfig(db);
    const next = normalizeConfig({ ...current, ...patch }, getRecommendedMaxActiveChromes());
    this.cachedConfig = next;
    this.hasExplicitConfig = true;
    this.autoEnabled = false;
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
        `).run(SETTINGS_KEY, JSON.stringify(next));
      } catch (_) {}
    }
    if (this.deps?.io) {
      this.deps.io.emit('ROTATION_POOL_UPDATED', this.getStatusSnapshot(db));
    }
    if (next.enabled) {
      this.reconcile().catch(() => {});
    }
    return next;
  }

  isEnabled(db = this.deps?.db) {
    return Boolean(this.resolveEffectiveConfig(db).enabled);
  }

  /**
   * Lọc danh sách tài khoản cần mở ngay lúc khởi động khi chế độ xoay vòng đang bật.
   */
  filterInitialAccounts(validAccounts = [], db = this.deps?.db) {
    const cfg = this.resolveEffectiveConfig(db, validAccounts.length);
    if (!cfg.enabled || validAccounts.length <= cfg.maxActiveChromes) {
      return validAccounts;
    }
    const pinnedSet = new Set(cfg.pinnedAccountIds.map(String));
    const pinned = validAccounts.filter((a) => pinnedSet.has(String(a.id)));
    const rest = validAccounts.filter((a) => !pinnedSet.has(String(a.id)));
    const remainingSlots = Math.max(0, cfg.maxActiveChromes - pinned.length);
    const initial = [...pinned, ...rest.slice(0, remainingSlots)];
    const now = Date.now();
    for (const acc of initial) {
      this.startedAtByAccount.set(String(acc.id), now);
    }
    this.rotationCursor = remainingSlots;
    console.log(
      `[RotationPool] 🔄 Khởi động theo vòng xoay: mở ${initial.length}/${validAccounts.length} tài khoản ` +
      `(ghim=${pinned.length}, max=${cfg.maxActiveChromes}).`
    );
    return initial;
  }

  /**
   * Bật nóng tạm thời 1 tài khoản đang chờ lượt xoay vòng (khi nhân viên gửi tin hoặc bấm Bật ngay).
   */
  pinTemporarily(accountId, ttlMs = DEFAULT_TEMP_PIN_MS) {
    const id = String(accountId || '').trim();
    if (!id) return false;
    const cfg = this.resolveEffectiveConfig();
    if (!cfg.enabled) return false;
    const now = Date.now();
    const duration = Math.max(60000, Number(ttlMs) || DEFAULT_TEMP_PIN_MS);
    const existingUntil = Number(this.tempPinnedUntil.get(id) || 0);
    const alreadyActive = existingUntil > now + 60000;
    this.tempPinnedUntil.set(id, now + duration);
    if (!alreadyActive) {
      console.log(`[RotationPool] ⚡ Bật nóng tạm thời account=${id} (${Math.round(duration / 60000)} phút).`);
      this.reconcile().catch(() => {});
    }
    return true;
  }

  getStatusSnapshot(db = this.deps?.db) {
    const cfg = this.resolveEffectiveConfig(db);
    const now = Date.now();
    const activeTempPins = [];
    for (const [id, until] of this.tempPinnedUntil.entries()) {
      if (until > now) activeTempPins.push(id);
    }
    return {
      config: cfg,
      autoEnabled: Boolean(this.autoEnabled),
      recommendedMaxActiveChromes: getRecommendedMaxActiveChromes(),
      activeTempPins,
      waitingAccountIds: this.lastPlan?.waitingIds || [],
      targetActiveAccountIds: this.lastPlan?.targetActiveIds || [],
    };
  }

  start(deps = {}) {
    if (this.timer) return;
    this.deps = deps;
    const tickMs = Math.max(10000, Number(deps.tickMs) || DEFAULT_TICK_MS);
    this.timer = setInterval(() => {
      this.reconcile().catch(() => {});
    }, tickMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async reconcile(now = Date.now()) {
    if (!this.deps || this.reconciling) return null;
    const {
      db,
      processManager,
      extensionConnections,
      backgroundAfterConnectRequests,
      KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE,
      io,
      autoReloginInFlight,
      InboxSyncScheduler,
      chromeMemoryRelief,
    } = this.deps;
    if (!db || !processManager) return null;

    this.reconciling = true;
    try {
      // Dọn các temp pin hết hạn
      for (const [id, until] of [...this.tempPinnedUntil.entries()]) {
        if (until <= now) this.tempPinnedUntil.delete(id);
      }

      const rows = db.prepare("SELECT id, profile_dir FROM accounts WHERE profile_dir IS NOT NULL AND profile_dir != ''").all();
      const validIds = [];
      for (const acc of rows) {
        const id = String(acc.id);
        const resolved = processManager.resolveAccountProfileDir(acc.profile_dir, id);
        if (processManager.hasValidFacebookProfile(resolved)) {
          validIds.push(id);
        }
      }
      const cfg = this.resolveEffectiveConfig(db, validIds.length);
      if (!cfg.enabled) return null;
      if (validIds.length <= cfg.maxActiveChromes) {
        this.lastPlan = { targetActiveIds: validIds, toStartIds: [], toStopIds: [], waitingIds: [] };
        return this.lastPlan;
      }

      const runningIds = validIds.filter((id) => processManager.getStatus(id) === 'RUNNING');
      for (const id of runningIds) {
        if (!this.startedAtByAccount.has(id)) this.startedAtByAccount.set(id, now);
      }

      const busyIds = new Set([...(autoReloginInFlight || [])].map(String));
      try {
        const qRows = db.prepare(
          "SELECT DISTINCT account_id FROM message_queue WHERE status IN ('pending', 'processing')"
        ).all();
        for (const r of qRows) {
          if (r?.account_id) busyIds.add(String(r.account_id));
        }
      } catch (_) {}

      const visibleIds = new Set();
      for (const id of runningIds) {
        const mode =
          (typeof processManager?.getAccountDisplayMode === 'function'
            ? processManager.getAccountDisplayMode(id)
            : processManager?.processes?.get?.(id)?.displayMode) || 'BACKGROUND';
        if (mode === 'FOREGROUND' || mode === 'VISIBLE') visibleIds.add(id);
      }

      const plan = computeRotationPlan({
        allAccountIds: validIds,
        pinnedAccountIds: cfg.pinnedAccountIds,
        tempPinnedUntil: this.tempPinnedUntil,
        runningAccountIds: runningIds,
        startedAtByAccount: this.startedAtByAccount,
        busyAccountIds: busyIds,
        visibleAccountIds: visibleIds,
        maxActiveChromes: cfg.maxActiveChromes,
        sliceDurationMs: cfg.sliceDurationMs,
        minSliceMs: DEFAULT_MIN_SLICE_MS,
        rotationCursor: this.rotationCursor,
        now,
      });
      this.lastPlan = plan;

      // 1. Đóng tối đa 1 Chrome mỗi chu kỳ (bất đồng bộ) để giải phóng RAM êm ái, không làm giật server
      const stopsThisTick = (plan.toStartIds.length > 0 || runningIds.length > cfg.maxActiveChromes)
        ? plan.toStopIds.slice(0, 1)
        : [];
      for (const accId of stopsThisTick) {
        try {
          console.log(`[RotationPool] 💤 Tạm nghỉ account=${accId} để nhường RAM cho lượt xoay vòng tiếp theo.`);
          if (typeof processManager.stopAccountProcessAsync === 'function') {
            await processManager.stopAccountProcessAsync(accId);
          } else if (typeof processManager.stopAccountProcess === 'function') {
            await processManager.stopAccountProcess(accId);
          } else if (typeof processManager.closeAccountProcess === 'function') {
            await processManager.closeAccountProcess(accId);
          }
          this.startedAtByAccount.delete(accId);
          try { InboxSyncScheduler?.unregisterAccount?.(accId); } catch (_) {}
          try { chromeMemoryRelief?.noteDisconnected?.(accId); } catch (_) {}
          await new Promise((r) => setTimeout(r, 3000));
        } catch (stopErr) {
          console.warn(`[RotationPool] Lỗi tạm nghỉ account=${accId}:`, stopErr?.message || stopErr);
        }
      }

      // 2. Mở tối đa 1 Chrome mỗi chu kỳ (ưu tiên acc bật nóng do nhân viên gửi tin) để tránh đột biến CPU
      const orderedStarts = [...plan.toStartIds].sort((a, b) => {
        const aHot = this.tempPinnedUntil.has(a) ? 0 : 1;
        const bHot = this.tempPinnedUntil.has(b) ? 0 : 1;
        return aHot - bHot;
      });
      for (const accId of orderedStarts.slice(0, 1)) {
        if (processManager.getStatus(accId) === 'RUNNING') continue;
        try {
          const requestedAt = Date.now();
          backgroundAfterConnectRequests?.set?.(accId, requestedAt);
          const started = await processManager.startAccountProcess(accId, null, {
            forceExtensionReload: !processManager.wasLaunchedByThisRun(accId),
            startHidden: true,
            skipNavigationWait: true,
          });
          if (started) {
            this.startedAtByAccount.set(accId, Date.now());
            // Chỉ tiến con trỏ xoay vòng đúng 1 nấc sau acc vừa thực sự được mở (tránh nhảy cóc)
            const startedIdx = Array.isArray(plan.rotatingPool) ? plan.rotatingPool.indexOf(accId) : -1;
            if (startedIdx >= 0 && plan.rotatingPool.length > 0) {
              this.rotationCursor = (startedIdx + 1) % plan.rotatingPool.length;
            }
            if (!KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE) {
              scheduleBackgroundHideAfterConnect({
                accountId: accId,
                requestedAt,
                delays: [3000, 8000, 20000],
                backgroundAfterConnectRequests,
                extensionConnections,
                processManager,
                io,
              });
            }
          } else {
            backgroundAfterConnectRequests?.delete?.(accId);
          }
          await new Promise((r) => setTimeout(r, 2000));
        } catch (startErr) {
          backgroundAfterConnectRequests?.delete?.(accId);
          console.warn(`[RotationPool] Lỗi mở account=${accId}:`, startErr?.message || startErr);
        }
      }

      if (io && (plan.toStopIds.length > 0 || plan.toStartIds.length > 0)) {
        io.emit('ROTATION_POOL_UPDATED', this.getStatusSnapshot(db));
      }
      return plan;
    } finally {
      this.reconciling = false;
    }
  }

  resetCache() {
    this.cachedConfig = null;
    this.hasExplicitConfig = false;
    this.autoEnabled = false;
  }
}

const instance = new AccountRotationPool();

module.exports = {
  SETTINGS_KEY,
  DEFAULT_SLICE_DURATION_MS,
  DEFAULT_MIN_SLICE_MS,
  AUTO_ENABLE_ACCOUNT_THRESHOLD,
  AccountRotationPool,
  computeRotationPlan,
  normalizeConfig,
  shouldAutoEnableRotation,
  readConfig: (db) => instance.readConfig(db),
  saveConfig: (patch, db) => instance.saveConfig(patch, db),
  isEnabled: (db) => instance.isEnabled(db),
  filterInitialAccounts: (accounts, db) => instance.filterInitialAccounts(accounts, db),
  pinTemporarily: (accountId, ttlMs) => instance.pinTemporarily(accountId, ttlMs),
  getStatusSnapshot: (db) => instance.getStatusSnapshot(db),
  start: (deps) => instance.start(deps),
  stop: () => instance.stop(),
  reconcile: (now) => instance.reconcile(now),
  resetCache: () => instance.resetCache(),
};
