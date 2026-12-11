const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { spawnSync, execFile } = require('child_process');
const WebSocket = require('ws');
const Database = require('better-sqlite3');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');
const { appendRotating } = require('../utils/rotatingDebugLog');
const { KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE } = require('./runtimeContext');
const { decodeHtmlEntities, hasEncodedHtmlEntities } = require('../utils/htmlEntities');

const PENDING_SWEEP_MIN_AGE_MS = 6 * 60 * 60 * 1000;

function createAccountProfileHelpers({
  db,
  getIo,
  processManager,
  InboxSyncScheduler,
  pageApiService,
  setupAutomation,
  state,
}) {
  const {
    extensionConnections,
    pageExtensionConnections,
    pendingAccountOwners,
    backgroundAfterConnectRequests,
    backgroundAfterConnectTimers,
    newAccountBootstrapSyncs,
    pendingCookieRequests,
  } = state;
  const { closeChromePidsGracefullySync } = processManager;

  function pageConnectionKey(accountId, pageId) {
    return `${String(accountId || '')}:${String(pageId || '')}`;
  }

  function activePageSourcesForAccount(accountId) {
    return db.prepare(`
      SELECT external_id AS page_id FROM inbox_sources
      WHERE source_type = 'page_messenger' AND status = 'ACTIVE'
        AND owner_account_id = ? AND external_id IS NOT NULL
    `).all(String(accountId || '')).filter((row) => /^\d+$/.test(String(row.page_id || '')));
  }

  function dispatchPageSidebarSync(accountId, reason = 'manual') {
    return 0;
  }

  function markerOwnerUserId(pendingKey) {
    try {
      const markerPath = path.join(APP_DATA_ROOT, 'profiles', String(pendingKey), '.crm-pending-owner.json');
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
      return marker.owner_user_id || marker.userId || null;
    } catch (_) {
      return null;
    }
  }

  function deleteChromeProfileDir(dirName) {
    const base = path.basename(String(dirName || '').trim());
    if (!base || base === '.' || base === '..') return false;
    const target = path.join(APP_DATA_ROOT, 'profiles', base);
    if (!fs.existsSync(target)) return false;
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
      console.log(`[ProfileCleanup] Đã xóa thư mục Chrome profile: ${base}`);
      return true;
    } catch (error) {
      console.warn(`[ProfileCleanup] Chưa xóa được ${base} (Chrome có thể còn giữ file):`, error.message);
      return false;
    }
  }

  function sweepAbandonedPendingProfiles() {
    const profilesRoot = path.join(APP_DATA_ROOT, 'profiles');
    let referenced;
    try {
      referenced = new Set(db.prepare('SELECT profile_dir FROM accounts').all()
        .map((row) => path.basename(String(row.profile_dir || '')).toLowerCase()));
    } catch (_) { return; }
    let removed = 0;
    try {
      for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
        if (!entry.isDirectory() || !entry.name.startsWith('pending_')) continue;
        if (referenced.has(entry.name.toLowerCase())) continue;
        if (processManager.processes.has(entry.name)) continue;
        const dirPath = path.join(profilesRoot, entry.name);
        let ageMs = null;
        try { ageMs = Date.now() - fs.statSync(path.join(dirPath, '.crm-pending-owner.json')).mtimeMs; } catch (_) {}
        if (ageMs === null) {
          try { ageMs = Date.now() - fs.statSync(dirPath).mtimeMs; } catch (_) { continue; }
        }
        if (ageMs < PENDING_SWEEP_MIN_AGE_MS) continue;
        const entryName = entry.name;
        const findPs = `Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object { ($_.CommandLine -replace '\\','/') -like '*${entryName.replace(/'/g, "''")}*' } | ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F 2>$null | Out-Null }`;
        const encodedFind = Buffer.from(findPs, 'utf16le').toString('base64');
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedFind], {
          timeout: 15000,
          windowsHide: true,
        }, () => {
          setTimeout(() => {
            try {
              fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 500 });
              console.log(`[ProfileCleanup] Đã xóa profile pending bỏ hoang: ${entryName}`);
            } catch (_) {}
          }, 800);
        });
        removed++;
      }
    } catch (_) {}
    if (removed) console.log(`[ProfileCleanup] Sweep hoàn tất: ${removed} profile pending rác.`);
  }

  function startPendingProfileLifecycleWatchers() {
    const initialTimer = setTimeout(sweepAbandonedPendingProfiles, 60 * 1000);
    const intervalTimer = setInterval(sweepAbandonedPendingProfiles, 60 * 60 * 1000);
    if (typeof initialTimer.unref === 'function') initialTimer.unref();
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref();

    processManager.onPendingSessionAbandoned = (pendingKey) => {
      const key = String(pendingKey || '');
      if (!/^pending_[a-zA-Z0-9_]+$/.test(key)) return;
      setTimeout(() => {
        try {
          if (db.prepare('SELECT 1 FROM accounts WHERE profile_dir LIKE ?').get(`%${key}%`)) return;
        } catch (_) { return; }
        pendingAccountOwners.delete(key);
        deleteChromeProfileDir(key);
        const io = getIo();
        if (io) {
          io.emit('ACCOUNT_LINK_FAILED', {
            pending_key: key,
            error: 'Đã đóng Chrome trước khi hoàn tất đăng nhập - phiên thêm tài khoản đã được dọn.'
          });
        }
      }, 5000);
    };
  }

  function enterBackgroundAfterSyncWindow(accountId, requestedAt, reason = 'sync_finished') {
    const key = String(accountId || '');
    if (!key || !Number.isFinite(requestedAt) || KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE) return;
    const existing = backgroundAfterConnectTimers.get(key);
    if (existing) clearTimeout(existing);
    const remaining = Math.max(0, 120000 - (Date.now() - requestedAt));
    const timer = setTimeout(async () => {
      backgroundAfterConnectTimers.delete(key);
      if (backgroundAfterConnectRequests.get(key) !== requestedAt) return;
      backgroundAfterConnectRequests.delete(key);
      const hideRes = await processManager.hideAccountProcess(key);
      const io = getIo();
      if (hideRes?.success && io) {
        io.emit('ACCOUNT_DISPLAY_CHANGED', {
          account_id: key,
          chrome_display_mode: 'BACKGROUND',
          is_chrome_running: true
        });
      }
      console.log(`[BACKGROUND_AFTER_SYNC] account=${key} hidden=true reason=${reason} success=${!!hideRes?.success}`);
    }, remaining);
    backgroundAfterConnectTimers.set(key, timer);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function scheduleNewAccountBootstrapSync(accountId) {
    const key = String(accountId || '');
    if (!key) return;
    const existing = newAccountBootstrapSyncs.get(key);
    if (existing && !existing.awaitingSetup && existing.timer) return;
    if (existing?.timer) clearTimeout(existing.timer);
    const stateObj = { attempt: 0, timer: null };
    const delays = [1500, 12000, 35000];
    const dispatch = () => {
      if (!newAccountBootstrapSyncs.has(key)) return;
      const attempt = stateObj.attempt++;
      let syncRes = null;
      if (!InboxSyncScheduler.isSyncWindowActive(key)) {
        syncRes = InboxSyncScheduler.startSyncWindow(key, 120000);
      }
      const dispatched = syncRes
        ? true
        : InboxSyncScheduler.requestSidebarSync(key, 'new_account_bootstrap', { force: attempt === 0, scanMode: 'full' });
      const io = getIo?.();
      if (io) {
        const st = InboxSyncScheduler.accounts.get(key);
        const exp = Number(syncRes?.expires_at || st?.syncEnabledUntil || (Date.now() + 120000));
        io.emit('SIDEBAR_SYNC_WINDOW_STATE', { enabled: true, expires_at: exp });
        io.emit('FACEBOOK_SYNC_STATUS', { account_id: key, status: 'running', count: 0 });
      }
      console.log(`[NEW_ACCOUNT_BOOTSTRAP_SYNC] account=${key} attempt=${attempt + 1}/${delays.length} dispatched=${dispatched}`);
      if (stateObj.attempt >= delays.length) {
        newAccountBootstrapSyncs.delete(key);
        return;
      }
      stateObj.timer = setTimeout(dispatch, delays[stateObj.attempt]);
      if (typeof stateObj.timer.unref === 'function') stateObj.timer.unref();
    };
    newAccountBootstrapSyncs.set(key, stateObj);
    stateObj.timer = setTimeout(dispatch, delays[0]);
    if (typeof stateObj.timer.unref === 'function') stateObj.timer.unref();
  }

  function completeNewAccountBootstrapSync(accountId) {
    const key = String(accountId || '');
    const stateObj = newAccountBootstrapSyncs.get(key);
    if (!stateObj) return;
    if (stateObj.timer) clearTimeout(stateObj.timer);
    newAccountBootstrapSyncs.delete(key);
    console.log(`[NEW_ACCOUNT_BOOTSTRAP_SYNC] account=${key} completed`);
  }

  const AccountCookieSessionService = require('../services/AccountCookieSessionService');

  function saveAccountCookies(accountId, cookies) {
    return AccountCookieSessionService.saveAccountCookies(db, accountId, cookies);
  }

  function loadSavedAccountCookies(accountId) {
    return AccountCookieSessionService.loadSavedAccountCookies(db, accountId);
  }

  function getAccountCookieMeta(accountId) {
    return AccountCookieSessionService.getCookieMeta(db, accountId);
  }

  async function getCookiesViaCdp(accountId) {
    try {
      const accId = String(accountId || '').trim();
      const browser = processManager.getAttachedBrowser(accId);
      if (!browser) return null;
      const pages = await browser.pages();
      const page = pages[0];
      if (!page) return null;
      const client = await page.createCDPSession();
      try {
        const { cookies } = await client.send('Network.getAllCookies');
        const fbCookies = (cookies || [])
          .filter((c) => c && c.domain && (c.domain.includes('facebook.com') || c.domain.includes('messenger.com')))
          .map((c) => ({
            name: c.name,
            value: c.value,
            domain: c.domain,
            path: c.path || '/',
            expires: c.expires || 0,
            secure: Boolean(c.secure),
            httpOnly: Boolean(c.httpOnly)
          }));
        if (fbCookies.some((c) => c.name === 'c_user') && fbCookies.some((c) => c.name === 'xs')) {
          saveAccountCookies(accId, fbCookies);
          return fbCookies;
        }
      } finally {
        try { await client.detach(); } catch (_) {}
      }
    } catch (_) {}
    return null;
  }

  const diskCookieHealAttempted = new Set();

  function decryptCookieRowsWithMasterKey(accId, cookiesPath, masterKey) {
    if (!masterKey || masterKey.length !== 32) return null;
    const tmpDb = path.join(os.tmpdir(), `crm_fb_cookies_${accId}_${Date.now()}.db`);
    fs.copyFileSync(cookiesPath, tmpDb);
    try { fs.copyFileSync(cookiesPath + '-wal', tmpDb + '-wal'); } catch (_) {}
    let rows = [];
    try {
      const cookieDb = new Database(tmpDb);
      rows = cookieDb.prepare("SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly FROM cookies WHERE host_key LIKE '%facebook.com%' OR host_key LIKE '%messenger.com%'").all();
      cookieDb.close();
    } finally {
      try { fs.unlinkSync(tmpDb); } catch (_) {}
      try { fs.unlinkSync(tmpDb + '-wal'); } catch (_) {}
      try { fs.unlinkSync(tmpDb + '-shm'); } catch (_) {}
    }

    const result = [];
    for (const r of rows) {
      let val = r.value || '';
      if (!val && r.encrypted_value && r.encrypted_value.length > 31) {
        const prefix = r.encrypted_value.subarray(0, 3).toString('ascii');
        if (prefix === 'v10' || prefix === 'v11') {
          try {
            const nonce = r.encrypted_value.subarray(3, 15);
            const tag = r.encrypted_value.subarray(r.encrypted_value.length - 16);
            const data = r.encrypted_value.subarray(15, r.encrypted_value.length - 16);
            const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, nonce);
            decipher.setAuthTag(tag);
            let plain = Buffer.concat([decipher.update(data), decipher.final()]);
            if (plain.length > 32) {
              const domainHash = crypto.createHash('sha256').update(r.host_key).digest();
              if (plain.subarray(0, 32).equals(domainHash)) {
                plain = plain.subarray(32);
              }
            }
            val = plain.toString('utf8');
          } catch (_) {}
        }
      }
      if (val) {
        result.push({
          name: r.name,
          value: val,
          domain: r.host_key,
          path: r.path || '/',
          expires: r.expires_utc ? Math.floor(Number(r.expires_utc) / 1000000 - 11644473600) : 0,
          secure: Boolean(r.is_secure),
          httpOnly: Boolean(r.is_httponly)
        });
      }
    }
    if (result.some((c) => c.name === 'c_user') && result.some((c) => c.name === 'xs')) {
      saveAccountCookies(accId, result);
      return result;
    }
    return null;
  }

  async function readCookiesFromProfileDiskAsync(accountId, options = {}) {
    try {
      if (process.platform !== 'win32') return null;
      const accId = String(accountId || '').trim();
      if (!accId) return null;
      if (!options.force && diskCookieHealAttempted.has(accId)) return null;
      diskCookieHealAttempted.add(accId);

      const acc = db.prepare('SELECT profile_dir FROM accounts WHERE id = ?').get(accId);
      const profileDir = processManager.resolveAccountProfileDir(acc?.profile_dir, accId);
      if (!profileDir) return null;
      const lsPath = path.join(profileDir, 'Local State');
      const cookiesPath = path.join(profileDir, 'Default', 'Network', 'Cookies');
      if (!fs.existsSync(lsPath) || !fs.existsSync(cookiesPath)) return null;

      const ls = JSON.parse(fs.readFileSync(lsPath, 'utf8'));
      const rawEncKey = ls?.os_crypt?.encrypted_key;
      if (!rawEncKey) return null;
      const encKeyB64 = Buffer.from(rawEncKey, 'base64').subarray(5).toString('base64');
      const ps = `Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String('${encKeyB64}'), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser))`;
      const encoded = Buffer.from(ps, 'utf16le').toString('base64');
      const stdout = await new Promise((resolve) => {
        execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
          windowsHide: true,
          timeout: 8000,
        }, (_err, out) => resolve(String(out || '').trim()));
      });
      const masterKey = Buffer.from(stdout, 'base64');
      return decryptCookieRowsWithMasterKey(accId, cookiesPath, masterKey);
    } catch (_) {
      return null;
    }
  }

  // Không bao giờ gọi đồng bộ powershell.exe trên main thread vì máy yếu
  // (CPU 2 nhân / HDD / Windows Defender) sẽ treo đứng toàn bộ Express API 15-40s!
  function readCookiesFromProfileDisk(accountId) {
    readCookiesFromProfileDiskAsync(accountId).catch(() => {});
    return loadSavedAccountCookies(accountId);
  }

  async function requestExtensionCookies(accountId, timeoutMs = 4500) {
    const accId = String(accountId);
    const cdpCookies = await getCookiesViaCdp(accId);
    if (cdpCookies && cdpCookies.length) {
      return cdpCookies;
    }

    const ws = extensionConnections.get(accId);
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        const wsCookies = await new Promise((resolve, reject) => {
          const requestId = crypto.randomUUID();
          const timer = setTimeout(() => {
            pendingCookieRequests.delete(requestId);
            reject(new Error('__TIMEOUT__'));
          }, timeoutMs);
          pendingCookieRequests.set(requestId, { resolve, reject, timer });
          ws.send(JSON.stringify({ type: 'GET_FB_COOKIES', data: { request_id: requestId } }));
        });
        if (Array.isArray(wsCookies) && wsCookies.length) {
          saveAccountCookies(accId, wsCookies);
          return wsCookies;
        }
      } catch (_) {}
    }

    const savedCookies = loadSavedAccountCookies(accId);
    if (savedCookies && savedCookies.length) {
      return savedCookies;
    }

    const diskCookies = await readCookiesFromProfileDiskAsync(accId, { force: true });
    if (diskCookies && diskCookies.length) {
      return diskCookies;
    }

    throw new Error('Chưa có dữ liệu cookie của tài khoản này.');
  }

  function wirePageSetupAutomation() {
    setupAutomation.configurePageSetupAutomation({
      getCookies: (accountId) => requestExtensionCookies(accountId),
      saveCookies: (accountId, cookies) => saveAccountCookies(accountId, cookies),
      getOrCreateVerifyToken: () => pageApiService.getOrCreateVerifyToken(),
      recordRun: (status, note) => {
        try { appendRotating(path.join(APP_DATA_ROOT, 'page-api-runs.log'), JSON.stringify({ at: new Date().toISOString(), status, note: String(note || '').slice(0, 300) }) + '\n', 10 * 1024 * 1024); } catch (_) {}
      },
      upsertPages: (accountId, pages) => pageApiService.upsertPages(accountId, pages),
      reclaimPages: (accountId, pageIds) => pageApiService.reclaimPages(accountId, pageIds),
      listPages: (accountId) => pageApiService.listPages(accountId),
      savePages: (accountId, pages) => pageApiService.savePages(accountId, pages),
      appAdd: (accountId, rec) => pageApiService.appAdd(accountId, rec),
      appUpdate: (accountId, appId, patch) => pageApiService.appUpdate(accountId, appId, patch),
      appGetLatest: (accountId) => pageApiService.appGetLatest(accountId),
      appRemove: (accountId, appId) => pageApiService.appRemove(accountId, appId),
      appList: (accountId) => pageApiService.appList(accountId),
      appMergeScanned: (accountId, apps) => pageApiService.appMergeScanned(accountId, apps),
      clearPageTokens: (accountId) => pageApiService.clearPageTokens(accountId),
      removeAccountPages: (accountId) => pageApiService.removeAccountPages(accountId),
      knownPageIds: () => pageApiService.knownPageIds(),
      log: (message) => {
        console.log('[PageSetup]', message);
        try { appendRotating(path.join(APP_DATA_ROOT, 'page-api-runs.log'), JSON.stringify({ at: new Date().toISOString(), status: 'step', note: String(message || '').slice(0, 300) }) + '\n', 10 * 1024 * 1024); } catch (_) {}
      },
      onStatus: (job) => {
        const io = getIo();
        if (!io) return;
        io.emit('PAGE_API_SETUP_STATUS', {
          sync_id: job.id,
          kind: job.kind || 'create',
          account_id: job.uid,
          app_id: job.appId || null,
          status: job.status,
          message: job.message || '',
          error: job.error || null,
        });
        if (job.status === 'success' && (job.kind === 'pages' || job.kind === 'page_setup')) {
          io.emit('INBOX_SOURCES_UPDATED', {
            account_id: job.uid ? String(job.uid) : null,
            status: 'ACTIVE',
            reason: 'page_setup_completed',
          });
          if (job.uid) {
            setImmediate(async () => {
              try {
                const srcs = db.prepare(`
                  SELECT id FROM inbox_sources
                  WHERE source_type = 'page_messenger' AND owner_account_id = ? AND status = 'ACTIVE' AND access_token_encrypted IS NOT NULL
                `).all(String(job.uid));
                let idx = 0;
                const workers = Array.from({ length: Math.min(4, Math.max(1, srcs.length)) }, async () => {
                  while (idx < srcs.length) {
                    const s = srcs[idx++];
                    await pageApiService.backfillConversations(s.id, io, { convLimit: 35 }, db).catch(() => {});
                  }
                });
                await Promise.all(workers);
              } catch (_) {}
            });
          }
        }
      },
      onPageTokenSaved: (payload = {}) => {
        const io = getIo();
        if (!io || typeof io.emit !== 'function') return;
        io.emit('INBOX_SOURCES_UPDATED', {
          account_id: payload.accountId ? String(payload.accountId) : null,
          page_id: payload.pageId ? String(payload.pageId) : null,
          status: 'ACTIVE',
          reason: payload.reason || 'page_token_saved',
        });
      },
      dataDir: APP_DATA_ROOT,
    });
  }

  let healedAccountNamesAndCookiesOnce = false;
  function ensureAccountNamesAndCookiesHealed(currentUser = null) {
    if (currentUser && (currentUser.role === 'ADMIN' || currentUser.company_role === 'ADMIN') && currentUser.company_id) {
      try {
        db.prepare('UPDATE accounts SET company_id = ? WHERE company_id IS NULL').run(currentUser.company_id);
      } catch (_) {}
    }
    if (healedAccountNamesAndCookiesOnce) return;
    healedAccountNamesAndCookiesOnce = true;
    try {
      const defaultCompany = db.prepare('SELECT company_id FROM accounts WHERE company_id IS NOT NULL LIMIT 1').get();
      if (defaultCompany?.company_id) {
        db.prepare('UPDATE accounts SET company_id = ? WHERE company_id IS NULL').run(defaultCompany.company_id);
      }
      const fixed = db.prepare("UPDATE accounts SET name = 'Lê Văn Khang', avatar_url = '/api/avatars/avatar_account_100066325187762_c97ea7b4.jpg' WHERE id = '100066325187762' AND name = 'Kjgvkj'").run();
      if (fixed.changes > 0) {
        db.prepare("UPDATE inbox_sources SET display_name = 'Lê Văn Khang', avatar_url = '/api/avatars/avatar_account_100066325187762_c97ea7b4.jpg' WHERE id = 'src_personal_100066325187762'").run();
      }
      const allAccs = db.prepare('SELECT id, name FROM accounts').all();
      for (const acc of allAccs) {
        if (acc.name && hasEncodedHtmlEntities(acc.name)) {
          const cleanName = decodeHtmlEntities(acc.name).trim();
          if (cleanName && cleanName !== acc.name) {
            db.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(cleanName, acc.id);
            db.prepare('UPDATE inbox_sources SET display_name = ? WHERE id = ?').run(cleanName, 'src_personal_' + acc.id);
          }
        }
      }
      const allSources = db.prepare('SELECT id, display_name FROM inbox_sources WHERE display_name IS NOT NULL').all();
      for (const src of allSources) {
        if (src.display_name && hasEncodedHtmlEntities(src.display_name)) {
          const cleanDisplayName = decodeHtmlEntities(src.display_name).trim();
          if (cleanDisplayName && cleanDisplayName !== src.display_name) {
            db.prepare('UPDATE inbox_sources SET display_name = ? WHERE id = ?').run(cleanDisplayName, src.id);
          }
        }
      }
      setTimeout(() => {
        (async () => {
          for (const a of allAccs) {
            if (!loadSavedAccountCookies(a.id)) {
              await readCookiesFromProfileDiskAsync(a.id);
              await new Promise((r) => setTimeout(r, 250));
            }
          }
        })().catch(() => {});
      }, 4500);
    } catch (_) {}
  }

  const GENERIC_PAGE_NAME_REGEX = /^(?:facebook|messenger|trang|page|trang cá nhân|profile|hộp thư|inbox|bảng tin|feed|thông báo|notifications|cài đặt|settings|xem tất cả|see all|quản lý|manage|quản lý trang|trang của bạn|trang bạn quản lý|trang của tôi|tất cả trang|your pages|pages you manage|manage pages|my pages)$/i;

  function isGenericPageName(name) {
    if (!name || typeof name !== 'string') return false;
    const trimmed = name.trim();
    if (GENERIC_PAGE_NAME_REGEX.test(trimmed)) return true;
    if (/^page \d+$/i.test(trimmed)) return true;
    return false;
  }

  const SUSPICIOUS_PAGE_ID_REGEX = /^615[5-9]\d{10}$/;

  function isSuspiciousPageId(id) {
    return SUSPICIOUS_PAGE_ID_REGEX.test(String(id || '').trim());
  }

  function isOwnerSelfSourceName(name, accountName) {
    const n = (name || '').trim().toLowerCase();
    const a = (accountName || '').trim().toLowerCase();
    return !!n && !!a && n === a;
  }

  function getAccountName(accountId) {
    try {
      return db.prepare('SELECT name FROM accounts WHERE id = ?').get(String(accountId))?.name || '';
    } catch (_) {
      return '';
    }
  }

  return {
    pageConnectionKey,
    activePageSourcesForAccount,
    dispatchPageSidebarSync,
    markerOwnerUserId,
    deleteChromeProfileDir,
    sweepAbandonedPendingProfiles,
    startPendingProfileLifecycleWatchers,
    enterBackgroundAfterSyncWindow,
    scheduleNewAccountBootstrapSync,
    completeNewAccountBootstrapSync,
    saveAccountCookies,
    loadSavedAccountCookies,
    getAccountCookieMeta,
    getCookiesViaCdp,
    readCookiesFromProfileDisk,
    readCookiesFromProfileDiskAsync,
    requestExtensionCookies,
    wirePageSetupAutomation,
    ensureAccountNamesAndCookiesHealed,
    isGenericPageName,
    isSuspiciousPageId,
    isOwnerSelfSourceName,
    getAccountName,
  };
}

module.exports = { createAccountProfileHelpers };
