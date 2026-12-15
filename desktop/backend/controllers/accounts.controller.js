const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { encryptToken } = require('../utils/tokenEncryption');
const { isValidBase32Secret, normalizeBase32Secret } = require('../utils/totp');
const SessionBundleImportService = require('../services/SessionBundleImportService');
const AccountCookieSessionService = require('../services/AccountCookieSessionService');
const {
  resolveStartupChromeConcurrency,
  scheduleBackgroundHideAfterConnect,
  launchAccountsWithBoundedConcurrency,
} = require('../runtime/startupChromePool');
const {
  getActivePerformanceProfile,
  checkMemoryGuard,
} = require('../runtime/performanceProfile');

function createAccountsController(ctx) {
  const {
    db,
    io,
    wss,
    APP_DATA_ROOT,
    enterpriseAccess,
    processManager,
    AccountService,
    InboxSyncScheduler,
    VietSeedingImportService,
    state,
    accountProfileHelpers,
  } = ctx;

  const {
    extensionConnections,
    pageExtensionConnections,
    disconnectGraceTimers,
    backgroundAfterConnectRequests,
    backgroundAfterConnectTimers,
    pendingAccountOwners,
    completedPendingSetups,
    domReplaySuppressUntil,
    cookieRefreshRequests,
  } = state;

  const {
    ensureAccountNamesAndCookiesHealed,
    isSuspiciousPageId,
    markerOwnerUserId,
    completeNewAccountBootstrapSync,
    deleteChromeProfileDir,
    loadSavedAccountCookies,
    readCookiesFromProfileDisk,
    readCookiesFromProfileDiskAsync,
    getAccountCookieMeta,
  } = accountProfileHelpers;

  const isFbAccountAdmin = (user) => enterpriseAccess.isCompanyAdmin(user)
    || (user?.role === 'ADMIN' && user?.username === 'admin');

  const autoReconnectedUsers = new Set();

  function triggerAutoReconnectForUser(user) {
    const userKey = String(user?.id || user?.username || 'local');
    if (autoReconnectedUsers.has(userKey)) return;
    autoReconnectedUsers.add(userKey);

    const accounts = enterpriseAccess.listAccounts(user) || [];
    if (!accounts.length) return;

    setTimeout(() => {
      (async () => {
        // Pre-check Cookie Live/DIE song song (tối đa 4 probe HTTP cùng lúc) để bỏ qua
        // ngay các acc Cookie DIE không có mật khẩu mà không mở Chrome lãng phí.
        const candidates = accounts.filter((acc) => {
          const statusUpper = String(acc?.status || '').toUpperCase();
          if (!acc || !['ACTIVE', 'DISCONNECTED'].includes(statusUpper)) return false;
          const accountId = String(acc.id);
          return !extensionConnections.has(accountId) && processManager.getStatus(accountId) !== 'RUNNING';
        });
        if (!candidates.length) return;

        const eligibleItems = [];
        await launchAccountsWithBoundedConcurrency(candidates, async (acc) => {
          const accountId = String(acc.id);
          const statusUpper = String(acc?.status || '').toUpperCase();
          const resolvedProfileDir = processManager.resolveAccountProfileDir(acc.profile_dir, accountId);

          let savedCookies = typeof loadSavedAccountCookies === 'function'
            ? loadSavedAccountCookies(accountId)
            : AccountCookieSessionService.loadSavedAccountCookies(db, accountId);
          if (!savedCookies || !savedCookies.length) {
            if (typeof readCookiesFromProfileDiskAsync === 'function') {
              savedCookies = await readCookiesFromProfileDiskAsync(accountId);
            } else if (typeof readCookiesFromProfileDisk === 'function') {
              savedCookies = readCookiesFromProfileDisk(accountId);
            }
          }
          const hasSavedPassword = Boolean(acc.fb_password_encrypted && String(acc.fb_password_encrypted).trim());
          const cookieMeta = AccountCookieSessionService.getCookieMeta(db, accountId);

          if (statusUpper === 'DISCONNECTED' && cookieMeta.status === 'DIE' && !hasSavedPassword) {
            return;
          }

          if (!savedCookies || !savedCookies.length) {
            if (!hasSavedPassword) {
              AccountCookieSessionService.markAccountCookieDie(db, accountId, 'NO_SAVED_COOKIE', false);
              if (statusUpper === 'ACTIVE') {
                io.emit('ACCOUNT_COOKIE_STATUS_CHANGED', {
                  account_id: accountId,
                  account_name: acc.name || accountId,
                  cookie_status: 'DIE',
                  reason: 'NO_SAVED_COOKIE',
                });
              }
              return;
            }
          } else {
            const probe = await AccountCookieSessionService.probeCookiesLiveHttp(accountId, savedCookies, {
              profileDir: resolvedProfileDir,
            });
            if (!probe.live && !hasSavedPassword) {
              console.warn(`[AUTO_RECONNECT] Cookie DIE cho account ${accountId} (${probe.reason}) -> đánh dấu cần lấy cookie mới.`);
              AccountCookieSessionService.markAccountCookieDie(db, accountId, probe.reason, probe.isCheckpoint);
              io.emit('ACCOUNT_STATUS_CHANGED', {
                account_id: accountId,
                status: probe.isCheckpoint ? 'CHECKPOINT' : 'DISCONNECTED',
                cookie_status: 'DIE',
              });
              io.emit('ACCOUNT_COOKIE_STATUS_CHANGED', {
                account_id: accountId,
                account_name: acc.name || accountId,
                cookie_status: 'DIE',
                reason: probe.reason,
                is_checkpoint: probe.isCheckpoint,
              });
              return;
            }
            if (probe.live) {
              AccountCookieSessionService.setCookieMeta(db, accountId, {
                status: 'LIVE',
                reason: probe.reason || 'STARTUP_COOKIE_LIVE',
              });
            }
          }

          eligibleItems.push({ acc, savedCookies });
        }, { concurrency: 4, staggerMs: 0 });

        if (!eligibleItems.length) return;

        const runningChromeSnapshot = typeof processManager.snapshotRunningChromeProfilesAsync === 'function'
          ? await processManager.snapshotRunningChromeProfilesAsync().catch(() => null)
          : null;
        const perf = getActivePerformanceProfile(db);
        const concurrency = process.env.FB_CRM_STARTUP_CHROME_CONCURRENCY
          ? resolveStartupChromeConcurrency()
          : (perf.startupChromeConcurrency || resolveStartupChromeConcurrency());
        const staggerMs = Number(perf.startupChromeStaggerMs) || 1500;
        let launchedInBatch = 0;

        await launchAccountsWithBoundedConcurrency(eligibleItems, async ({ acc, savedCookies }) => {
          const accountId = String(acc.id);
          if (extensionConnections.has(accountId) || processManager.getStatus(accountId) === 'RUNNING') return;

          if (perf.autoReconnectMinFreeRamMb > 0 && launchedInBatch >= 1) {
            const memGuard = checkMemoryGuard({ lowFreeRamWarningMb: perf.autoReconnectMinFreeRamMb });
            if (memGuard.lowMemory) {
              console.warn(`[AUTO_RECONNECT] Tạm dừng tự mở thêm Chrome cho ${accountId}: ${memGuard.warningMessage}`);
              io?.emit?.('SYSTEM_MEMORY_WARNING', {
                account_id: accountId,
                free_ram_mb: memGuard.freeRamMb,
                threshold_mb: memGuard.thresholdMb,
                message: memGuard.warningMessage,
              });
              return;
            }
          }

          const requestedAt = Date.now();
          try {
            backgroundAfterConnectRequests.set(accountId, requestedAt);
            const forceReload = !processManager.wasLaunchedByThisRun(accountId);
            const started = await processManager.startAccountProcess(accountId, null, {
              forceExtensionReload: forceReload,
              startHidden: true,
              savedCookies,
              skipNavigationWait: true,
              runningChromeSnapshot,
            });
            if (!started) {
              backgroundAfterConnectRequests.delete(accountId);
              const lastSession = processManager.getLastSessionState?.(accountId);
              if (lastSession && !lastSession.live) {
                io.emit('ACCOUNT_STATUS_CHANGED', {
                  account_id: accountId,
                  status: lastSession.isCheckpoint ? 'CHECKPOINT' : 'DISCONNECTED',
                  cookie_status: 'DIE',
                });
                io.emit('ACCOUNT_COOKIE_STATUS_CHANGED', {
                  account_id: accountId,
                  account_name: acc.name || accountId,
                  cookie_status: 'DIE',
                  reason: lastSession.reason || 'COOKIE_REJECTED_BY_FB',
                  is_checkpoint: Boolean(lastSession.isCheckpoint),
                });
              }
              return;
            }
            launchedInBatch += 1;
            scheduleBackgroundHideAfterConnect({
              accountId,
              requestedAt,
              delays: [1500, 6000, 20000],
              backgroundAfterConnectRequests,
              extensionConnections,
              processManager,
              io,
            });
          } catch (err) {
            backgroundAfterConnectRequests.delete(accountId);
            console.warn(`[AUTO_RECONNECT] Lỗi tự kết nối account ${accountId}:`, err.message);
          }
        }, { concurrency, staggerMs });
      })();
    }, 2500);
  }

  async function importSession(req, res) {
    if (!isFbAccountAdmin(req.user)) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được nhập tài khoản bằng Mã Phiên / Cookie.' });
    }
    try {
      const rawSession = String(req.body?.session || req.body?.cookie || '').trim();
      const proxy = String(req.body?.proxy || '').trim();
      const result = await SessionBundleImportService.importSessionBundle({
        rawSession,
        proxy,
        ownerUserId: req.user.id,
        processManager,
        registerOwner: (pendingKey, userId) => pendingAccountOwners.set(pendingKey, userId),
        releaseOwner: (pendingKey) => pendingAccountOwners.delete(pendingKey),
      });
      console.log(`[API] Nhập tài khoản bằng Mã Phiên thành công: uid=${result.uid} (cookies=${result.cookie_count}, proxy=${result.has_proxy})`);
      res.json({ success: true, ...result });
    } catch (err) {
      console.warn('[API] Nhập tài khoản bằng Mã Phiên thất bại:', err?.message || err);
      res.status(400).json({ success: false, error: err?.message || 'Không thể nhập tài khoản bằng Mã Phiên / Cookie.' });
    }
  }

  function listAccounts(req, res) {
    ensureAccountNamesAndCookiesHealed(req.user);
    const accounts = enterpriseAccess.listAccounts(req.user);
    triggerAutoReconnectForUser(req.user);
    const result = accounts.map(acc => {
      const accIdStr = String(acc.id);
      const personalWs = extensionConnections.get(accIdStr) || extensionConnections.get(acc.id);
      const isPersonalConnected = Boolean(
        (personalWs && personalWs.readyState === WebSocket.OPEN)
        || disconnectGraceTimers.has(accIdStr)
      );
      let isPageConnected = false;
      for (const [key, pageWs] of pageExtensionConnections.entries()) {
        if (key.startsWith(accIdStr + ':') && pageWs?.readyState === WebSocket.OPEN) {
          isPageConnected = true;
          break;
        }
      }
      const cookieMeta = typeof getAccountCookieMeta === 'function'
        ? getAccountCookieMeta(accIdStr)
        : AccountCookieSessionService.getCookieMeta(db, accIdStr);
      const isConnectedNow = isPersonalConnected || isPageConnected;
      const effectiveCookieStatus = isConnectedNow
        ? 'LIVE'
        : (acc.status === 'CHECKPOINT' ? 'DIE' : (cookieMeta?.status || 'UNKNOWN'));
      const { fb_password_encrypted, fb_2fa_secret_encrypted, fb_e2ee_pin_encrypted, ...safeAcc } = acc;
      const { getAccountPinRuntimeStatus } = require('../utils/accountPinGate');
      const pinRuntime = getAccountPinRuntimeStatus(acc.id);
      return {
        ...safeAcc,
        fb_login_id: acc.fb_login_id || null,
        has_saved_password: Boolean(fb_password_encrypted && String(fb_password_encrypted).trim()),
        has_saved_2fa: Boolean(fb_2fa_secret_encrypted && String(fb_2fa_secret_encrypted).trim()),
        has_e2ee_pin: Boolean(fb_e2ee_pin_encrypted && String(fb_e2ee_pin_encrypted).trim()),
        e2ee_pin_required: Boolean(isConnectedNow && pinRuntime.pinRequired),
        e2ee_pin_reason: isConnectedNow ? (pinRuntime.reason || null) : null,
        cookie_status: effectiveCookieStatus,
        cookie_reason: cookieMeta?.reason || null,
        cookie_updated_at: cookieMeta?.updated_at || null,
        has_saved_cookies: Boolean(cookieMeta?.has_saved_cookies),
        is_extension_connected: isConnectedNow,
        is_chrome_running: processManager.getStatus(acc.id) === 'RUNNING',
        chrome_display_mode: processManager.getDisplayMode(acc.id)
      };
    });
    res.json(result);
  }

  async function startAccount(req, res) {
    const accountId = String(req.params.id);
    if (accountId.startsWith('page:')) {
      const parts = accountId.split(':');
      const ownerAccountId = parts[1];
      const pageId = parts[2];
      if (!ownerAccountId || !pageId) return res.status(400).json({ success: false, error: 'Key Page không hợp lệ' });
      if (isSuspiciousPageId(pageId)) {
        return res.status(400).json({ success: false, error: `ID ${pageId} là ID profile/delegate, không phải Fanpage - không mở tab.` });
      }
      const ok = await processManager.openBusinessTabForPage(pageId, ownerAccountId);
      return res.json({ success: ok });
    }
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const startInBackground = req.body?.background === true;
    if (startInBackground) {
      backgroundAfterConnectRequests.set(accountId, Date.now());
    } else {
      backgroundAfterConnectRequests.delete(accountId);
      if (backgroundAfterConnectTimers.has(accountId)) {
        clearTimeout(backgroundAfterConnectTimers.get(accountId));
        backgroundAfterConnectTimers.delete(accountId);
      }
    }

    const currentExtensionWs = extensionConnections.get(accountId);
    if (currentExtensionWs && currentExtensionWs.readyState === WebSocket.OPEN) {
      if (startInBackground) {
        processManager.hideAccountProcess(accountId).then((result) => {
          if (result?.success) {
            io.emit('ACCOUNT_DISPLAY_CHANGED', {
              account_id: accountId,
              chrome_display_mode: 'BACKGROUND',
              is_chrome_running: true
            });
          }
        });
      }
      return res.json({ success: true, already_connected: true });
    }

    const cookieMeta = AccountCookieSessionService.getCookieMeta(db, accountId);
    const savedCookies = AccountCookieSessionService.loadSavedAccountCookies(db, accountId);
    const hasLiveSavedCookie = Boolean(savedCookies && savedCookies.length && cookieMeta.status !== 'DIE');
    const runHidden = startInBackground || hasLiveSavedCookie;
    if (runHidden) {
      backgroundAfterConnectRequests.set(accountId, Date.now());
    }

    const perf = getActivePerformanceProfile(db);
    const memoryGuard = checkMemoryGuard(perf);
    if (memoryGuard.lowMemory) {
      io?.emit?.('SYSTEM_MEMORY_WARNING', {
        account_id: accountId,
        free_ram_mb: memoryGuard.freeRamMb,
        threshold_mb: memoryGuard.thresholdMb,
        message: memoryGuard.warningMessage,
      });
    }

    const success = await processManager.startAccountProcess(accountId, null, {
      forceExtensionReload: true,
      startHidden: runHidden,
      savedCookies: hasLiveSavedCookie ? savedCookies : null,
    });
    if (!success) {
      backgroundAfterConnectRequests.delete(accountId);
      const lastSession = processManager.getLastSessionState?.(accountId);
      if (lastSession && !lastSession.live) {
        // Cookie đã die khi người dùng chủ động bấm Kết nối -> mở ngay Chrome hiển thị để lấy cookie mới cho nick đó
        if (cookieRefreshRequests) cookieRefreshRequests.set(accountId, Date.now());
        const isCp = Boolean(lastSession.isCheckpoint);
        const reopened = await processManager.startAccountProcess(accountId, null, {
          forceExtensionReload: true,
          startHidden: false,
          clearCookiesForReharvest: !isCp,
          initialUrl: isCp ? 'https://www.facebook.com/checkpoint/' : 'https://www.facebook.com/login/',
        });
        if (reopened) {
          return res.json({
            success: true,
            cookie_refresh_opened: true,
            cookie_status: 'DIE',
            message: 'Cookie cũ đã hết hạn — đã mở Chrome để lấy cookie mới cho tài khoản này.',
          });
        }
      }
      return res.json({
        success: false,
        error: `Không thể mở Chrome: ${processManager.lastLaunchError || 'Không rõ nguyên nhân'}`
      });
    }

    if (runHidden && extensionConnections.has(accountId)) {
      processManager.hideAccountProcess(accountId).then((result) => {
        if (result?.success) {
          io.emit('ACCOUNT_DISPLAY_CHANGED', {
            account_id: accountId,
            chrome_display_mode: 'BACKGROUND',
            is_chrome_running: true
          });
        }
      });
    }

    res.json({
      success: true,
      hidden_cookie_login: runHidden,
      page_windows_requested: 0,
      memory_warning: memoryGuard.lowMemory ? memoryGuard.warningMessage : null,
    });
  }

  async function refreshAccountCookie(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    const accRow = db.prepare('SELECT id, name, status FROM accounts WHERE id = ?').get(accountId);
    const isCheckpoint = String(accRow?.status || '').toUpperCase() === 'CHECKPOINT';

    backgroundAfterConnectRequests.delete(accountId);
    if (backgroundAfterConnectTimers.has(accountId)) {
      clearTimeout(backgroundAfterConnectTimers.get(accountId));
      backgroundAfterConnectTimers.delete(accountId);
    }
    if (cookieRefreshRequests) {
      cookieRefreshRequests.set(accountId, Date.now());
    }
    processManager.stopAccountProcess(accountId);

    const perf = getActivePerformanceProfile(db);
    const memoryGuard = checkMemoryGuard(perf);
    if (memoryGuard.lowMemory) {
      io?.emit?.('SYSTEM_MEMORY_WARNING', {
        account_id: accountId,
        free_ram_mb: memoryGuard.freeRamMb,
        threshold_mb: memoryGuard.thresholdMb,
        message: memoryGuard.warningMessage,
      });
    }

    const success = await processManager.startAccountProcess(accountId, null, {
      forceExtensionReload: true,
      startHidden: false,
      clearCookiesForReharvest: !isCheckpoint,
      initialUrl: isCheckpoint ? 'https://www.facebook.com/checkpoint/' : 'https://www.facebook.com/login/',
    });
    if (!success) {
      if (cookieRefreshRequests) cookieRefreshRequests.delete(accountId);
      return res.status(500).json({
        success: false,
        error: `Không thể mở Chrome lấy cookie mới: ${processManager.lastLaunchError || 'Lỗi không xác định'}`,
      });
    }
    io.emit('ACCOUNT_DISPLAY_CHANGED', {
      account_id: accountId,
      chrome_display_mode: 'VISIBLE',
      is_chrome_running: true,
    });
    return res.json({
      success: true,
      account_id: accountId,
      cookie_refresh_opened: true,
    });
  }

  function stopAccount(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    backgroundAfterConnectRequests.delete(accountId);
    if (backgroundAfterConnectTimers.has(accountId)) {
      clearTimeout(backgroundAfterConnectTimers.get(accountId));
      backgroundAfterConnectTimers.delete(accountId);
    }
    const stopped = processManager.stopAccountProcess(accountId);
    if (stopped) {
      io.emit('ACCOUNT_DISPLAY_CHANGED', {
        account_id: accountId,
        chrome_display_mode: 'STOPPED',
        is_chrome_running: false
      });
    }
    res.json({ success: true, stopped });
  }

  function reloadExtensions(req, res) {
    let count = 0;
    wss.clients.forEach((client) => {
      if (client.readyState === 1) {
        try {
          client.send(JSON.stringify({ type: 'RELOAD_EXTENSION' }));
          count++;
        } catch (_) {}
      }
    });
    console.log(`[WS] 🔄 Đã gửi tín hiệu RELOAD_EXTENSION tới ${count} kết nối Extension WebSocket.`);
    res.json({ success: true, reloaded: count });
  }

  async function openAccountWindow(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    if (processManager.getStatus(accountId) !== 'RUNNING') {
      return res.status(409).json({ success: false, error: 'Hãy kết nối tài khoản Facebook trước khi bật hiển thị Chrome.' });
    }
    backgroundAfterConnectRequests.delete(accountId);
    if (backgroundAfterConnectTimers.has(accountId)) {
      clearTimeout(backgroundAfterConnectTimers.get(accountId));
      backgroundAfterConnectTimers.delete(accountId);
    }

    const result = await processManager.unhideWindow(accountId);
    if (result?.success) {
      io.emit('ACCOUNT_DISPLAY_CHANGED', {
        account_id: accountId,
        chrome_display_mode: 'VISIBLE',
        is_chrome_running: true
      });
    }
    res.json({ success: !!result?.success, error: result?.error });
  }

  async function backgroundAccountWindow(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    if (processManager.getStatus(accountId) !== 'RUNNING') {
      return res.status(409).json({ success: false, error: 'Tài khoản Facebook chưa được kết nối.' });
    }
    const result = await processManager.hideAccountProcess(accountId);
    if (result?.success) {
      io.emit('ACCOUNT_DISPLAY_CHANGED', {
        account_id: accountId,
        chrome_display_mode: 'BACKGROUND',
        is_chrome_running: true
      });
    }
    res.json({ success: !!result?.success, error: result?.error });
  }

  async function startNewSession(req, res) {
    if (!enterpriseAccess.isCompanyAdmin(req.user) && !(req.user.role === 'ADMIN' && req.user.username === 'admin')) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được thêm tài khoản Facebook.' });
    }
    for (const [existingPendingKey, ownerUserId] of pendingAccountOwners.entries()) {
      if (String(ownerUserId) !== String(req.user.id)) continue;
      if (processManager.getStatus(existingPendingKey) !== 'RUNNING') {
        pendingAccountOwners.delete(existingPendingKey);
        continue;
      }
      await processManager.ensurePendingSessionReady(existingPendingKey);
      console.log(`[API] Reuse unfinished Facebook login session: ${existingPendingKey}`);
      return res.json({ success: true, pending_key: existingPendingKey, reused: true });
    }

    const now = new Date();
    const dateStr = now.toISOString().replace(/[-T:.Z]/g, '').substring(0, 14);
    const randomStr = Math.random().toString(36).substring(2, 7);
    const pendingKey = `pending_${dateStr}_${randomStr}`;
    pendingAccountOwners.set(pendingKey, req.user.id);

    const pendingProfileDir = path.join(APP_DATA_ROOT, 'profiles', pendingKey);
    fs.mkdirSync(pendingProfileDir, { recursive: true });
    fs.writeFileSync(
      path.join(pendingProfileDir, '.crm-pending-owner.json'),
      JSON.stringify({ owner_user_id: req.user.id, created_at: new Date().toISOString() })
    );

    console.log(`[API] Tạo phiên đăng ký tài khoản Facebook mới: ${pendingKey}`);
    const success = await processManager.startNewAccountProcess(pendingKey);
    if (!success) pendingAccountOwners.delete(pendingKey);
    res.json({ success, pending_key: pendingKey, error: success ? undefined : (`Không thể mở Chrome: ${processManager.lastLaunchError || 'Lỗi không xác định'}`) });
  }

  function getFacebookSetupStatus(req, res) {
    const pendingKey = String(req.params.pendingKey || '').trim();
    if (!/^pending_[a-zA-Z0-9_]+$/.test(pendingKey)) {
      return res.status(400).json({ success: false, error: 'pending_key không hợp lệ.' });
    }
    const ownerUserId = pendingAccountOwners.get(pendingKey) || markerOwnerUserId(pendingKey);
    if (ownerUserId && String(ownerUserId) !== String(req.user.id)) {
      return res.status(403).json({ success: false, error: 'Phiên thêm tài khoản này thuộc người dùng khác.' });
    }
    let completion = completedPendingSetups.get(pendingKey);
    if (!completion) {
      const row = db.prepare("SELECT id FROM accounts WHERE profile_dir LIKE ? AND status = 'ACTIVE'").get(`%${pendingKey}%`);
      if (row) {
        completion = { account_id: String(row.id), completed_at: Date.now() };
        completedPendingSetups.set(pendingKey, completion);
      }
    }
    res.json({ success: true, completed: Boolean(completion), account_id: completion?.account_id || null });
  }

  function getVietSeedingConfig(req, res) {
    if (!isFbAccountAdmin(req.user)) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được cấu hình nhập cookie.' });
    }
    res.json({ success: true, ...VietSeedingImportService.getConfigSummary() });
  }

  function saveVietSeedingConfig(req, res) {
    if (!isFbAccountAdmin(req.user)) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được cấu hình nhập cookie.' });
    }
    const summary = VietSeedingImportService.saveConfig({
      api_key: typeof req.body?.api_key === 'string' ? req.body.api_key : undefined
    });
    res.json({ success: true, ...summary });
  }

  function getVietSeedingImportStatus(req, res) {
    if (!isFbAccountAdmin(req.user)) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được xem tiến trình nhập.' });
    }
    res.json({ success: true, job: VietSeedingImportService.getJobStatus() });
  }

  async function listVietSeedingAccounts(req, res) {
    if (!isFbAccountAdmin(req.user)) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được xem danh sách tài khoản.' });
    }
    try {
      const limit = Math.max(1, Math.min(100, Number(req.body?.limit) || 20));
      const result = await VietSeedingImportService.listAccountsForSelection(limit, processManager);
      res.json({ success: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  function startVietSeedingImport(req, res) {
    if (!isFbAccountAdmin(req.user)) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được nhập tài khoản từ Viet Seeding.' });
    }
    try {
      const limit = Math.max(1, Math.min(100, Number(req.body?.limit) || 10));
      const identifiers = Array.isArray(req.body?.identifiers)
        ? req.body.identifiers.map((v) => String(v || '').trim()).filter(Boolean).slice(0, 100)
        : null;
      const job = VietSeedingImportService.startImport({
        limit,
        identifiers,
        ownerUserId: req.user.id,
        processManager,
        registerOwner: (pendingKey, userId) => pendingAccountOwners.set(pendingKey, userId),
        releaseOwner: (pendingKey) => pendingAccountOwners.delete(pendingKey)
      });
      console.log(`[API] Bắt đầu đợt nhập Viet Seeding (limit=${limit}) bởi user ${req.user.id}: ${job.job_id}`);
      res.json({ success: true, ...job });
    } catch (err) {
      res.status(err.statusCode || 500).json({ success: false, error: err.message });
    }
  }

  function deleteAccount(req, res) {
    try {
      const accountId = String(req.params.id || '').trim();
      completeNewAccountBootstrapSync(accountId);
      const account = enterpriseAccess.canAccessAccount(req.user, accountId)
        ? db.prepare('SELECT id, profile_dir FROM accounts WHERE id = ?').get(accountId) : null;
      if (!enterpriseAccess.isCompanyAdmin(req.user) && !(req.user.role === 'ADMIN' && req.user.username === 'admin')) {
        return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được xóa tài khoản Facebook.' });
      }
      if (!account) {
        return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
      }

      processManager.stopAccountProcess(accountId);
      backgroundAfterConnectRequests.delete(accountId);
      const extension = extensionConnections.get(accountId);
      extensionConnections.delete(accountId);
      InboxSyncScheduler.unregisterAccount(accountId);
      domReplaySuppressUntil.delete(accountId);
      if (extension && extension.readyState === WebSocket.OPEN) {
        extension.close(1000, 'ACCOUNT_REMOVED');
      }

      const result = AccountService.removeAccount(accountId, db);
      const deletedAccountDir = String(account?.profile_dir || result?.profile_dir || '');
      if (deletedAccountDir) {
        setTimeout(() => { deleteChromeProfileDir(deletedAccountDir); }, 1500);
      }
      const removedSourceIds = [
        'src_personal_' + accountId,
        ...(Array.isArray(result?.removedPageSourceIds) ? result.removedPageSourceIds : []),
      ];
      io.emit('INCOMING_CALL_ENDED', { account_id: accountId, reason: 'ACCOUNT_REMOVED' });
      io.emit('ACCOUNT_REMOVED', { account_id: accountId, removed_source_ids: removedSourceIds });
      for (const sid of removedSourceIds) {
        io.emit('INBOX_SOURCE_REMOVED', { id: sid });
      }
      io.emit('THREAD_LIST_UPDATED', { account_id: accountId, reason: 'ACCOUNT_REMOVED' });
      res.json({ success: true, data: result });
    } catch (error) {
      console.error('[API] Không thể xóa tài khoản Facebook:', error);
      res.status(500).json({ success: false, error: 'Không thể xóa tài khoản Facebook', detail: error.message });
    }
  }

  function saveLoginCredentials(req, res) {
    if (!isFbAccountAdmin(req.user)) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được cấu hình tự đăng nhập.' });
    }
    const accountId = String(req.params.id || '').trim();
    if (!accountId || !enterpriseAccess.canAccessAccount(req.user, accountId)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook.' });
    }
    const existing = db.prepare(
      'SELECT id, email, fb_login_id, fb_password_encrypted, fb_2fa_secret_encrypted FROM accounts WHERE id = ?'
    ).get(accountId);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook.' });
    }

    const body = req.body || {};
    const loginId = body.login_id !== undefined
      ? (String(body.login_id || '').trim() || null)
      : existing.fb_login_id;

    let encPassword = existing.fb_password_encrypted || null;
    if (body.password !== undefined) {
      const rawPwd = String(body.password || '');
      if (rawPwd.trim()) {
        encPassword = encryptToken(rawPwd);
      } else if (!existing.fb_password_encrypted) {
        return res.status(400).json({ success: false, error: 'Vui lòng nhập mật khẩu Facebook.' });
      }
    }
    if (!encPassword) {
      return res.status(400).json({ success: false, error: 'Vui lòng nhập mật khẩu Facebook.' });
    }

    let encTwoFa = existing.fb_2fa_secret_encrypted || null;
    if (body.twofa_secret !== undefined) {
      const rawTwoFa = String(body.twofa_secret || '').trim();
      if (!rawTwoFa) {
        encTwoFa = null;
      } else {
        const cleaned = normalizeBase32Secret(rawTwoFa);
        if (!isValidBase32Secret(cleaned)) {
          return res.status(400).json({ success: false, error: 'Mã khóa 2FA không đúng định dạng Base32.' });
        }
        encTwoFa = encryptToken(cleaned);
      }
    }

    db.prepare(`
      UPDATE accounts
      SET fb_login_id = ?, fb_password_encrypted = ?, fb_2fa_secret_encrypted = ?
      WHERE id = ?
    `).run(loginId, encPassword, encTwoFa, accountId);

    return res.json({
      success: true,
      fb_login_id: loginId,
      has_saved_password: Boolean(encPassword),
      has_saved_2fa: Boolean(encTwoFa),
    });
  }

  function clearLoginCredentials(req, res) {
    if (!isFbAccountAdmin(req.user)) {
      return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được xóa thông tin tự đăng nhập.' });
    }
    const accountId = String(req.params.id || '').trim();
    if (!accountId || !enterpriseAccess.canAccessAccount(req.user, accountId)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook.' });
    }
    db.prepare(`
      UPDATE accounts
      SET fb_login_id = NULL, fb_password_encrypted = NULL, fb_2fa_secret_encrypted = NULL
      WHERE id = ?
    `).run(accountId);
    return res.json({ success: true, fb_login_id: null, has_saved_password: false, has_saved_2fa: false });
  }

  function saveMessengerPin(req, res) {
    const accountId = String(req.params.id || '').trim();
    if (!accountId || !enterpriseAccess.canAccessAccount(req.user, accountId)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook.' });
    }
    const rawPin = String(req.body?.pin || '').trim();
    if (!/^\d{6}$/.test(rawPin)) {
      return res.status(400).json({ success: false, error: 'Mã PIN Messenger phải gồm đúng 6 chữ số.' });
    }
    const encPin = encryptToken(rawPin);
    db.prepare('UPDATE accounts SET fb_e2ee_pin_encrypted = ? WHERE id = ?').run(encPin, accountId);
    const ws = extensionConnections.get(accountId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'SET_MESSENGER_PIN', data: { account_id: accountId, pin: rawPin } }));
      } catch (_) {}
    }
    return res.json({ success: true, has_e2ee_pin: true });
  }

  function clearMessengerPin(req, res) {
    const accountId = String(req.params.id || '').trim();
    if (!accountId || !enterpriseAccess.canAccessAccount(req.user, accountId)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook.' });
    }
    db.prepare('UPDATE accounts SET fb_e2ee_pin_encrypted = NULL WHERE id = ?').run(accountId);
    return res.json({ success: true, has_e2ee_pin: false });
  }

  return {
    listAccounts,
    startAccount,
    refreshAccountCookie,
    stopAccount,
    reloadExtensions,
    openAccountWindow,
    backgroundAccountWindow,
    saveLoginCredentials,
    clearLoginCredentials,
    saveMessengerPin,
    clearMessengerPin,
    startNewSession,
    getFacebookSetupStatus,
    getVietSeedingConfig,
    saveVietSeedingConfig,
    getVietSeedingImportStatus,
    listVietSeedingAccounts,
    startVietSeedingImport,
    importSession,
    deleteAccount,
  };
}

module.exports = { createAccountsController };
