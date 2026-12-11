const os = require('os');
const WebSocket = require('ws');

const MB = 1024 * 1024;
const DEFAULT_CHECK_INTERVAL_MS = 60 * 1000; // 1 phút kiểm tra 1 lần
const DEFAULT_GLOBAL_COOLDOWN_MS = 90 * 1000; // tối thiểu 90s giữa 2 lần xả RAM các Chrome
const DEFAULT_NORMAL_AGE_MS = 35 * 60 * 1000; // 35 phút khi RAM bình thường
const DEFAULT_LOW_RAM_AGE_MS = 15 * 60 * 1000; // 15 phút khi RAM trống thấp
const DEFAULT_LOW_RAM_THRESHOLD_MB = 1536; // 1.5 GB

/**
 * Chọn tối đa 1 tài khoản đủ điều kiện xả RAM tab Messenger (soft reload)
 * mà không ảnh hưởng gửi tin, chiến dịch, auto-relogin hay thao tác nhân viên.
 */
function selectAccountForMemoryRelief({
  accounts = [],
  now = Date.now(),
  freeRamMb = Math.round(os.freemem() / MB),
  lastGlobalReliefAt = 0,
  globalCooldownMs = DEFAULT_GLOBAL_COOLDOWN_MS,
  normalAgeMs = DEFAULT_NORMAL_AGE_MS,
  lowRamAgeMs = DEFAULT_LOW_RAM_AGE_MS,
  lowRamThresholdMb = DEFAULT_LOW_RAM_THRESHOLD_MB,
} = {}) {
  if (lastGlobalReliefAt > 0 && (now - lastGlobalReliefAt) < globalCooldownMs) {
    return null;
  }
  const isLowRam = Number(freeRamMb) < lowRamThresholdMb;
  const minAgeMs = isLowRam ? lowRamAgeMs : normalAgeMs;

  let best = null;
  let bestAge = -1;

  for (const acc of accounts) {
    if (!acc || !acc.accountId) continue;
    if (!acc.isConnected) continue;
    if (acc.isVisible) continue; // nhân viên đang mở xem trực tiếp
    if (acc.isBusy) continue; // đang gửi tin / chạy chiến dịch / đang auto-relogin
    const baselineAt = Number(acc.lastReliefAt || acc.connectedAt || 0);
    if (!baselineAt) continue;
    const ageMs = now - baselineAt;
    if (ageMs < minAgeMs) continue;
    if (ageMs > bestAge) {
      bestAge = ageMs;
      best = { accountId: String(acc.accountId), ageMs, isLowRam };
    }
  }
  return best;
}

class ChromeMemoryRelief {
  constructor() {
    this.timer = null;
    this.lastReliefAtByAccount = new Map();
    this.connectedAtByAccount = new Map();
    this.lastGlobalReliefAt = 0;
    this.deps = null;
  }

  noteConnected(accountId, now = Date.now()) {
    const id = String(accountId || '');
    if (!id) return;
    if (!this.connectedAtByAccount.has(id)) {
      this.connectedAtByAccount.set(id, now);
    }
  }

  noteDisconnected(accountId) {
    const id = String(accountId || '');
    if (!id) return;
    this.connectedAtByAccount.delete(id);
  }

  start(deps = {}) {
    if (this.timer) return;
    this.deps = deps;
    const checkMs = Math.max(15000, Number(deps.checkIntervalMs) || DEFAULT_CHECK_INTERVAL_MS);
    this.timer = setInterval(() => {
      this.tick().catch(() => {});
    }, checkMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    console.log('[MemoryRelief] 🧹 Bật tự xả RAM tab Chrome luân phiên (mỗi 35 phút hoặc 15 phút khi RAM trống < 1.5 GB).');
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(now = Date.now()) {
    if (!this.deps) return null;
    const {
      extensionConnections,
      processManager,
      db,
      autoReloginInFlight,
      getFreeRamMb = () => Math.round(os.freemem() / MB),
    } = this.deps;
    if (!extensionConnections || extensionConnections.size === 0) return null;

    // Thu thập các account đang có tin nhắn trong hàng đợi gửi
    const busyQueueAccounts = new Set();
    if (db) {
      try {
        const rows = db.prepare(
          "SELECT DISTINCT account_id FROM message_queue WHERE status IN ('pending', 'processing')"
        ).all();
        for (const r of rows) {
          if (r?.account_id) busyQueueAccounts.add(String(r.account_id));
        }
      } catch (_) {}
    }

    const candidates = [];
    for (const [accId, ws] of extensionConnections.entries()) {
      const id = String(accId);
      const isConnected = Boolean(ws && ws.readyState === WebSocket.OPEN);
      if (isConnected && !this.connectedAtByAccount.has(id)) {
        this.connectedAtByAccount.set(id, now);
      }
      const displayMode =
        (typeof processManager?.getAccountDisplayMode === 'function'
          ? processManager.getAccountDisplayMode(id)
          : processManager?.processes?.get?.(id)?.displayMode) || 'BACKGROUND';
      const isVisible = displayMode === 'FOREGROUND' || displayMode === 'VISIBLE';
      const isBusy = busyQueueAccounts.has(id) || Boolean(autoReloginInFlight?.has?.(id));
      candidates.push({
        accountId: id,
        isConnected,
        isVisible,
        isBusy,
        connectedAt: this.connectedAtByAccount.get(id) || now,
        lastReliefAt: this.lastReliefAtByAccount.get(id) || 0,
      });
    }

    const picked = selectAccountForMemoryRelief({
      accounts: candidates,
      now,
      freeRamMb: getFreeRamMb(),
      lastGlobalReliefAt: this.lastGlobalReliefAt,
    });
    if (!picked) return null;

    const ws = extensionConnections.get(picked.accountId);
    if (!ws || ws.readyState !== WebSocket.OPEN) return null;

    this.lastGlobalReliefAt = now;
    this.lastReliefAtByAccount.set(picked.accountId, now);

    try {
      ws.send(JSON.stringify({
        type: 'SOFT_RELIEF_RELOAD',
        data: {
          account_id: picked.accountId,
          close_extra_business_tabs: true,
          reason: picked.isLowRam ? 'low_ram_relief' : 'periodic_relief',
        },
      }));
      console.log(
        `[MemoryRelief] 🧹 Xả RAM nhẹ cho Chrome account=${picked.accountId} ` +
        `(tuổi=${Math.round(picked.ageMs / 60000)}m, lý do=${picked.isLowRam ? 'RAM thấp' : 'định kỳ'}).`
      );
      return picked;
    } catch (_) {
      return null;
    }
  }
}

const instance = new ChromeMemoryRelief();

module.exports = {
  ChromeMemoryRelief,
  selectAccountForMemoryRelief,
  start: (deps) => instance.start(deps),
  stop: () => instance.stop(),
  tick: (now) => instance.tick(now),
  noteConnected: (id, now) => instance.noteConnected(id, now),
  noteDisconnected: (id) => instance.noteDisconnected(id),
};
