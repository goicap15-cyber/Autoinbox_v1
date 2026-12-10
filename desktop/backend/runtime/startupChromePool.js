const os = require('os');

/**
 * Computes safe startup Chrome concurrency:
 * - Honors FB_CRM_STARTUP_CHROME_CONCURRENCY (clamped 1..4)
 * - Defaults to 3 on machines with >= 16 GB RAM, else 2
 */
function resolveStartupChromeConcurrency(envValue = process.env.FB_CRM_STARTUP_CHROME_CONCURRENCY, totalMemBytes = os.totalmem()) {
  const parsed = Number.parseInt(String(envValue || '').trim(), 10);
  if (Number.isFinite(parsed) && parsed >= 1) {
    return Math.min(4, Math.max(1, parsed));
  }
  const sixteenGb = 15.5 * 1024 * 1024 * 1024;
  return totalMemBytes >= sixteenGb ? 3 : 2;
}

/**
 * Non-blocking (fire-and-forget) background hide scheduler for a single account.
 * Never blocks other accounts from starting even if this account is slow/checkpointed.
 */
function scheduleBackgroundHideAfterConnect({
  accountId,
  requestedAt,
  delays = [3000, 8000, 20000],
  backgroundAfterConnectRequests,
  extensionConnections,
  processManager,
  io,
}) {
  const accId = String(accountId);
  (async () => {
    try {
      for (const delayMs of delays) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, delayMs);
          if (typeof t.unref === 'function') t.unref();
        });
        if (backgroundAfterConnectRequests.get(accId) !== requestedAt) return;
        if (!extensionConnections.has(accId)) continue;
        const hideResult = await processManager.hideAccountProcess(accId);
        if (hideResult?.success) {
          backgroundAfterConnectRequests.delete(accId);
          io?.emit?.('ACCOUNT_DISPLAY_CHANGED', {
            account_id: accId,
            chrome_display_mode: 'BACKGROUND',
            is_chrome_running: true,
          });
          return;
        }
      }
    } catch (_) {
      // Best-effort background hide; never crash startup.
    }
  })();
}

/**
 * Launches a list of items using bounded concurrency with a stagger delay
 * between launch starts so CPU/RAM/network never spike abruptly.
 */
async function launchAccountsWithBoundedConcurrency(items, workerFn, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];

  const concurrency = Math.max(1, Math.min(list.length, Number(options.concurrency) || resolveStartupChromeConcurrency()));
  const staggerMs = Math.max(0, Number(options.staggerMs ?? 1500));

  let nextIndex = 0;
  let lastLaunchStartedAt = 0;
  let staggerChain = Promise.resolve();
  const results = new Array(list.length);

  function waitStaggerSlot() {
    if (staggerMs <= 0) return Promise.resolve();
    const prev = staggerChain;
    const next = prev.then(async () => {
      const elapsed = Date.now() - lastLaunchStartedAt;
      if (lastLaunchStartedAt > 0 && elapsed < staggerMs) {
        await new Promise((resolve) => setTimeout(resolve, staggerMs - elapsed));
      }
      lastLaunchStartedAt = Date.now();
    });
    staggerChain = next.catch(() => {});
    return next;
  }

  async function runWorker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= list.length) break;
      await waitStaggerSlot();
      try {
        results[idx] = await workerFn(list[idx], idx);
      } catch (err) {
        results[idx] = { ok: false, error: err };
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()));
  return results;
}

module.exports = {
  resolveStartupChromeConcurrency,
  scheduleBackgroundHideAfterConnect,
  launchAccountsWithBoundedConcurrency,
};
