const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const InboxSourceService = require('./InboxSourceService');
const pageApiService = require('./PageApiService');
const licenseChecker = require('./LicenseChecker');
const { EnterpriseAccessService } = require('./EnterpriseAccessService');
const { AssignmentManager } = require('./AssignmentManager');

const LICENSE_SERVER_BASE_URL = (process.env.LICENSE_SERVER_URL || 'https://genblackmmoonline.online/license_server').replace(/\/$/, '');
const SYNC_REPO_URL = 'https://github.com/itadsup1-boop/CRM_FB_Mobile.git';

function computeSyncHash(username, licenseKey) {
  const normUser = String(username || '').trim().toLowerCase();
  const normKey = String(licenseKey || '').trim().toUpperCase();
  return crypto.createHash('sha256').update(`${normUser}|${normKey}`).digest('hex').slice(0, 24);
}

function computeUserHash(username) {
  const normUser = String(username || '').trim().toLowerCase();
  return crypto.createHash('sha256').update(`easychat_user|${normUser}`).digest('hex').slice(0, 24);
}

function xorCipherBase64(plainText, secret) {
  const textBytes = Buffer.from(String(plainText || ''), 'utf8');
  const keyBytes = crypto.createHash('sha256').update(String(secret || 'easychat')).digest();
  const out = Buffer.alloc(textBytes.length);
  for (let i = 0; i < textBytes.length; i++) {
    out[i] = textBytes[i] ^ keyBytes[i % keyBytes.length];
  }
  return out.toString('base64');
}

function getLocalLanIps() {
  const ips = [];
  try {
    const nets = os.networkInterfaces() || {};
    for (const list of Object.values(nets)) {
      for (const iface of (list || [])) {
        if (iface && iface.family === 'IPv4' && !iface.internal && !String(iface.address).startsWith('169.254.')) {
          ips.push(iface.address);
        }
      }
    }
  } catch (_) {}
  return ips;
}

function getActiveDesktopIdentity(db) {
  let username = '';
  try {
    const latestSessionRow = db.prepare(`
      SELECT u.username, u.email, u.company_role
      FROM auth_sessions s
      JOIN users u ON u.id = s.user_id
      ORDER BY s.last_seen_at DESC, s.created_at DESC
      LIMIT 1
    `).get();
    if (latestSessionRow?.username) {
      username = String(latestSessionRow.username).trim().toLowerCase();
    }
  } catch (_) {}
  if (!username) {
    try {
      const userRow = db.prepare("SELECT username FROM users WHERE username != 'admin' ORDER BY id DESC LIMIT 1").get()
        || db.prepare('SELECT username FROM users ORDER BY id DESC LIMIT 1').get();
      if (userRow?.username) username = String(userRow.username).trim().toLowerCase();
    } catch (_) {}
  }
  const licenseKey = String(licenseChecker.getSavedKey() || '').trim();
  return { username, licenseKey };
}

function buildDesktopSyncSnapshot(db, { username, licenseKey } = {}) {
  const identity = getActiveDesktopIdentity(db);
  const effectiveUser = String(username || identity.username || '').trim().toLowerCase();
  const effectiveKey = String(licenseKey || identity.licenseKey || '').trim();
  const cipherSecret = `${effectiveUser}:${effectiveKey}`;

  let userRow = null;
  try {
    if (effectiveUser) {
      userRow = db.prepare('SELECT * FROM users WHERE LOWER(username) = ? OR LOWER(email) = ? LIMIT 1').get(effectiveUser, effectiveUser);
    }
    if (!userRow) {
      userRow = db.prepare(`
        SELECT u.*
        FROM auth_sessions s
        JOIN users u ON u.id = s.user_id
        ORDER BY s.last_seen_at DESC, s.created_at DESC
        LIMIT 1
      `).get();
    }
  } catch (_) {}

  let accounts = [];
  const scopedEnterpriseAccess = new EnterpriseAccessService(db);
  const scopedAssignmentManager = new AssignmentManager(db);
  try {
    if (userRow) {
      const visible = scopedEnterpriseAccess.listAccounts(userRow) || [];
      accounts = visible.map((a) => ({
        id: String(a.id),
        name: a.name,
        avatar_url: a.avatar_url || null,
        status: a.status || 'ACTIVE'
      }));
    } else {
      accounts = db.prepare("SELECT id, name, avatar_url, status FROM accounts WHERE status = 'ACTIVE' ORDER BY created_at DESC").all();
    }
  } catch (_) {}

  const visibleAccountIds = accounts.map((a) => String(a.id));

  let inboxSources = [];
  try {
    const rawSources = visibleAccountIds.length
      ? db.prepare(`
          SELECT id, source_type, external_id, display_name, avatar_url, owner_account_id, status, access_token_encrypted, created_at
          FROM inbox_sources
          WHERE owner_account_id IN (${visibleAccountIds.map(() => '?').join(',')})
          ORDER BY created_at ASC
        `).all(...visibleAccountIds)
      : [];
    inboxSources = rawSources.map((src) => {
      let plainToken = '';
      if (src.access_token_encrypted) {
        try {
          plainToken = InboxSourceService.getDecryptedToken(src.id) || '';
        } catch (_) {}
      }
      return {
        id: src.id,
        source_type: src.source_type,
        external_id: String(src.external_id || ''),
        display_name: src.display_name,
        avatar_url: src.avatar_url || (src.source_type === 'page_messenger' ? `https://graph.facebook.com/${src.external_id}/picture?type=normal` : null),
        owner_account_id: src.owner_account_id,
        status: src.status,
        token_cipher: plainToken ? xorCipherBase64(plainToken, cipherSecret) : '',
        has_token: Boolean(plainToken),
        created_at: src.created_at
      };
    });
  } catch (_) {}

  let threads = [];
  try {
    let rawVisibleThreads = [];
    if (userRow) {
      rawVisibleThreads = scopedAssignmentManager.getThreadsByFilter(
        userRow.id,
        userRow.role,
        'ALL',
        'all',
        userRow.company_id,
        userRow.company_role,
        userRow.username
      ) || [];
    } else if (visibleAccountIds.length) {
      rawVisibleThreads = db.prepare(`
        SELECT t.*,
               s.source_type AS resolved_source_type,
               s.display_name AS resolved_source_name,
               s.external_id AS resolved_source_external_id,
               s.status AS resolved_source_status
        FROM threads t
        LEFT JOIN inbox_sources s ON s.id = t.source_id
        WHERE t.archived_at IS NULL
          AND t.account_id IN (${visibleAccountIds.map(() => '?').join(',')})
        ORDER BY COALESCE(t.pinned, 0) DESC, t.last_activity DESC
        LIMIT 300
      `).all(...visibleAccountIds);
    }

    const PER_SOURCE_GUARANTEE = 10;
    const MAX_TOTAL_THREADS = 120;
    const bySource = new Map();
    for (const row of rawVisibleThreads) {
      const srcKey = row.source_id ? String(row.source_id) : `personal:${String(row.account_id || '')}`;
      if (!bySource.has(srcKey)) bySource.set(srcKey, []);
      bySource.get(srcKey).push(row);
    }

    const pickedIds = new Set();
    const selectedRows = [];
    for (const list of bySource.values()) {
      for (let i = 0; i < Math.min(list.length, PER_SOURCE_GUARANTEE); i++) {
        const row = list[i];
        const tid = String(row.id);
        if (!pickedIds.has(tid)) {
          pickedIds.add(tid);
          selectedRows.push(row);
        }
      }
    }
    for (const row of rawVisibleThreads) {
      if (selectedRows.length >= MAX_TOTAL_THREADS) break;
      const tid = String(row.id);
      if (!pickedIds.has(tid)) {
        pickedIds.add(tid);
        selectedRows.push(row);
      }
    }

    selectedRows.sort((a, b) => {
      const pinDiff = Number(b.pinned || 0) - Number(a.pinned || 0);
      if (pinDiff !== 0) return pinDiff;
      const ta = Date.parse(a.last_activity || '') || 0;
      const tb = Date.parse(b.last_activity || '') || 0;
      return tb - ta;
    });

    const sourceLookup = new Map(inboxSources.map((s) => [String(s.id), s]));
    threads = selectedRows.map((row) => {
      const srcMeta = row.source_id ? sourceLookup.get(String(row.source_id)) : null;
      return {
        id: row.id,
        external_thread_id: row.external_thread_id || row.id,
        account_id: row.account_id,
        source_id: row.source_id,
        source_type: row.source_type || row.resolved_source_type || srcMeta?.source_type || (String(row.source_id || '').startsWith('src_page_') ? 'page_messenger' : 'personal_messenger'),
        source_name: row.source_name || row.resolved_source_name || srcMeta?.display_name || null,
        source_external_id: row.source_external_id || row.resolved_source_external_id || srcMeta?.external_id || null,
        source_status: row.source_status || row.resolved_source_status || srcMeta?.status || 'ACTIVE',
        contact_name: row.contact_name || row.contact_verified_name || 'Khách hàng',
        nickname: row.nickname || row.contact_nickname || null,
        avatar_url: row.avatar_url || row.contact_avatar_url || null,
        phone: row.phone || row.contact_phone || null,
        last_message: row.last_message || 'Chưa có tin nhắn',
        last_activity: row.last_activity,
        is_unread: Number(row.is_unread || 0),
        pinned: Number(row.pinned || 0),
        is_pinned: Number(row.pinned || 0),
        status: row.status || 'UNPROCESSED',
        lead_status_id: row.lead_status_id || row.contact_status_id || null,
        inbox_folder: row.inbox_folder || 'INBOX',
        archived_at: row.archived_at || null
      };
    });
  } catch (err) {
    console.warn('[DesktopSync] Threads export warning:', err.message);
  }

  const messagesByThread = {};
  const contactsByThread = {};
  try {
    const getMsgsStmt = db.prepare(`
      SELECT id, thread_id, fb_message_id, client_message_id, sender_id, sender_name,
             content, media_type, media_url, timestamp_ms, timestamp_source,
             is_outgoing, sender_role, sequence_order, direction_status,
             reply_to_text, created_at
      FROM messages
      WHERE thread_id = ?
      ORDER BY id DESC
      LIMIT 20
    `);
    const getContactStmt = db.prepare('SELECT * FROM contacts WHERE thread_id = ?');

    for (const t of threads) {
      const tid = String(t.id);
      const rawMsgs = getMsgsStmt.all(tid).reverse();
      messagesByThread[tid] = rawMsgs.map((m) => {
        let mediaUrl = m.media_url || null;
        if (mediaUrl && String(mediaUrl).startsWith('data:') && String(mediaUrl).length > 90000) {
          mediaUrl = null;
        }
        return {
          ...m,
          media_url: mediaUrl
        };
      });
      const cRow = getContactStmt.get(tid);
      if (cRow) {
        contactsByThread[tid] = cRow;
      }
    }
  } catch (err) {
    console.warn('[DesktopSync] Messages export warning:', err.message);
  }

  let leadStatuses = [];
  try {
    leadStatuses = db.prepare('SELECT * FROM lead_statuses ORDER BY id ASC').all();
  } catch (_) {}

  let quickTemplates = [];
  try {
    quickTemplates = db.prepare('SELECT * FROM quick_templates ORDER BY id DESC').all();
  } catch (_) {}

  let autoReplyRules = [];
  try {
    autoReplyRules = db.prepare('SELECT * FROM auto_reply_rules ORDER BY id DESC').all();
  } catch (_) {}

  let pageBridgeConfig = {};
  try {
    pageBridgeConfig = {
      ...pageApiService.getGlobalConfig(db),
      verify_token: pageApiService.getOrCreateVerifyToken(db)
    };
  } catch (_) {}

  return {
    version: 1,
    exported_at: new Date().toISOString(),
    desktop_username: effectiveUser,
    lan_ips: getLocalLanIps(),
    lan_port: Number(process.env.PORT || 5050),
    accounts,
    inboxSources,
    pageBridgeConfig,
    threads,
    messagesByThread,
    contactsByThread,
    leadStatuses,
    quickTemplates,
    autoReplyRules
  };
}

let gitPushInFlight = false;
function pushSnapshotToGitHubCloudBranch(snapshot, username, licenseKey) {
  if (gitPushInFlight || !username) return Promise.resolve(false);
  gitPushInFlight = true;
  return new Promise((resolve) => {
    try {
      const syncHash = computeSyncHash(username, licenseKey);
      const userHash = computeUserHash(username);
      const tmpDir = path.join(os.tmpdir(), 'easychat_cloud_sync_repo');
      const snapDir = path.join(tmpDir, 'snapshots');
      fs.mkdirSync(snapDir, { recursive: true });

      const payloadStr = JSON.stringify(snapshot);

      const runGit = (args) => new Promise((res) => {
        execFile('git', args, { cwd: tmpDir, timeout: 25000, windowsHide: true }, (err) => res(!err));
      });
      (async () => {
        await fs.promises.writeFile(path.join(snapDir, `${syncHash}.json`), payloadStr, 'utf8');
        await fs.promises.writeFile(path.join(snapDir, `user_${userHash}.json`), payloadStr, 'utf8');
        if (!fs.existsSync(path.join(tmpDir, '.git'))) {
          await runGit(['init']);
          await runGit(['remote', 'add', 'origin', SYNC_REPO_URL]);
        } else {
          await runGit(['remote', 'set-url', 'origin', SYNC_REPO_URL]);
        }
        await runGit(['config', 'user.name', 'easychat-sync']);
        await runGit(['config', 'user.email', 'easychat-sync@users.noreply.github.com']);
        await runGit(['checkout', '-B', 'mobile-sync-data']);
        await runGit(['add', '-f', 'snapshots/']);
        await runGit(['commit', '-m', 'sync: update desktop snapshot [skip ci]']);
        const pushed = await runGit(['push', '-f', 'origin', 'mobile-sync-data']);
        gitPushInFlight = false;
        resolve(pushed);
      })();
    } catch (_) {
      gitPushInFlight = false;
      resolve(false);
    }
  });
}

async function pushDesktopSnapshotToCloud(db, { username, licenseKey } = {}) {
  const identity = getActiveDesktopIdentity(db);
  const effectiveUser = String(username || identity.username || '').trim().toLowerCase();
  const effectiveKey = String(licenseKey || identity.licenseKey || '').trim();
  if (!effectiveUser) return { ok: false, reason: 'NO_USER' };

  const snapshot = buildDesktopSyncSnapshot(db, { username: effectiveUser, licenseKey: effectiveKey });

  // 1. Push to Central License Server (/api/cloud-sync/push)
  let centralOk = false;
  try {
    const resp = await fetch(`${LICENSE_SERVER_BASE_URL}/api/cloud-sync/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: effectiveUser,
        licenseKey: effectiveKey,
        snapshot
      }),
      signal: AbortSignal.timeout(8000)
    });
    const data = await resp.json().catch(() => ({}));
    centralOk = Boolean(resp.ok && data.success);
  } catch (_) {}

  // 2. Push to GitHub Cloud Sync branch (mobile-sync-data) so Mobile on 4G/5G/Wi-Fi always gets it even if hosting wasn't redeployed yet
  const ghOk = await pushSnapshotToGitHubCloudBranch(snapshot, effectiveUser, effectiveKey);

  return {
    ok: centralOk || ghOk,
    centralOk,
    ghOk,
    exported_at: snapshot.exported_at,
    threads_count: snapshot.threads.length,
    pages_count: snapshot.inboxSources.filter((s) => s.source_type === 'page_messenger').length
  };
}

let backgroundSyncStarted = false;
let lastExportedStateSig = '';
function getDbChangeSig(db) {
  try {
    const r = db.prepare('SELECT COALESCE(MAX(id), 0) AS mid, (SELECT COUNT(*) FROM threads) AS tcnt FROM messages').get();
    return `${r?.mid || 0}:${r?.tcnt || 0}`;
  } catch (_) {
    return String(Date.now());
  }
}

function startDesktopCloudSyncDaemon(db) {
  if (backgroundSyncStarted) return;
  backgroundSyncStarted = true;

  // Initial snapshot push 35 seconds after Desktop startup (after UI is completely idle)
  const initTimer = setTimeout(() => {
    lastExportedStateSig = getDbChangeSig(db);
    pushDesktopSnapshotToCloud(db).catch(() => {});
  }, 35000);
  if (initTimer.unref) initTimer.unref();

  // Poll Central License Server every 15 seconds for explicit Mobile sync requests
  const pollTimer = setInterval(async () => {
    const { username, licenseKey } = getActiveDesktopIdentity(db);
    if (!username) return;
    try {
      const resp = await fetch(`${LICENSE_SERVER_BASE_URL}/api/cloud-sync/poll-request`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, licenseKey }),
        signal: AbortSignal.timeout(4000)
      });
      const data = await resp.json().catch(() => ({}));
      if (data?.sync_requested) {
        lastExportedStateSig = getDbChangeSig(db);
        await pushDesktopSnapshotToCloud(db, { username, licenseKey });
      }
    } catch (_) {}
  }, 15000);
  if (pollTimer.unref) pollTimer.unref();

  // Periodic auto-snapshot every 120 seconds ONLY when DB actually has new messages/threads
  const snapTimer = setInterval(() => {
    const nextSig = getDbChangeSig(db);
    if (nextSig === lastExportedStateSig) return;
    lastExportedStateSig = nextSig;
    pushDesktopSnapshotToCloud(db).catch(() => {});
  }, 120000);
  if (snapTimer.unref) snapTimer.unref();
}

module.exports = {
  computeSyncHash,
  computeUserHash,
  buildDesktopSyncSnapshot,
  pushDesktopSnapshotToCloud,
  startDesktopCloudSyncDaemon,
  getActiveDesktopIdentity
};
