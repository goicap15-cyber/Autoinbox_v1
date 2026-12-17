const fs = require('fs');
const path = require('path');
const https = require('https');
const WebSocket = require('ws');
const { appendComposerDebugLog } = require('../../runtime/runtimeContext');
const { decodeHtmlEntities } = require('../../utils/htmlEntities');

function fetchUrlBufferWithCookies(targetUrl, cookieHeader, maxRedirects = 5) {
  return new Promise((resolve, reject) => {
    if (maxRedirects <= 0) return reject(new Error('Too many redirects'));
    const req = https.get(targetUrl, {
      timeout: 12000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, targetUrl).toString();
        return fetchUrlBufferWithCookies(nextUrl, cookieHeader, maxRedirects - 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', (c) => {
        total += c.length;
        if (total <= 6 * 1024 * 1024) chunks.push(c);
      });
      res.on('end', () => resolve({ buffer: Buffer.concat(chunks), contentType: res.headers['content-type'] || '' }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function parseFbOperatorProfileFromHtml(html, accountId) {
  const safeId = String(accountId || '').replace(/[^0-9]/g, '');
  if (!html || !safeId) return { name: '', avatar: '' };
  const decJson = (v) => {
    if (!v) return '';
    try { return JSON.parse(`"${v}"`); } catch (_) { return String(v || ''); }
  };
  const decHtml = (v) => decodeHtmlEntities(v);
  const badRe = /^(?:facebook|messenger|meta|meta business suite|trang cá nhân|profile|người dùng facebook|khách hàng|log in|đăng nhập|kjgvkj)$/i;
  let name = '';
  let avatar = '';
  const namePats = [
    new RegExp(`"CurrentUserInitialData",[\\s\\S]{0,120}?\\{[^{}]*?"ACCOUNT_ID":"${safeId}"[^{}]{0,600}?"NAME":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"CurrentUserInitialData",[\\s\\S]{0,120}?\\{[^{}]*?"NAME":"((?:\\\\.|[^"\\\\])*)"[^{}]{0,600}?"ACCOUNT_ID":"${safeId}"`),
    new RegExp(`"ACCOUNT_ID":"${safeId}"[^{}\\]\\[]{0,400}?"NAME":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"__typename":"User"[^{}]{0,180}?"id":"${safeId}"[^{}]{0,260}?"name":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"id":"${safeId}"[^{}]{0,180}?"__typename":"User"[^{}]{0,260}?"name":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"userID":"${safeId}"[^{}]{0,300}?"name":"((?:\\\\.|[^"\\\\])*)"`)
  ];
  for (const p of namePats) {
    const m = html.match(p);
    const c = decJson(m?.[1] || '').trim();
    if (c && c.length <= 100 && !badRe.test(c)) { name = c; break; }
  }
  if (!name) {
    const ogM = html.match(/<meta\s+property="og:title"\s+content="([^"]*)"/i) || html.match(/<meta\s+content="([^"]*)"\s+property="og:title"/i);
    const titleM = !ogM ? html.match(/<title[^>]*>([^<]+)<\/title>/i) : null;
    const c = ogM ? decHtml(ogM[1]).trim() : (titleM ? decHtml(titleM[1]).replace(/\s*[|\-–]\s*Facebook\s*$/i, '').replace(/^\(\d+\)\s*/, '').trim() : '');
    if (c && c.length <= 100 && !badRe.test(c)) name = c;
  }
  const avPats = [
    new RegExp(`"id":"${safeId}"[^{}]{0,700}?"profilePicLarge":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"id":"${safeId}"[^{}]{0,700}?"profile_picture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"id":"${safeId}"[^{}]{0,700}?"profilePicture":\\{"uri":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"ACCOUNT_ID":"${safeId}"[^{}\\]\\[]{0,800}?"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"`),
    new RegExp(`"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"[^{}\\]\\[]{0,500}?"ACCOUNT_ID":"${safeId}"`),
    new RegExp(`"USER_ID":"${safeId}"[^{}\\]\\[]{0,800}?"PROFILE_PICTURE_URI":"((?:\\\\.|[^"\\\\])*)"`)
  ];
  for (const p of avPats) {
    const m = html.match(p);
    const c = decJson(m?.[1] || '').trim();
    if (/^https?:\/\//i.test(c) && c.length <= 4096) { avatar = c; break; }
  }
  if (!avatar) {
    const ogImg = html.match(/<meta\s+property="og:image"\s+content="([^"]*)"/i) || html.match(/<meta\s+content="([^"]*)"\s+property="og:image"/i);
    const c = ogImg ? decHtml(ogImg[1]).trim() : '';
    if (/^https?:\/\//i.test(c) && !/fb_icon|rsrc\.php/i.test(c)) avatar = c;
  }
  return { name, avatar };
}

function createAccountSessionWsHandler(ctx) {
  const {
    db,
    io,
    APP_DATA_ROOT,
    KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE,
    processManager,
    dispatchStallWatchdog,
    InboxSourceService,
    InboxSyncScheduler,
    InitialMessageSweepService,
    saveAvatarFromBase64OrUrl,
    state,
    accountProfileHelpers,
  } = ctx;
  const {
    extensionConnections,
    disconnectGraceTimers,
    reloadedExtensionsInThisServerRun,
    backgroundAfterConnectRequests,
    backgroundAfterConnectTimers,
    pendingAccountOwners,
    completedPendingSetups,
    newAccountBootstrapSyncs,
    domReplaySuppressUntil,
    pendingCookieRequests,
    pendingDispatchProbes,
    cookieRefreshRequests,
    pageProfileFetchLastRequestedAt,
  } = state;
  const {
    markerOwnerUserId,
    saveAccountCookies,
    getCookiesViaCdp,
    readCookiesFromProfileDisk,
    scheduleNewAccountBootstrapSync,
  } = accountProfileHelpers;
  const ownProfileFetchLastRequestedAt = new Map();

  async function resolveOwnProfileViaExtensionCookies(accountId, wsClient) {
    const accId = String(accountId || '').trim();
    if (!accId || !wsClient || wsClient.readyState !== WebSocket.OPEN) return;
    try {
      const cur = db.prepare('SELECT name, avatar_url FROM accounts WHERE id = ?').get(accId);
      const needsName = !cur?.name || /^FB Account \(/i.test(cur.name) || cur.name === 'Kjgvkj';
      const needsAvatar = !cur?.avatar_url;
      if (!needsName && !needsAvatar) return;

      const reqId = `ownprof_${accId}_${Date.now()}`;
      const cookies = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingCookieRequests.delete(reqId);
          resolve([]);
        }, 8000);
        pendingCookieRequests.set(reqId, { resolve, timer });
        try {
          wsClient.send(JSON.stringify({ type: 'GET_FB_COOKIES', data: { request_id: reqId } }));
        } catch (_) {
          clearTimeout(timer);
          pendingCookieRequests.delete(reqId);
          resolve([]);
        }
      });
      if (!Array.isArray(cookies) || cookies.length === 0) return;
      const fbCookies = cookies.filter((c) => c && c.name && c.value && /facebook\.com$/i.test(String(c.domain || '').replace(/^\./, '')));
      if (!fbCookies.some((c) => c.name === 'c_user')) return;
      const cookieHeader = fbCookies.map((c) => `${c.name}=${c.value}`).join('; ');

      let resolvedName = '';
      let resolvedAvatarUrl = '';
      for (const probeUrl of [
        `https://www.facebook.com/profile.php?id=${encodeURIComponent(accId)}`,
        'https://www.facebook.com/messages/'
      ]) {
        try {
          const { buffer } = await fetchUrlBufferWithCookies(probeUrl, cookieHeader);
          const parsed = parseFbOperatorProfileFromHtml(buffer.toString('utf8'), accId);
          if (!resolvedName && parsed.name) resolvedName = parsed.name;
          if (!resolvedAvatarUrl && parsed.avatar) resolvedAvatarUrl = parsed.avatar;
          if (resolvedName && resolvedAvatarUrl) break;
        } catch (_) {}
      }

      const freshRow = db.prepare('SELECT name, avatar_url FROM accounts WHERE id = ?').get(accId);
      const stillNeedsName = !freshRow?.name || /^FB Account \(/i.test(freshRow.name) || freshRow.name === 'Kjgvkj';
      let finalName = (!stillNeedsName ? freshRow.name : null) || resolvedName || freshRow?.name || `FB Account (${accId})`;
      let finalAvatarUrl = freshRow?.avatar_url || null;

      if (!finalAvatarUrl && resolvedAvatarUrl) {
        let avatarDataInput = resolvedAvatarUrl;
        try {
          const imgRes = await fetchUrlBufferWithCookies(resolvedAvatarUrl, cookieHeader);
          const ct = String(imgRes.contentType || 'image/jpeg').split(';')[0].trim();
          if (/^image\//i.test(ct) && imgRes.buffer.length > 300) {
            avatarDataInput = `data:${ct};base64,${imgRes.buffer.toString('base64')}`;
          }
        } catch (_) {}
        const savedFile = await saveAvatarFromBase64OrUrl(avatarDataInput, `account_${accId}`);
        if (savedFile) finalAvatarUrl = `/api/avatars/${savedFile}`;
      }

      if (finalName !== freshRow?.name || finalAvatarUrl !== freshRow?.avatar_url) {
        db.prepare('UPDATE accounts SET name = ?, avatar_url = COALESCE(?, avatar_url) WHERE id = ?')
          .run(finalName, finalAvatarUrl, accId);
        db.prepare("UPDATE inbox_sources SET display_name = COALESCE(NULLIF(?, ''), display_name), avatar_url = COALESCE(?, avatar_url) WHERE id = ?")
          .run(finalName, finalAvatarUrl, 'src_personal_' + accId);
        io.emit('ACCOUNT_STATUS_CHANGED', { account_id: accId, status: 'ACTIVE', avatar_url: finalAvatarUrl, name: finalName });
        io.emit('INBOX_SOURCE_UPDATED', { id: 'src_personal_' + accId, source_type: 'personal_messenger', display_name: finalName, avatar_url: finalAvatarUrl });
        console.log(`[WS] ✅ Server tự khôi phục profile tài khoản FB ${accId}: name="${finalName}", has_avatar=${Boolean(finalAvatarUrl)}`);
      }
    } catch (err) {
      console.warn(`[WS] Server own-profile cookie fallback warning (${accId}):`, err.message);
    }
  }

  return async function handle(msg, ws) {
    switch (msg.type) {
        case 'HEARTBEAT':
          // WebSocket traffic keeps the Manifest V3 worker alive. Do not log
          // or trigger sync work for this lightweight liveness frame.
          ws.lastHeartbeatAt = Date.now();
          break;

        case 'FB_COOKIES': {
          const cookieReqId = String(msg.data?.request_id || '');
          const cookies = Array.isArray(msg.data?.cookies) ? msg.data.cookies : [];
          const cUser = cookies.find((c) => c && c.name === 'c_user')?.value || ws.accountId;
          if (cUser && cookies.length) {
            if (saveAccountCookies(cUser, cookies)) {
              io.emit('ACCOUNT_COOKIE_STATUS_CHANGED', {
                account_id: String(cUser),
                cookie_status: 'LIVE',
                reason: 'FB_COOKIES_SAVED',
              });
            }
          }
          const waiter = pendingCookieRequests.get(cookieReqId);
          if (waiter) {
            clearTimeout(waiter.timer);
            pendingCookieRequests.delete(cookieReqId);
            console.log(`[WS] 🍪 FB_COOKIES: nhận ${cookies.length} cookie cho yêu cầu ${cookieReqId.slice(0, 8)}…`);
            waiter.resolve(cookies);
          }
          break;
        }

        case 'COMMAND_PROBE_ACK': {
          // Phase C (2026-10-01): extension tra loi probe cua watchdog kenh
          // dispatch - kenh song 2 chieu, huy bo viec dong socket.
          const ackProbeId = String(msg.data?.probe_id || '');
          const ackProbe = pendingDispatchProbes.get(ackProbeId);
          if (ackProbe) {
            clearTimeout(ackProbe.timer);
            pendingDispatchProbes.delete(ackProbeId);
            dispatchStallWatchdog.noteProbeAck(ackProbe.account_id);
            console.log(`[WS] COMMAND_PROBE_ACK account=${ackProbe.account_id} probe=${ackProbeId} - dispatch channel alive`);
          }
          break;
        }

        case 'REGISTER_ACCOUNT': {
          const { account_id, name, pending_key, avatar_url } = msg.data;
          // Facebook sets c_user=0 as a placeholder while a page is mid-login;
          // extension-side already guards this (content.js sanitizeUserId), but
          // reject it here too so a stale/unpatched extension can never create
          // a bogus "FB Account (0)" row.
          if (!account_id || String(account_id).trim() === '0') {
            console.warn(`[WS] Bỏ qua REGISTER_ACCOUNT với account_id không hợp lệ: ${JSON.stringify(account_id)}`);
            break;
          }
          let ownerUserId = pending_key ? pendingAccountOwners.get(String(pending_key)) : null;
          if (pending_key && !ownerUserId) ownerUserId = markerOwnerUserId(pending_key);
          // Set when a removed account is re-added during an active add-account
          // session: the Chrome hosting this extension actually lives in that
          // pending profile, so registration must adopt it (see profileDir
          // resolution and post-insert cleanup below).
          let readdPendingKey = null;
          const removedAccount = db.prepare(
            'SELECT account_id FROM removed_accounts WHERE account_id = ?'
          ).get(String(account_id));
          if (removedAccount && !pending_key) {
            const activePendingKey = [...processManager.processes.entries()]
              .find(([key, proc]) => key.startsWith('pending_') && proc?.status === 'RUNNING')?.[0];
            if (activePendingKey) {
              // The operator deleted this account and is adding it back right
              // now. The fresh setup Chrome registers as soon as it sees the
              // login cookie - its storage may not carry the pending-key
              // capture (redirect timing), so this REGISTER arrives without
              // one. Rejecting here closed the socket and looped forever
              // while the UI waited on "Đang chờ đăng nhập Facebook..."
              // (reproduced 2026-09-17). Adopt the session instead: re-add
              // with the session owner and its pending profile dir.
              db.prepare('DELETE FROM removed_accounts WHERE account_id = ?').run(String(account_id));
              ownerUserId = pendingAccountOwners.get(activePendingKey) || markerOwnerUserId(activePendingKey) || ownerUserId;
              readdPendingKey = activePendingKey;
              console.log(`[WS] REGISTER_ACCOUNT: nhận lại tài khoản đã xóa ${account_id} trong phiên thêm mới ${activePendingKey}`);
            } else {
              console.warn(`[WS] Từ chối stale REGISTER_ACCOUNT của tài khoản đã xóa: ${account_id}`);
              ws.close(1000, 'ACCOUNT_REMOVED');
              break;
            }
          } else if (!pending_key && !processManager.processes.has(String(account_id))) {
            const activePendingKey = [...processManager.processes.entries()]
              .find(([key, proc]) => key.startsWith('pending_') && proc?.status === 'RUNNING')?.[0];
            if (activePendingKey) {
              ownerUserId = pendingAccountOwners.get(activePendingKey) || markerOwnerUserId(activePendingKey) || ownerUserId;
              readdPendingKey = activePendingKey;
              console.log(`[WS] REGISTER_ACCOUNT: tự động gắn tài khoản ${account_id} vào phiên thêm mới đang mở ${activePendingKey}`);
            }
          }
          if (pending_key) {
            db.prepare('DELETE FROM removed_accounts WHERE account_id = ?').run(String(account_id));
          }
          ws.lastRegisterAt = Date.now();
          const effectivePendingKey = pending_key || readdPendingKey || null;
          const previousExtension = extensionConnections.get(account_id);
          const isSameConnection = previousExtension === ws;
          // 2026-10-01 (Phase A - ke hoach ws-socket-adoption): LUON nhan socket
          // moi nhat. Truoc day socket moi bi tu choi khi socket cu van "OPEN"
          // phia server - nhung socket cu co the la zombie half-open sau khi
          // Chrome bi kill trong force-reload: close event khong bao gio den thi
          // readyState van OPEN mai -> server giu socket ma, ban
          // SYNC_THREAD_MESSAGES vao cho khong (reproduce 2026-10-01: 252
          // DISPATCHED / 0 THREAD_MESSAGES_SYNCED / SW console khong thay mot
          // log xu ly sync nao trong khi chieu nguoc van chay binh thuong).
          // Extension ngay nay chi co DUNG MOT WebSocket cho ca ca nhan + page
          // (page danh dau qua PAGE_CONTEXT_READY tren cung socket) nen khong
          // con kich ban nao can giu socket cu. Close cua socket cu den tre
          // cung khong xoa nham socket moi - close-handler co guard
          // `extensionConnections.get(ws.accountId) !== ws` (return som).
          if (previousExtension && previousExtension !== ws) {
            if (previousExtension.readyState === WebSocket.OPEN) {
              console.log(`[WS] REGISTER account=${account_id} socket replaced (previous still OPEN - zombie/superseded)`);
            } else {
              console.log(`[WS] REGISTER account=${account_id} socket replaced (previous was ${previousExtension.readyState})`);
            }
            try { previousExtension.close(1000, 'SUPERSEDED_CONNECTION'); } catch (_) {}
          }
          extensionConnections.set(String(account_id), ws);
          if (!isSameConnection && ws.readyState === WebSocket.OPEN) {
            const accIdStr = String(account_id);
            const harvestAndSave = async () => {
              try {
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: 'GET_FB_COOKIES', data: { request_id: 'auto_' + Date.now() } }));
                }
                const cdpCookies = typeof getCookiesViaCdp === 'function' ? await getCookiesViaCdp(accIdStr) : null;
                if (!cdpCookies && typeof readCookiesFromProfileDisk === 'function') {
                  readCookiesFromProfileDisk(accIdStr);
                }
                io.emit('ACCOUNT_COOKIE_STATUS_CHANGED', {
                  account_id: accIdStr,
                  cookie_status: 'LIVE',
                  reason: 'REGISTER_ACCOUNT_COOKIE_SAVED',
                });
                if (cookieRefreshRequests && cookieRefreshRequests.has(accIdStr)) {
                  cookieRefreshRequests.delete(accIdStr);
                  setTimeout(async () => {
                    const hideRes = await processManager.hideAccountProcess(accIdStr);
                    if (hideRes?.success) {
                      io.emit('ACCOUNT_DISPLAY_CHANGED', {
                        account_id: accIdStr,
                        chrome_display_mode: 'BACKGROUND',
                        is_chrome_running: true,
                      });
                    }
                  }, 1500);
                }
              } catch (_) {}
            };
            setTimeout(harvestAndSave, 800);
            setTimeout(harvestAndSave, 4000);
          }
          const existingDisconnectTimer = disconnectGraceTimers.get(String(account_id));
          if (existingDisconnectTimer) {
            clearTimeout(existingDisconnectTimer);
            disconnectGraceTimers.delete(String(account_id));
          }
          ws.lastHeartbeatAt = Date.now();
          // Phase C (2026-10-01): socket moi = kenh tin cay moi, reset watchdog.
          dispatchStallWatchdog.noteRegistered(String(account_id));
          // A pending account is still inside Facebook's interactive login /
          // encrypted-history PIN setup. Do not start background sidebar
          // polling until the operator finishes setup and reconnects it as an
          // existing account (REGISTER_ACCOUNT without pending_key).
          if (!isSameConnection || !InboxSyncScheduler.accounts.has(String(account_id))) {
            InboxSyncScheduler.registerAccount(account_id);
          }
          if (effectivePendingKey) {
            newAccountBootstrapSyncs.set(String(account_id), { awaitingSetup: true, attempt: 0, timer: null });
          }
          // Only arm the replay-suppression window on a genuinely NEW socket.
          // Content scripts re-extract tokens (with rotating avatar CDN query
          // params) and re-register every few seconds on the SAME connection;
          // resetting the window each time kept the suppress gate permanently
          // active, silently eating outgoing confirmation echoes (measured
          // 2026-09-30: REGISTER_ACCOUNT every ~3s, 3000+ in one session).
          if (!isSameConnection) domReplaySuppressUntil.set(account_id, Date.now() + 8000);
          ws.accountId = account_id;

          // profileDir: use pending_key path (new account setup), or keep existing from DB,
          // or fallback to data/profiles/{account_id}.
          let profileDir = null;
          if (pending_key) {
            // New account just logged in via pending Chrome session
            profileDir = path.join(APP_DATA_ROOT, 'profiles', pending_key);
            if (processManager.processes.has(pending_key)) {
              const procData = processManager.processes.get(pending_key);
              processManager.promotePendingProcess(pending_key, account_id);
              profileDir = procData.profileDir || profileDir;
            }
          } else if (readdPendingKey) {
            // Re-add during an active session: same pending-Chrome adoption,
            // without the pending-key capture in the extension's storage.
            profileDir = path.join(APP_DATA_ROOT, 'profiles', readdPendingKey);
            if (processManager.processes.has(readdPendingKey)) {
              const procData = processManager.processes.get(readdPendingKey);
              processManager.promotePendingProcess(readdPendingKey, account_id);
              profileDir = procData.profileDir || profileDir;
            }
          } else {
            // Reconnect of an existing account - preserve whatever profile_dir is already in DB.
            // Only fall back to the default path if account is truly new (not in DB yet).
            const existingAcc = db.prepare('SELECT profile_dir FROM accounts WHERE id = ?').get(account_id);
            profileDir = existingAcc?.profile_dir || `data/profiles/${account_id}`;
          }

          const existingAccRow = db.prepare('SELECT name, avatar_url FROM accounts WHERE id = ?').get(account_id);
          const existingCleanName = existingAccRow?.name ? decodeHtmlEntities(existingAccRow.name).trim() : '';
          const existingHasRealName = Boolean(
            existingCleanName
            && !/^FB Account \(/i.test(existingCleanName)
            && existingCleanName !== 'Kjgvkj'
          );
          const trimmedIncomingName = typeof name === 'string' ? decodeHtmlEntities(name).trim() : '';
          const isGenericPlaceholderName = !trimmedIncomingName
            || /^FB Account \(/i.test(trimmedIncomingName)
            || /^(?:facebook|messenger|meta|meta business suite|trang cá nhân|profile|người dùng facebook|khách hàng|log in|đăng nhập|kjgvkj)$/i.test(trimmedIncomingName);
          const isSwitchedPageDisplayName = Boolean(
            trimmedIncomingName
            && msg.data?.is_operator_profile !== true
            && db.prepare("SELECT 1 FROM inbox_sources WHERE source_type = 'page_messenger' AND LOWER(display_name) = LOWER(?) LIMIT 1").get(trimmedIncomingName)
          );
          const isDisqualifiedName = isGenericPlaceholderName || isSwitchedPageDisplayName;
          const allowNameOverwrite = !existingHasRealName || msg.data?.is_operator_profile === true;
          const safeIncomingName = (!isDisqualifiedName && allowNameOverwrite) ? trimmedIncomingName : null;
          const accName = safeIncomingName || (existingHasRealName ? existingCleanName : `FB Account (${account_id})`);
          let accountAvatarFilename = existingAccRow?.avatar_url || null;
          const allowAvatarOverwrite = !accountAvatarFilename || msg.data?.is_operator_profile === true || !existingHasRealName;
          if (
            allowAvatarOverwrite
            && !isSwitchedPageDisplayName
            && typeof avatar_url === 'string'
            && (avatar_url.startsWith('http') || avatar_url.startsWith('data:image/'))
          ) {
            const cachedAccountAvatar = await saveAvatarFromBase64OrUrl(avatar_url, `account_${account_id}`);
            if (cachedAccountAvatar) accountAvatarFilename = `/api/avatars/${cachedAccountAvatar}`;
          }

          db.prepare(`
            INSERT INTO accounts (id, name, profile_dir, status, owner_user_id, company_id, avatar_url)
            VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
              name = COALESCE(excluded.name, accounts.name),
              profile_dir = CASE
                WHEN excluded.profile_dir LIKE '%/pending_%' OR excluded.profile_dir LIKE '%\pending_%' THEN excluded.profile_dir
                ELSE COALESCE(accounts.profile_dir, excluded.profile_dir)
              END,
              status = 'ACTIVE',
              owner_user_id = COALESCE(excluded.owner_user_id, accounts.owner_user_id),
              company_id = COALESCE(excluded.company_id, accounts.company_id),
              avatar_url = COALESCE(excluded.avatar_url, accounts.avatar_url),
              last_broadcast_date = DATE('now')
          `).run(account_id, accName, profileDir, ownerUserId || null,
            ownerUserId ? db.prepare('SELECT company_id FROM users WHERE id=?').get(ownerUserId)?.company_id || ownerUserId : null,
            accountAvatarFilename);
          // Hội thoại page bị rời account (account cũ là chủ duy nhất đã xóa) —
          // gắn lại ngay khi account đăng nhập lại nếu page đã có chủ là account này.
          try {
            const reattached = db.prepare(`
              UPDATE threads SET account_id = ?
              WHERE account_id IS NULL AND source_id IN (
                SELECT id FROM inbox_sources WHERE owner_account_id = ?
              )
            `).run(account_id, account_id).changes;
            if (reattached > 0) {
              console.log(`[WS] 🔗 Gắn lại ${reattached} hội thoại page về account ${account_id}`);
            }
          } catch (reattachErr) {
            console.warn('[WS] Lỗi khi gắn lại hội thoại page:', reattachErr.message);
          }
          if (pending_key || readdPendingKey) {
            const setupKey = String(pending_key || readdPendingKey);
            completedPendingSetups.set(setupKey, { account_id: String(account_id), completed_at: Date.now() });
            pendingAccountOwners.delete(setupKey);
            try {
              fs.unlinkSync(path.join(APP_DATA_ROOT, 'profiles', setupKey, '.crm-pending-owner.json'));
            } catch (_) {}
          }

          console.log(`[WS] REGISTER_ACCOUNT thành công: account_id=${account_id}, profile_dir=${profileDir}`);
          try {
            InboxSourceService.createPersonalSource(account_id, accName, db);
          } catch (_) {}
          // Nguon personal hien ten + avatar that cua tai khoan (thay "FB Account (<id>)").
          try {
            db.prepare("UPDATE inbox_sources SET display_name = COALESCE(NULLIF(?, ''), display_name), avatar_url = COALESCE(?, avatar_url) WHERE id = ?")
              .run(accName, accountAvatarFilename, 'src_personal_' + account_id);
          } catch (_) {}
          io.emit('ACCOUNT_STATUS_CHANGED', { account_id, status: 'ACTIVE', avatar_url: accountAvatarFilename, pending_key: pending_key || readdPendingKey || null, name: accName });
          io.emit('INBOX_SOURCE_ADDED', { id: 'src_personal_' + account_id, source_type: 'personal_messenger', display_name: accName, avatar_url: accountAvatarFilename });
          io.emit('INBOX_SOURCE_UPDATED', { id: 'src_personal_' + account_id, source_type: 'personal_messenger', display_name: accName, avatar_url: accountAvatarFilename });
          io.emit('EXTENSION_CONNECTION_CHANGED', { account_id, is_connected: true });

          const backgroundRequestedAt = backgroundAfterConnectRequests.get(String(account_id));
          const backgroundRequestIsFresh = Number.isFinite(backgroundRequestedAt)
            && Date.now() - backgroundRequestedAt < 120000;
          if (!effectivePendingKey && backgroundRequestIsFresh && !KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE) {
            backgroundAfterConnectRequests.delete(String(account_id));
            if (backgroundAfterConnectTimers.has(String(account_id))) {
              clearTimeout(backgroundAfterConnectTimers.get(String(account_id)));
              backgroundAfterConnectTimers.delete(String(account_id));
            }
            const hideResult = await processManager.hideAccountProcess(account_id);
            if (hideResult?.success) {
              io.emit('ACCOUNT_DISPLAY_CHANGED', {
                account_id: String(account_id),
                chrome_display_mode: 'BACKGROUND',
                is_chrome_running: true
              });
            }
            console.log(`[BACKGROUND_SYNC] account=${account_id} hidden_immediately=true success=${!!hideResult?.success}`);
          }

          // Gửi ACK về Extension xác nhận đăng ký thành công
          if (ws.readyState === WebSocket.OPEN) {
            if (false && !effectivePendingKey && !reloadedExtensionsInThisServerRun.has(String(account_id))) {
              reloadedExtensionsInThisServerRun.add(String(account_id));
              if (!processManager.wasLaunchedByThisRun(account_id)) {
                console.log(`[WS] Yêu cầu Chrome đang chạy sẵn (account=${account_id}) reload extension bản mới nhất...`);
                ws.send(JSON.stringify({ type: 'RELOAD_EXTENSION', data: { reason: 'server_boot_sync_extension' } }));
                break;
              }
            }
            const AccountServiceForWarmup = ctx.AccountService || require('../../services/AccountService');
            const isFreshLoginWarmup = Boolean(effectivePendingKey)
              || !AccountServiceForWarmup.hasCompletedInitialPersonalSync(account_id, db);
            const postLoginWarmupMs = (process.env.FB_CRM_DISABLE_POST_LOGIN_WARMUP === '1' || !isFreshLoginWarmup)
              ? 0
              : (45000 + Math.floor(Math.random() * 15000));
            ws.send(JSON.stringify({
              type: 'REGISTER_ACCOUNT_ACK',
              data: { account_id, status: 'SUCCESS', pending_key: effectivePendingKey, warmup_ms: postLoginWarmupMs }
            }));
            if (postLoginWarmupMs > 0 && io) {
              console.log(`[WS] 🛡️ Tài khoản mới ${account_id}: bật warm-up an toàn ${Math.round(postLoginWarmupMs / 1000)}s để giảm checkpoint.`);
              io.emit('ACCOUNT_WARMUP_STATUS', {
                account_id: String(account_id),
                warmup_ms: postLoginWarmupMs,
                warmup_until: Date.now() + postLoginWarmupMs
              });
            }
            if (/^FB Account \(/i.test(String(accName || '')) || !accountAvatarFilename) {
              const nowOwnTs = Date.now();
              if (nowOwnTs - (ownProfileFetchLastRequestedAt.get(String(account_id)) || 0) > 45000) {
                ownProfileFetchLastRequestedAt.set(String(account_id), nowOwnTs);
                ws.send(JSON.stringify({
                  type: 'FETCH_OWN_PROFILE',
                  data: { account_id: String(account_id) }
                }));
                setTimeout(() => {
                  resolveOwnProfileViaExtensionCookies(account_id, ws).catch(() => {});
                }, 2500);
              }
            }
            const AccountService = ctx.AccountService || require('../../services/AccountService');
            const bootstrapState = newAccountBootstrapSyncs.get(String(account_id));
            if (effectivePendingKey) {
              AccountService.clearInitialPersonalSyncState(account_id, db);
              scheduleNewAccountBootstrapSync(account_id);
            } else if (bootstrapState?.awaitingSetup) {
              newAccountBootstrapSyncs.delete(String(account_id));
              scheduleNewAccountBootstrapSync(account_id);
            } else if (!isSameConnection && !AccountService.hasCompletedInitialPersonalSync(account_id, db)) {
              AccountService.clearInitialPersonalSyncState(account_id, db);
              scheduleNewAccountBootstrapSync(account_id);
              const syncRes = InboxSyncScheduler.startSyncWindow(account_id, 1800000);
              if (syncRes?.enabled) {
                io.emit('SIDEBAR_SYNC_WINDOW_STATE', { enabled: true, expires_at: syncRes.expires_at });
                io.emit('FACEBOOK_SYNC_STATUS', { account_id: String(account_id), status: 'running', count: 0 });
              }
            }
          }

          // Giao viec lay profile cho cac Page con ten generic / chua co
          // avatar - extension se mo tab profile Page va tra ket qua qua
          // UPDATE_PAGE_PROFILE. Cooldown 30 phut/page: khong mo lai tab
          // profile moi lan extension reconnect (moi lan reconnect truoc day
          // sinh them ca loat tab cho cung cac Page khong bao gio resolve).
          try {
            const pagesNeedProfile = db.prepare(`
              SELECT external_id FROM inbox_sources
              WHERE source_type = 'page_messenger' AND owner_account_id = ?
                AND (avatar_url IS NULL OR display_name = 'Page ' || external_id)
                AND external_id NOT GLOB '615[5-9]??????????'
            `).all(String(account_id));
            const now = Date.now();
            const pageIds = pagesNeedProfile.map((r) => String(r.external_id)).filter((id) => /^\d+$/.test(id))
              .filter((id) => now - (pageProfileFetchLastRequestedAt.get(id) || 0) > 30 * 60 * 1000);
            if (pageIds.length && ws.readyState === WebSocket.OPEN) {
              for (const id of pageIds) pageProfileFetchLastRequestedAt.set(id, now);
              ws.send(JSON.stringify({ type: 'FETCH_PAGE_PROFILES', data: { page_ids: pageIds } }));
              console.log(`[PAGE_SOURCE] Giao lay profile cho ${pageIds.length} Page:`, pageIds.join(','));
            }
          } catch (_) {}

          // InboxSyncScheduler.registerAccount() already starts the lightweight
          // background inbox loop. Do not dispatch a second full SYNC_THREADS
          // crawl here: it competes with realtime receive and manual sends.
          if (process.env.FB_CRM_DISABLE_INITIAL_SWEEP !== '1') {
            const AccountServiceForSweep = ctx.AccountService || require('../../services/AccountService');
            if (!AccountServiceForSweep.hasCompletedInitialPersonalSync(account_id, db)) {
              const sweepDelayMs = (typeof postLoginWarmupMs === 'number' && postLoginWarmupMs > 0)
                ? (postLoginWarmupMs + 2000)
                : 1500;
              setTimeout(() => InitialMessageSweepService.start(account_id), sweepDelayMs);
            }
          }
          break;
        }

        case 'CONTENT_DEBUG': {
          // Temporary diagnostic sink for spec 040 T020 - page_content.js's
          // raw <img> inspection for a text+image message that didn't match
          // as media, relayed here since the extension's own console isn't
          // reachable during live debugging. Remove once T020 is closed.
          try {
            appendComposerDebugLog({ at: new Date().toISOString(), source: 'CONTENT_DEBUG', ...msg.data });
          } catch (error) {
            console.error('[CONTENT_DEBUG] Ghi log thất bại:', error.message);
          }
          break;
        }

        case 'PAGE_SCROLLER_DEBUG': {
          const d = msg.data || {};
          if (d.stage === 'SCROLLER_FOUND') {
            console.log(`[PageScroller] 🎯 Đã tìm thấy khung chat Page: thread=${d.thread_id} | class="${d.class_name}" | height=${d.client_height}px / scrollHeight=${d.scroll_height}px | scrollTop ban đầu=${d.scroll_top}px`);
          } else if (d.stage === 'SCROLLED_TO_TOP') {
            console.log(`[PageScroller] 📜 Vòng ${d.round}: Đã cuộn dứt khoát lên đỉnh (0px) | scrollTop từ ${d.before_top}px -> ${d.after_top}px | scrollHeight=${d.scroll_height}px`);
          } else if (d.stage === 'DOM_SETTLED') {
            console.log(`[PageScroller] 🔄 Vòng ${d.round}: Facebook DOM settled | has_growth=${d.has_growth} | nạp thêm ${d.new_messages_count} tin mới | tổng tích lũy: ${d.total_accumulated} tin`);
          } else if (d.stage === 'SCROLLER_NOT_FOUND') {
            console.warn(`[PageScroller] ⚠️ Không tìm thấy khung cuộn tin nhắn hợp lệ trên trang Facebook cho thread=${d.thread_id}`);
          } else if (d.stage === 'TAB_DISCONNECTED') {
            console.warn(`[PageScroller] ⚠️ Tab Facebook bị mất kết nối (cần F5 lại tab Facebook): ${d.error}`);
          }
          break;
        }

        case 'COMPOSER_DEBUG': {
          // Temporary diagnostic sink for spec 040 T020 - the extension's
          // service worker console isn't reachable during live debugging, so
          // typeAndSubmitComposer relays its composer/send-button selection
          // here instead. Appended as one JSON line per event; remove once
          // T020 is confirmed fixed by a live send.
          try {
            appendComposerDebugLog({ at: new Date().toISOString(), ...msg.data });
          } catch (error) {
            console.error('[COMPOSER_DEBUG] Ghi log thất bại:', error.message);
          }
          break;
        }

        case 'CHECKPOINT_DETECTED': {
          const { account_id } = msg.data;
          db.prepare("UPDATE accounts SET status='CHECKPOINT', cookie_status='DIE' WHERE id=?").run(account_id);
          const cpRow = db.prepare('SELECT id, name, avatar_url FROM accounts WHERE id = ?').get(account_id);
          const unhideRes = await processManager.unhideWindow(account_id);
          if (unhideRes?.success) {
            io.emit('ACCOUNT_DISPLAY_CHANGED', {
              account_id: String(account_id),
              chrome_display_mode: 'VISIBLE',
              is_chrome_running: true
            });
          }
          io.emit('ACCOUNT_STATUS_CHANGED', { account_id, status: 'CHECKPOINT', cookie_status: 'DIE' });
          io.emit('ACCOUNT_SESSION_LOGGED_OUT', {
            account_id: String(account_id),
            account_name: cpRow?.name || String(account_id),
            avatar_url: cpRow?.avatar_url || null,
            reason: 'checkpoint',
            detected_at: Date.now()
          });
          break;
        }

        case 'ACCOUNT_LOGGED_OUT': {
          const targetAccountId = String(msg.data?.account_id || ws.accountId || '').trim();
          if (!targetAccountId) break;
          const reason = String(msg.data?.reason || 'logged_out');
          const nextStatus = reason === 'checkpoint' ? 'CHECKPOINT' : 'DISCONNECTED';
          const accRow = db.prepare('SELECT id, name, avatar_url FROM accounts WHERE id = ?').get(targetAccountId);
          try {
            db.prepare('UPDATE accounts SET status = ?, cookie_status = ? WHERE id = ?')
              .run(nextStatus, 'DIE', targetAccountId);
          } catch (_) {
            db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(nextStatus, targetAccountId);
          }
          console.warn(`[WS] 🚨 Tài khoản Facebook ${targetAccountId} (${accRow?.name || 'unknown'}) đã bị đăng xuất (${reason}) -> ${nextStatus}`);
          io.emit('ACCOUNT_STATUS_CHANGED', {
            account_id: targetAccountId,
            status: nextStatus,
            cookie_status: 'DIE',
            reason
          });
          io.emit('ACCOUNT_COOKIE_STATUS_CHANGED', {
            account_id: targetAccountId,
            cookie_status: 'DIE'
          });
          io.emit('ACCOUNT_SESSION_LOGGED_OUT', {
            account_id: targetAccountId,
            account_name: accRow?.name || targetAccountId,
            avatar_url: accRow?.avatar_url || null,
            reason,
            detected_at: Number(msg.data?.detected_at) || Date.now()
          });
          break;
        }

        case 'E2EE_PIN_STATUS': {
          const targetAccountId = String(msg.data?.account_id || ws.accountId || '').trim();
          if (!targetAccountId) break;
          const pinRequired = Boolean(msg.data?.pin_required);
          const reason = msg.data?.reason ? String(msg.data.reason) : null;
          const {
            getAccountPinRuntimeStatus,
            setAccountPinRuntimeStatus,
            getAccountMessengerPin,
          } = require('../../utils/accountPinGate');
          const prevStatus = getAccountPinRuntimeStatus(targetAccountId);
          const status = setAccountPinRuntimeStatus(targetAccountId, { pinRequired, reason });
          console.log(`[WS] 🔐 E2EE_PIN_STATUS account=${targetAccountId} pin_required=${status.pinRequired} reason=${status.reason || 'none'}`);
          io.emit('ACCOUNT_PIN_STATUS_UPDATED', {
            account_id: targetAccountId,
            e2ee_pin_required: status.pinRequired,
            e2ee_pin_reason: status.reason,
          });
          if (prevStatus.pinRequired && !status.pinRequired && process.env.FB_CRM_DISABLE_INITIAL_SWEEP !== '1') {
            try {
              const InitialMessageSweepService = require('../../services/InitialMessageSweepService');
              InitialMessageSweepService.start(targetAccountId);
            } catch (_) {}
          }
          if (status.pinRequired && status.reason !== 'invalid_pin' && ws.readyState === WebSocket.OPEN) {
            const savedPin = getAccountMessengerPin(db, targetAccountId);
            if (savedPin) {
              try {
                ws.send(JSON.stringify({ type: 'SET_MESSENGER_PIN', data: { account_id: targetAccountId, pin: savedPin } }));
              } catch (_) {}
            }
          }
          break;
        }

        case 'DISCOVERY_SYNC_DIAGNOSTIC': {
          const diagnostic = msg.data || {};
          console.log(`[DISCOVERY_DIAG] account=${diagnostic.account_id || ws.accountId || 'unknown'} stage=${diagnostic.stage || 'unknown'} data=${JSON.stringify(diagnostic)}`);
          break;
        }

        case 'PAGE_URL_DEBUG': {
          // (Phase 0 debug) Kênh 2: cặp asset_id/mailbox_id thực tế trên URL
          // tab Business Suite - ghi thẳng vào discovery-debug.log.
          try {
            fs.appendFileSync(path.join(APP_DATA_ROOT, 'discovery-debug.log'), JSON.stringify({ at: new Date().toISOString(), tag: 'PAGE_URL_DEBUG', account_id: String(msg.data?.account_id || ws.accountId || ''), asset_id: String(msg.data?.asset_id || ''), mailbox_id: String(msg.data?.mailbox_id || ''), title: String(msg.data?.title || '').slice(0, 90), url: String(msg.data?.url || '').slice(0, 300) }) + '\n');
          } catch (_) {}
          break;
        }

        case 'BS_DOM_DEBUG': {
          try {
            const entry = msg.data || {};
            const prefix = `[BS_DOM_DEBUG][${entry.stage || 'INFO'}]`;
            console.log(`${prefix} ${entry.message || ''}`, entry.details ? JSON.stringify(entry.details) : '');
            fs.appendFileSync(path.join(APP_DATA_ROOT, 'business-suite-debug.log'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
          } catch (_) {}
          break;
        }
      default:
        return false;
    }
    return true;
  };
}

module.exports = { createAccountSessionWsHandler };
