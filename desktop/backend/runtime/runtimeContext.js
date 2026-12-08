const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');
const CallEventDeduplicator = require('../services/CallEventDeduplicator');
const { HintUnreadTracker } = require('../utils/unreadGuard');
const { DispatchStallWatchdog } = require('../services/DispatchStallWatchdog');

const LICENSE_SERVER_BASE_URL = (process.env.LICENSE_SERVER_URL || 'https://genblackmmoonline.online/license_server').replace(/\/$/, '');

const SERVER_RUNTIME_VERSION = (() => {
  try {
    const p = path.resolve(__dirname, '../../../package.json');
    if (fs.existsSync(p)) {
      return String(JSON.parse(fs.readFileSync(p, 'utf8'))?.version || '').trim() || '1.0.0';
    }
  } catch (_) {}
  return '1.0.0';
})();

const KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE = false;
const composerLogState = { bytes: 0 };

function sanitizeLog(str, maxLen = 120) {
  if (!str) return '';
  const cleaned = String(str).replace(/[\r\n]+/g, ' ').trim();
  return cleaned.length > maxLen ? cleaned.substring(0, maxLen) + '...' : cleaned;
}

function appendComposerDebugLog(payload) {
  try {
    const logPath = path.join(APP_DATA_ROOT, 'composer-debug.log');
    const line = JSON.stringify(payload) + '\n';
    if (composerLogState.bytes === 0) {
      try { composerLogState.bytes = fs.statSync(logPath).size; } catch (_) {}
    }
    composerLogState.bytes += line.length;
    if (composerLogState.bytes > 30 * 1024 * 1024) {
      try { fs.renameSync(logPath, logPath + '.1'); } catch (_) {}
      composerLogState.bytes = 0;
    }
    fs.appendFileSync(logPath, line);
  } catch (_) {}
}

function syncDebug(stage, data = {}) {
  appendComposerDebugLog({ at: new Date().toISOString(), source: 'SYNC_DEBUG', stage, ...data });
}

function createRuntimeState() {
  const extensionConnections = new Map();
  const pageExtensionConnections = new Map();
  const discoveredPagesByAccount = new Map();
  const lastPageRefreshRequestedAt = new Map();
  const messageRequestActionOwners = new Map();
  const pendingAccountOwners = new Map();
  const completedPendingSetups = new Map();
  const backgroundAfterConnectRequests = new Map();
  const backgroundAfterConnectTimers = new Map();
  const newAccountBootstrapSyncs = new Map();
  const pageProfileFetchLastRequestedAt = new Map();
  const domReplaySuppressUntil = new Map();
  const callEventDeduplicator = new CallEventDeduplicator();
  const historyBackfillJobs = new Map();
  const bulkHistoryJobs = new Map();
  const lastRealtimeHintSig = new Map();
  const hintState = { lastUnchangedHintLogAt: 0 };
  const hintUnreadTracker = new HintUnreadTracker();
  const resolvedPageVideos = new Map();
  const pageBatchStats = { total: 0, committed: 0, duplicate: 0, stale_generation: 0, rejected: 0, other: 0 };
  const pendingCookieRequests = new Map();
  const disconnectGraceTimers = new Map();
  const reloadedExtensionsInThisServerRun = new Set();
  const mediaHintLastSeen = new Map();
  const rowTimePrevSeen = new Map();
  const linkImageSentAt = new Map();
  const pendingDispatchProbes = new Map();
  const cookieRefreshRequests = new Map();
  const dispatchStallWatchdog = new DispatchStallWatchdog({
    stallLimit: Number(process.env.FB_CRM_DISPATCH_STALL_LIMIT || 20)
  });

  function wireLinkPreviewImageBridge(LinkPreviewService) {
    LinkPreviewService.onImageNeeded = (urlHash, url) => {
      const last = linkImageSentAt.get(urlHash) || 0;
      if (Date.now() - last < 10 * 60 * 1000) return;
      for (const extWs of extensionConnections.values()) {
        if (extWs.readyState === WebSocket.OPEN) {
          linkImageSentAt.set(urlHash, Date.now());
          extWs.send(JSON.stringify({ type: 'FETCH_LINK_IMAGE', data: { url_hash: urlHash, url } }));
          break;
        }
      }
    };
  }

  return {
    extensionConnections,
    pageExtensionConnections,
    discoveredPagesByAccount,
    lastPageRefreshRequestedAt,
    messageRequestActionOwners,
    pendingAccountOwners,
    completedPendingSetups,
    backgroundAfterConnectRequests,
    backgroundAfterConnectTimers,
    newAccountBootstrapSyncs,
    pageProfileFetchLastRequestedAt,
    domReplaySuppressUntil,
    callEventDeduplicator,
    historyBackfillJobs,
    bulkHistoryJobs,
    lastRealtimeHintSig,
    hintState,
    hintUnreadTracker,
    resolvedPageVideos,
    pageBatchStats,
    pendingCookieRequests,
    disconnectGraceTimers,
    reloadedExtensionsInThisServerRun,
    mediaHintLastSeen,
    rowTimePrevSeen,
    linkImageSentAt,
    pendingDispatchProbes,
    cookieRefreshRequests,
    dispatchStallWatchdog,
    wireLinkPreviewImageBridge,
  };
}

module.exports = {
  LICENSE_SERVER_BASE_URL,
  SERVER_RUNTIME_VERSION,
  KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE,
  sanitizeLog,
  appendComposerDebugLog,
  syncDebug,
  createRuntimeState,
};
