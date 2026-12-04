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
        console.log('[WS] 📨 Nhận message:', msg.type, '| WS ID:', req.socket.remoteAddress);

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
        const existingTimer = disconnectGraceTimers.get(closingAccountId);
        if (existingTimer) clearTimeout(existingTimer);
        const graceMs = processManager.getStatus(closingAccountId) === 'RUNNING' ? 15000 : 3000;
        const timer = setTimeout(() => {
          disconnectGraceTimers.delete(closingAccountId);
          const currentWs = extensionConnections.get(closingAccountId);
          if (currentWs && currentWs.readyState === WebSocket.OPEN) return;
          db.prepare("UPDATE accounts SET status='DISCONNECTED' WHERE id=?").run(closingAccountId);
          io.emit('ACCOUNT_STATUS_CHANGED', { account_id: closingAccountId, status: 'DISCONNECTED' });
          io.emit('EXTENSION_CONNECTION_CHANGED', { account_id: closingAccountId, is_connected: false });
        }, graceMs);
        if (typeof timer.unref === 'function') timer.unref();
        disconnectGraceTimers.set(closingAccountId, timer);
      }
    });
  });
}

module.exports = { registerExtensionGateway };
