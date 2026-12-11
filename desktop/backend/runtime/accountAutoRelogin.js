const path = require('path');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');
const { appendRotating } = require('../utils/rotatingDebugLog');

const DEFAULT_RELOGIN_COOLDOWN_MS = 30 * 60 * 1000;
const AUTO_RELOGIN_LOG_PATH = path.join(APP_DATA_ROOT, 'auto-relogin.log');

const reloginAttemptedAt = new Map();
const reloginInFlight = new Set();

function logRelogin(entry) {
  try {
    const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n';
    appendRotating(AUTO_RELOGIN_LOG_PATH, line);
  } catch (_) {}
}

function clearAutoReloginCooldown(accountId) {
  if (!accountId) return;
  reloginAttemptedAt.delete(String(accountId));
}

function resetAutoReloginStateForTests() {
  reloginAttemptedAt.clear();
  reloginInFlight.clear();
}

/**
 * Safely attempts a single automated re-login on an account's own Chrome page
 * when Facebook redirected to login / Quick Login (e.g. index.php?next=...&deoia=1).
 *
 * Safety guards:
 * 1. Hard 30-minute cooldown + in-flight lock per account (never loops).
 *    Manual clicks pass bypassCooldown=true to retry immediately.
 * 2. Stops immediately on CAPTCHA / Checkpoint and unhides Chrome for manual action.
 * 3. Only runs if account has saved auto-login credentials in DB.
 * 4. Temporarily unhides hidden Chrome + enables focus emulation so React receives real clicks/keys;
 *    re-hides only if login succeeded and Chrome was originally started hidden.
 * 5. On success, navigates to https://www.facebook.com/messages/ so extension registers cleanly.
 */
async function tryAutoReloginIfLoggedOut({
  accountId,
  page,
  db = null,
  processManager = null,
  io = null,
  cooldownMs = DEFAULT_RELOGIN_COOLDOWN_MS,
  settleDelayMs = 2500,
  wasStartedHidden = false,
  bypassCooldown = false,
  deps = null,
}) {
  const accId = String(accountId || '').trim();
  if (!accId || !page || (typeof page.isClosed === 'function' && page.isClosed())) {
    return { status: 'skipped', reason: 'invalid_page' };
  }

  const runner = deps || require('../services/appSetup/chromeRunner');
  const emitStatus = (status, reason = '') => {
    try {
      io?.emit?.('ACCOUNT_RELOGIN_STATUS', {
        account_id: accId,
        status,
        reason,
        at: Date.now(),
      });
    } catch (_) {}
  };

  if (settleDelayMs > 0) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, settleDelayMs);
      if (typeof t.unref === 'function') t.unref();
    });
  }
  if (typeof page.isClosed === 'function' && page.isClosed()) {
    return { status: 'skipped', reason: 'page_closed' };
  }

  const currentUrl = String(typeof page.url === 'function' ? page.url() : '');
  const cookieState = await runner.hasLiveFacebookCookies(page).catch(() => ({ ok: false }));
  const onLoginUrl = runner.isFacebookLoginUrl(currentUrl);
  const onCheckpointUrl = runner.isFacebookCheckpointOr2faUrl(currentUrl);

  // If live cookies exist and not on login/checkpoint, account is already logged in.
  if (cookieState.ok && !onLoginUrl && !onCheckpointUrl) {
    logRelogin({ accountId: accId, status: 'already_logged_in', url: currentUrl.slice(0, 120) });
    return { status: 'already_logged_in' };
  }

  // Guard 2 (pre-check): if already on CAPTCHA / Checkpoint, never automate; unhide for user.
  if (await runner.detectCaptchaOrCheckpoint(page).catch(() => false)) {
    logRelogin({ accountId: accId, status: 'manual_required', reason: 'captcha_or_checkpoint', url: currentUrl.slice(0, 120) });
    console.warn(`[AUTO_RELOGIN] account=${accId} status=manual_required (CAPTCHA/Checkpoint detected)`);
    try { processManager?.unhideWindow?.(accId); } catch (_) {}
    emitStatus('manual_required', 'Tài khoản đang gặp CAPTCHA hoặc Checkpoint — vui lòng xác minh trực tiếp trong Chrome.');
    return { status: 'manual_required', reason: 'captcha_or_checkpoint' };
  }

  // Guard 3: only run if account has saved auto-login credentials.
  const creds = db ? runner.getSavedLoginCredentials(accId, db) : runner.getSavedLoginCredentials(accId);
  if (!creds || !creds.password) {
    logRelogin({ accountId: accId, status: 'no_creds', url: currentUrl.slice(0, 120) });
    return { status: 'no_creds' };
  }

  // Guard 1: in-flight lock + 30-minute cooldown per account.
  if (reloginInFlight.has(accId)) {
    return { status: 'in_flight' };
  }
  const lastAttempt = reloginAttemptedAt.get(accId) || 0;
  if (!bypassCooldown && lastAttempt > 0 && Date.now() - lastAttempt < cooldownMs) {
    logRelogin({ accountId: accId, status: 'cooldown', url: currentUrl.slice(0, 120) });
    console.log(`[AUTO_RELOGIN] account=${accId} status=cooldown`);
    return { status: 'cooldown' };
  }

  reloginInFlight.add(accId);
  reloginAttemptedAt.set(accId, Date.now());
  try {
    logRelogin({ accountId: accId, status: 'starting', url: currentUrl.slice(0, 120), wasStartedHidden, bypassCooldown });
    console.log(`[AUTO_RELOGIN] account=${accId} phát hiện phiên Facebook bị đăng xuất (${currentUrl.slice(0, 80)}) — bắt đầu tự đăng nhập an toàn...`);
    emitStatus('running', 'Đang tự động đăng nhập lại Facebook...');

    // Temporarily bring window/focus online and AWAIT unhideWindow so Chrome is on-screen before clicking/typing.
    if (wasStartedHidden) {
      try {
        await Promise.race([
          Promise.resolve(processManager?.unhideWindow?.(accId)),
          new Promise((r) => setTimeout(r, 4000)),
        ]);
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 300));
    }
    try { await page.bringToFront?.(); } catch (_) {}
    try {
      if (typeof page.createCDPSession === 'function') {
        const cdp = await page.createCDPSession();
        await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
      }
    } catch (_) {}

    const result = await runner.attemptAutoFacebookLogin(null, page, accId, creds);
    const status = result?.status || 'manual_required';
    const reason = result?.reason || '';
    const trace = result?.trace || null;

    if (status === 'logged_in') {
      logRelogin({ accountId: accId, status: 'logged_in', wasStartedHidden, trace });
      console.log(`[AUTO_RELOGIN] account=${accId} status=logged_in — chuyển về Messenger để extension kết nối.`);
      await page.goto('https://www.facebook.com/messages/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      if (wasStartedHidden) {
        try { await processManager?.hideAccountProcess?.(accId); } catch (_) {}
      }
      emitStatus('logged_in', 'Đã tự động đăng nhập lại Facebook thành công.');
      return { status: 'logged_in', trace };
    }

    // Guard 4: wrong_password / manual_required -> stop for cooldown & keep Chrome window visible to user.
    logRelogin({ accountId: accId, status, reason, trace, url: String(typeof page.url === 'function' ? page.url() : '').slice(0, 120) });
    console.warn(`[AUTO_RELOGIN] account=${accId} status=${status} reason=${reason}`);
    try { await Promise.race([Promise.resolve(processManager?.unhideWindow?.(accId)), new Promise((r) => setTimeout(r, 3000))]); } catch (_) {}
    emitStatus(status, reason || 'Cần hoàn tất đăng nhập thủ công trên cửa sổ Chrome.');
    return { status, reason, trace };
  } catch (err) {
    logRelogin({ accountId: accId, status: 'error', reason: err?.message || String(err) });
    console.warn(`[AUTO_RELOGIN] account=${accId} error:`, err?.message || err);
    try { processManager?.unhideWindow?.(accId); } catch (_) {}
    emitStatus('error', err?.message || 'Lỗi tự động đăng nhập lại.');
    return { status: 'error', reason: err?.message || String(err) };
  } finally {
    reloginInFlight.delete(accId);
  }
}

module.exports = {
  DEFAULT_RELOGIN_COOLDOWN_MS,
  reloginInFlight,
  isAutoReloginInFlight: (accountId) => reloginInFlight.has(String(accountId || '')),
  tryAutoReloginIfLoggedOut,
  clearAutoReloginCooldown,
  resetAutoReloginStateForTests,
};
