const path = require('path');
const fs = require('fs');
const { parseEnv } = require('util');

// Neither the plain `node desktop/backend/index.js` entrypoint nor Electron's
// require(serverPath) load .env on their own - load it synchronously before
// initializing services that read process.env at module load time.
try {
  const envPath = path.join(__dirname, '../../.env');
  const packagedEnv = parseEnv(fs.readFileSync(envPath, 'utf8'));
  for (const [key, value] of Object.entries(packagedEnv)) {
    if (process.env[key] === undefined) process.env[key] = value;
  }
} catch (_) {
  // Missing .env is fine (e.g. a fresh checkout) - env vars just stay unset.
}

const http = require('http');
const express = require('express');
const WebSocket = require('ws');
const { Server: SocketIOServer } = require('socket.io');

const db = require('./database/db');
const { isLocalDevRequest } = require('./utils/localDevAccess');
const { APP_DATA_ROOT } = require('./utils/appDataRoot');
const { createApiPermissionGuard } = require('./utils/permissions');
const { resolveInternalThreadId } = require('./utils/threadIdResolver');
const { extractLeadInfo } = require('./utils/leadExtractor');
const { saveAvatarFromBase64OrUrl, serveAvatar } = require('./utils/avatarManager');
const {
  isSystemOrMetadataText,
  isSystemConversationNotice,
  cleanMessageText,
  isSidebarActivitySummary,
  isSidebarActivityNotification,
  isCallCardChromeText,
  isStrongCallCardChromeText,
  normalizeCallRowContent,
  isInvalidContactName,
  cleanContactName,
} = require('./utils/textFilter');
const {
  normalizePreviewText,
  shouldFlipUnreadFromPreview,
  shouldBumpUnreadFromSidebar,
} = require('./utils/unreadGuard');
const {
  sidebarShouldSkipSweep,
  isStaleThreadLastActivity,
} = require('./utils/sidebarCompare');
const { isKnownPageSystemNotice } = require('./utils/pageSystemNotice');
const {
  isChangedIncomingSidebarPreview,
  isFreshRowTimeText,
  isStaleRowTimeText,
} = require('./utils/sidebarIncomingDetection');

const { AuthService } = require('./services/AuthService');
const { CentralAuthClient } = require('./services/CentralAuthClient');
const processManager = require('./services/ProcessManager');
const mediaDownloader = require('./services/RobustMediaDownloader');
const assignmentManager = require('./services/AssignmentManager');
const enterpriseAccess = require('./services/EnterpriseAccessService');
const searchService = require('./services/SearchService');
const exportService = require('./services/ExportService');
const autoReplyEngine = require('./services/AutoReplyEngine');
const broadcastEngine = require('./services/BroadcastEngine');
const aiMediator = require('./services/AIMediator');
const LinkPreviewService = require('./services/LinkPreviewService');
const OutboundAttachmentRepository = require('./repositories/OutboundAttachmentRepository');
const OutboundAttemptRepository = require('./repositories/OutboundAttemptRepository');
const OutboundAttachmentService = require('./services/OutboundAttachmentService');
const RichMessageCapabilityService = require('./services/RichMessageCapabilityService');
const RichMessageService = require('./services/RichMessageService');
const OutboundConfirmationService = require('./services/OutboundConfirmationService');
const OutboundDomCorrelationService = require('./services/OutboundDomCorrelationService');
const PhoneCaptureService = require('./services/PhoneCaptureService');
const CampaignPhoneCaptureService = require('./services/CampaignPhoneCaptureService');
const GlobalPhoneAutomationService = require('./services/GlobalPhoneAutomationService');
const HistorySyncRetryPolicy = require('./services/HistorySyncRetryPolicy');
const ConversationRepository = require('./repositories/ConversationRepository');
const MessageQueueRepository = require('./repositories/MessageQueueRepository');
const queueWorker = require('./services/QueueWorker');
const CampaignRepository = require('./repositories/CampaignRepository');
const CampaignResponseStatsService = require('./services/CampaignResponseStatsService');
const CampaignService = require('./services/CampaignService');
const campaignRunner = require('./services/CampaignRunner');
const CampaignEventService = require('./services/CampaignEventService');
const CampaignRecoveryService = require('./services/CampaignRecoveryService');
const AccountService = require('./services/AccountService');
const FollowupService = require('./services/FollowupService');
const InboxSourceService = require('./services/InboxSourceService');
const InboxSyncScheduler = require('./services/InboxSyncScheduler');
const VietSeedingImportService = require('./services/VietSeedingImportService');
const CommentLeadsService = require('./services/CommentLeadsService');
const InitialMessageSweepService = require('./services/InitialMessageSweepService');
const pageApiService = require('./services/PageApiService');
const setupAutomation = require('./services/AppSetupAutomation');
const licenseChecker = require('./services/LicenseChecker');
const AppUpdaterService = require('./services/AppUpdaterService');
const desktopMobileSync = require('./services/DesktopMobileSyncService');

const {
  createPublicOrAuthenticatedApiMiddleware,
  createRequireCompanyAdmin,
} = require('./middlewares/access.middleware');
const {
  registerPreAuthRoutes,
  registerPreLicenseRoutes,
  registerUpdaterRoutes,
  registerDomainRoutes,
} = require('./routes');

const {
  LICENSE_SERVER_BASE_URL,
  SERVER_RUNTIME_VERSION,
  KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE,
  createRuntimeState,
} = require('./runtime/runtimeContext');
const { createAccountProfileHelpers } = require('./runtime/accountProfileHelpers');
const { createMessageDeliveryHelpers } = require('./runtime/messageDeliveryHelpers');
const { mountStaticAssets, mountSpaCatchAll } = require('./bootstrap/staticAssets');
const {
  cleanupOrphanAccountsAndProfiles,
  healUnreadAndActivityTimestamps,
  runStartupDataCleanup,
} = require('./bootstrap/startupDataHealer');
const {
  startBackgroundWorkers,
  configureSyncSchedulers,
} = require('./bootstrap/workerAndSyncWiring');
const { registerExtensionGateway } = require('./ws/extension.gateway');
const { registerCrmSocketGateway } = require('./realtime/crmSocket.gateway');

// ── Shared runtime state & core servers ─────────────────────────────────────
const state = createRuntimeState();
const { extensionConnections } = state;
state.wireLinkPreviewImageBridge(LinkPreviewService);

const app = express();
const followupService = new FollowupService(db);
const authService = new AuthService(db);
const centralAuthClient = new CentralAuthClient();
const requireCompanyAdmin = createRequireCompanyAdmin(enterpriseAccess);

app.use(express.json());

// ── HTTP & Socket.IO & Extension WebSocket servers ──────────────────────────
const server = http.createServer(app);
const io = new SocketIOServer(server, { cors: { origin: true, credentials: true }, maxHttpBufferSize: 16 * 1024 * 1024 });
io.use((socket, next) => {
  const user = authService.getRequestUser({ headers: socket.handshake.headers });
  if (!user) return next(new Error('AUTH_REQUIRED'));
  socket.user = user;
  next();
});
const wss = new WebSocket.Server({ noServer: true, maxPayload: 64 * 1024 * 1024 });
const appUpdater = new AppUpdaterService({ db, io, httpServer: server });

// ── Runtime helpers ─────────────────────────────────────────────────────────
const accountProfileHelpers = createAccountProfileHelpers({
  db,
  getIo: () => io,
  processManager,
  InboxSyncScheduler,
  pageApiService,
  setupAutomation,
  state,
});
accountProfileHelpers.startPendingProfileLifecycleWatchers();
accountProfileHelpers.wirePageSetupAutomation();

const messageDeliveryHelpers = createMessageDeliveryHelpers({
  db,
  io,
  mediaDownloader,
  pageApiService,
  state,
});

// ── Unified Composition Context ─────────────────────────────────────────────
const ctx = {
  app,
  server,
  io,
  wss,
  db,
  APP_DATA_ROOT,
  LICENSE_SERVER_BASE_URL,
  SERVER_RUNTIME_VERSION,
  KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE,
  isLocalDevRequest,
  authService,
  centralAuthClient,
  licenseChecker,
  appUpdater,
  enterpriseAccess,
  requireCompanyAdmin,
  assignmentManager,
  followupService,
  processManager,
  mediaDownloader,
  searchService,
  exportService,
  autoReplyEngine,
  broadcastEngine,
  aiMediator,
  pageApiService,
  setupAutomation,
  queueWorker,
  campaignRunner,
  callEventDeduplicator: state.callEventDeduplicator,
  dispatchStallWatchdog: state.dispatchStallWatchdog,
  serveAvatar,
  saveAvatarFromBase64OrUrl,
  extractLeadInfo,
  resolveInternalThreadId,
  cleanContactName,
  isInvalidContactName,
  cleanMessageText,
  isSystemConversationNotice,
  isSystemOrMetadataText,
  isKnownPageSystemNotice,
  isCallCardChromeText,
  isStrongCallCardChromeText,
  normalizeCallRowContent,
  isSidebarActivityNotification,
  isSidebarActivitySummary,
  isFreshRowTimeText,
  isStaleRowTimeText,
  isChangedIncomingSidebarPreview,
  normalizePreviewText,
  shouldBumpUnreadFromSidebar,
  shouldFlipUnreadFromPreview,
  sidebarShouldSkipSweep,
  isStaleThreadLastActivity,
  AccountService,
  CampaignEventService,
  CampaignPhoneCaptureService,
  CampaignRecoveryService,
  CampaignRepository,
  CampaignResponseStatsService,
  CampaignService,
  CommentLeadsService,
  ConversationRepository,
  GlobalPhoneAutomationService,
  HistorySyncRetryPolicy,
  InboxSourceService,
  InboxSyncScheduler,
  InitialMessageSweepService,
  MessageQueueRepository,
  OutboundAttachmentRepository,
  OutboundAttachmentService,
  OutboundAttemptRepository,
  OutboundConfirmationService,
  OutboundDomCorrelationService,
  PhoneCaptureService,
  RichMessageCapabilityService,
  RichMessageService,
  VietSeedingImportService,
  state,
  accountProfileHelpers,
  messageDeliveryHelpers,
  // Legacy flat fields expected by existing modular routers
  extensionConnections,
  sendViaExtension: messageDeliveryHelpers.sendViaExtension,
  requireLocalCrmRequest: messageDeliveryHelpers.requireLocalCrmRequest,
  licenseServerBaseUrl: LICENSE_SERVER_BASE_URL,
};

// ── Express Middleware & Route Mounting Order (preserved exactly) ───────────
registerPreAuthRoutes(app, {
  licenseChecker,
  authService,
  centralAuthClient,
  enterpriseAccess,
  getIo: () => io,
  getActiveExtensionsCount: () => extensionConnections.size,
  runtimeVersion: SERVER_RUNTIME_VERSION,
});

app.all('/api/desktop-sync/export', async (req, res) => {
  try {
    const reqUser = String(req.body?.username || req.query?.username || authService.getRequestUser(req)?.username || '').trim().toLowerCase();
    const reqKey = String(req.body?.licenseKey || req.query?.licenseKey || req.body?.key || req.query?.key || '').trim();
    const identity = desktopMobileSync.getActiveDesktopIdentity(db);
    if (reqUser && identity.username && reqUser !== identity.username && identity.username !== 'admin') {
      return res.status(403).json({
        success: false,
        message: `App Desktop đang đăng nhập tài khoản khác (${identity.username}). Hãy đăng nhập cùng tài khoản ${reqUser}.`,
      });
    }
    if (reqKey && identity.licenseKey && reqKey !== identity.licenseKey) {
      return res.status(403).json({
        success: false,
        message: 'Mã License Key trên App Mobile không khớp với mã Key trên App Desktop.',
      });
    }
    const snapshot = desktopMobileSync.buildDesktopSyncSnapshot(db, {
      username: reqUser || identity.username,
      licenseKey: reqKey || identity.licenseKey,
    });
    res.json({ success: true, exported_at: snapshot.exported_at, snapshot });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/desktop-sync/push-now', async (req, res) => {
  try {
    const sessionUser = authService.getRequestUser(req);
    const result = await desktopMobileSync.pushDesktopSnapshotToCloud(db, {
      username: req.body?.username || sessionUser?.username,
      licenseKey: req.body?.licenseKey || licenseChecker.getSavedKey(),
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.use('/api', createPublicOrAuthenticatedApiMiddleware(authService));

registerPreLicenseRoutes(app, ctx);

app.use('/api', licenseChecker.middleware());
app.use('/api', createApiPermissionGuard());

const staticAssets = mountStaticAssets(app, { authService });

registerUpdaterRoutes(app, { appUpdater });
registerDomainRoutes(app, ctx);

mountSpaCatchAll(app, staticAssets);

// ── Realtime Gateways & Sync Schedulers ─────────────────────────────────────
registerExtensionGateway(ctx);
registerCrmSocketGateway(ctx);
configureSyncSchedulers(ctx);

// ── Server Lifecycle ────────────────────────────────────────────────────────
const PORT = process.env.PORT || 5050;

function startServer() {
  const listenPromise = new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      console.log(`[Server] http://localhost:${PORT}`);
      console.log(`[Server] WebSocket ws://localhost:${PORT}`);

      // Căn chỉnh mốc last_activity bị lệch từ các đợt sync/import về đúng timestamp tin nhắn thật mới nhất (< 5ms)
      try {
        db.exec('CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
        const nowCapMs = Date.now() + 60000;
        db.prepare(`
          UPDATE threads
          SET last_activity = strftime('%Y-%m-%d %H:%M:%S', (
            SELECT MAX(m.timestamp_ms) / 1000 FROM messages m
            WHERE m.thread_id = threads.id
              AND (m.fb_message_id IS NULL OR m.fb_message_id NOT LIKE 'sidebar_preview_%')
              AND m.timestamp_ms > 0 AND m.timestamp_ms <= ?
          ), 'unixepoch')
          WHERE COALESCE(threads.is_unread, 0) = 0
            AND COALESCE(threads.unread_manual, 0) != 1
            AND EXISTS (
            SELECT 1 FROM messages m2
            WHERE m2.thread_id = threads.id
              AND (m2.fb_message_id IS NULL OR m2.fb_message_id NOT LIKE 'sidebar_preview_%')
              AND m2.timestamp_ms > 0 AND m2.timestamp_ms <= ?
            HAVING (COALESCE(CAST(strftime('%s', threads.last_activity) AS INTEGER) * 1000, 0) - MAX(m2.timestamp_ms)) > 300000
          )
        `).run(nowCapMs, nowCapMs);
      } catch (alignErr) {
        console.warn('[Startup] heal_thread_activity warning:', alignErr?.message);
      }

      // Dọn sạch ngay lập tức các nguồn Fanpage/hội thoại mồ côi của tài khoản FB đã bị gỡ từ bản cũ (< 2ms),
      // trong khi giữ nguyên 100% dữ liệu của mọi tài khoản FB vẫn đang tồn tại trong bảng accounts.
      try {
        const AccountService = require('./services/AccountService');
        AccountService.purgeOrphanedAccountData(db);
        db.prepare(`
          DELETE FROM messages
          WHERE (media_url IS NULL OR TRIM(media_url) = '')
            AND attachment_id IS NULL
            AND (media_type IS NULL OR media_type = 'text')
            AND TRIM(COALESCE(content, '')) LIKE 'Có một file đính kèm nội dung phong phú%'
        `).run();
      } catch (orphanErr) {
        console.warn('[Startup] purgeOrphanedAccountData warning:', orphanErr?.message);
      }

      resolve({ port: Number(PORT), pid: process.pid });

      // Chia nhỏ tác vụ khởi động sang các nhịp sau khi giao diện chính đã tải xong
      // và đánh dấu hoàn tất dọn dữ liệu 1 lần theo phiên bản để không quét lặp 70.000 tin nhắn mỗi lần mở app.
      setTimeout(() => {
        try { startBackgroundWorkers(ctx); } catch (e) { console.warn('[Startup] workers error:', e?.message); }
        try { desktopMobileSync.startDesktopCloudSyncDaemon(db); } catch (_) {}
      }, 900);
      setTimeout(() => {
        try { cleanupOrphanAccountsAndProfiles(ctx); } catch (e) { console.warn('[Startup] cleanupOrphan error:', e?.message); }
      }, 6000);
      setTimeout(() => {
        try {
          db.exec('CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)');
          const doneRow = db.prepare("SELECT value FROM system_settings WHERE key = 'startup_healer_done_v54'").get();
          if (doneRow?.value === '1') return;
          healUnreadAndActivityTimestamps(ctx);
          setTimeout(() => {
            try { runStartupDataCleanup(ctx); } catch (e) { console.warn('[Startup] dataCleanup error:', e?.message); }
            try {
              db.prepare(`
                INSERT INTO system_settings (key, value, updated_at) VALUES ('startup_healer_done_v54', '1', CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = CURRENT_TIMESTAMP
              `).run();
            } catch (_) {}
          }, 1500);
        } catch (e) {
          console.warn('[Startup] healCheck error:', e?.message);
        }
      }, 35000);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(PORT, '0.0.0.0');
  });

  return listenPromise;
}

let extensionHealthMonitor = null;
function stopManagedProcesses() {
  if (extensionHealthMonitor) {
    clearInterval(extensionHealthMonitor);
    extensionHealthMonitor = null;
  }
  return processManager.stopAllAccountProcesses();
}

module.exports = { app, server, startServer, stopManagedProcesses, extensionConnections, io };
