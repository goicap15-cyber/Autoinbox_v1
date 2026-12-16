const WebSocket = require('ws');
const { syncDebug } = require('../runtime/runtimeContext');
const { createAccountSessionWsHandler } = require('./handlers/accountSession.ws');
const { createOutboundQueueWsHandler } = require('./handlers/outboundQueue.ws');
const { createCallEventsWsHandler } = require('./handlers/callEvents.ws');
const { createPageDomSyncWsHandler } = require('./handlers/pageDomSync.ws');
const { createPersonalInboxSyncWsHandler } = require('./handlers/personalInboxSync.ws');

function registerExtensionGateway(ctx) {
  const {
    server,
    wss,
    db,
    io,
    processManager,
    InboxSyncScheduler,
    state,
  } = ctx;

  const {
    extensionConnections,
    pageExtensionConnections,
    disconnectGraceTimers,
    domReplaySuppressUntil,
  } = state;

  const handlers = [
    createAccountSessionWsHandler(ctx),
    createOutboundQueueWsHandler(ctx),
    createCallEventsWsHandler(ctx),
    createPageDomSyncWsHandler(ctx),
    createPersonalInboxSyncWsHandler(ctx),
  ];

  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url, `http://${request.headers.host}`).pathname;

    if (pathname.startsWith('/socket.io')) {
      return;
    }

    if (pathname === '/extension' || pathname === '/') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  });

  wss.on('connection', (ws, req) => {
    console.log('[WS] Extension connected from:', req.socket.remoteAddress);
    ws.lastHeartbeatAt = Date.now();

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        const noisyWsTypes = new Set(['HEARTBEAT', 'CONTENT_DEBUG', 'THREAD_SEEN']);
        if (process.env.FB_CRM_VERBOSE_WS === '1' || !noisyWsTypes.has(msg.type)) {
          console.log('[WS] 📨 Nhận message:', msg.type, '| WS ID:', req.socket.remoteAddress);
        }

        for (const handle of handlers) {
          if (await handle(msg, ws)) {
            break;
          }
        }
      } catch (err) {
        console.error('[WS] Error:', err.message);
        syncDebug('WS_HANDLER_ERROR', {
          account: ws.accountId || null,
          error: String(err?.message || err),
          stack: String(err?.stack || '').split('\n').slice(0, 4).join(' | '),
        });
      }
    });

    ws.on('close', () => {
      for (const key of ws.pageConnectionKeys || []) {
        if (pageExtensionConnections.get(key) === ws) pageExtensionConnections.delete(key);
      }
      if (ws.accountId) {
        // REGISTER_ACCOUNT replaces an older socket before asking that old
        // socket to close. Its delayed close event must not delete the newer,
        // healthy connection that is already stored for the same account.
        if (extensionConnections.get(ws.accountId) !== ws) return;
        extensionConnections.delete(ws.accountId);
        InboxSyncScheduler.unregisterAccount(ws.accountId);
        domReplaySuppressUntil.delete(ws.accountId);
        const closingAccountId = String(ws.accountId);
        if (processManager.isShuttingDownAll) {
          return;
        }
        const existingTimer = disconnectGraceTimers.get(closingAccountId);
        if (existingTimer) clearTimeout(existingTimer);
        const graceMs = processManager.getStatus(closingAccountId) === 'RUNNING' ? 15000 : 3000;
        const timer = setTimeout(async () => {
          disconnectGraceTimers.delete(closingAccountId);
          if (processManager.isShuttingDownAll) return;
          const currentWs = extensionConnections.get(closingAccountId);
          if (currentWs && currentWs.readyState === WebSocket.OPEN) return;

          const AccountCookieSessionService = require('../services/AccountCookieSessionService');
          const accRow = db.prepare('SELECT id, name, profile_dir FROM accounts WHERE id = ?').get(closingAccountId);
          const isChromeRunning = processManager.getStatus(closingAccountId) === 'RUNNING';
          let cookieDieDetected = false;
          let browserVerifiedLive = false;
          let isCheckpoint = false;
          let dieReason = 'FB_DISCONNECTED';

          if (isChromeRunning) {
            const attached = processManager.getAttachedBrowser(closingAccountId);
            if (attached) {
              try {
                // Đánh thức MV3 worker nếu chỉ là ngủ tạm thời
                const worker = await processManager.findCrmExtensionWorker(attached, 3000);
                if (worker) {
                  await worker.evaluate(() => {
                    try { if (typeof connectWebSocket === 'function') connectWebSocket(); } catch (_) {}
                  }).catch(() => {});
                  await new Promise((r) => setTimeout(r, 2500));
                  const reconnectedWs = extensionConnections.get(closingAccountId);
                  if (reconnectedWs && reconnectedWs.readyState === WebSocket.OPEN) return;
                }
                const pages = await attached.pages().catch(() => []);
                const page = pages.find((p) => /facebook\.com|messenger\.com/i.test(String(p.url() || ''))) || pages[0];
                if (page) {
                  const check = await AccountCookieSessionService.verifyBrowserSessionAndHarvestCookies(
                    attached,
                    page,
                    db,
                    closingAccountId,
                    {
                      allowCredentialRelogin: true,
                      processManager,
                      io,
                      wasStartedHidden: processManager.getDisplayMode(closingAccountId) === 'BACKGROUND',
                    }
                  );
                  if (check.live) {
                    browserVerifiedLive = true;
                  } else {
                    cookieDieDetected = true;
                    isCheckpoint = Boolean(check.isCheckpoint);
                    dieReason = check.reason || 'COOKIE_EXPIRED';
                  }
                }
              } catch (_) {}
            }
          }

          // Nếu trình duyệt sống đã xác nhận phiên FB còn LIVE, tuyệt đối KHÔNG chạy
          // HTTP probe bằng cookie cũ (dễ báo sai DIE và tự tắt Chrome đang sống).
          if (!cookieDieDetected && !browserVerifiedLive && accRow) {
            const savedCookies = AccountCookieSessionService.loadSavedAccountCookies(db, closingAccountId);
            const resolvedProfile = processManager.resolveAccountProfileDir(accRow.profile_dir, closingAccountId);
            const probe = await AccountCookieSessionService.probeCookiesLiveHttp(closingAccountId, savedCookies, { profileDir: resolvedProfile });
            if (!probe.live) {
              cookieDieDetected = true;
              isCheckpoint = Boolean(probe.isCheckpoint);
              dieReason = probe.reason || 'COOKIE_DIE';
            }
          }

          if (browserVerifiedLive && !cookieDieDetected) {
            const lateWs = extensionConnections.get(closingAccountId);
            if (lateWs && lateWs.readyState === WebSocket.OPEN) return;
          }

          if (cookieDieDetected) {
            AccountCookieSessionService.markAccountCookieDie(db, closingAccountId, dieReason, isCheckpoint);
            if (isChromeRunning && processManager.getDisplayMode(closingAccountId) === 'BACKGROUND') {
              processManager.stopAccountProcess(closingAccountId);
            }
            const nextStatus = isCheckpoint ? 'CHECKPOINT' : 'DISCONNECTED';
            io.emit('ACCOUNT_STATUS_CHANGED', { account_id: closingAccountId, status: nextStatus, cookie_status: 'DIE' });
            io.emit('ACCOUNT_COOKIE_STATUS_CHANGED', {
              account_id: closingAccountId,
              account_name: accRow?.name || closingAccountId,
              cookie_status: 'DIE',
              reason: dieReason,
              is_checkpoint: isCheckpoint,
            });
          } else {
            io.emit('ACCOUNT_STATUS_CHANGED', { account_id: closingAccountId, status: 'ACTIVE', cookie_status: 'LIVE' });
          }
          io.emit('EXTENSION_CONNECTION_CHANGED', { account_id: closingAccountId, is_connected: false });
        }, graceMs);
        if (typeof timer.unref === 'function') timer.unref();
        disconnectGraceTimers.set(closingAccountId, timer);
      }
    });
  });
}

module.exports = { registerExtensionGateway };
