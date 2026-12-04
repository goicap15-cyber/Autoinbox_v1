const crypto = require('crypto');
const InboxSourceService = require('../InboxSourceService');

const GRAPH_VERSION = 'v21.0';

const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;

const CLOUD_SERVER_URL = (process.env.LICENSE_SERVER_URL || 'https://genblackmmoonline.online/license_server').replace(/\/$/, '');

function syncPageTokenToCloud(pageId, pageName, token) {
  if (!pageId || !token) return;
  try {
    fetch(`${CLOUD_SERVER_URL}/api/cloud/pages/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: String(pageId), pageName: pageName || '', accessToken: token })
    }).then(async (r) => {
      if (r.ok) {
        console.log(`[PageApi] ☁️ Đã đồng bộ Page Token ${pageId} lên Cloud Server 24/7 thành công.`);
      }
    }).catch((e) => {
      console.warn(`[PageApi] Không thể kết nối Cloud Server để đồng bộ token (${pageId}):`, e.message);
    });
  } catch (_) {}
}

let defaultDb;

function getDb() {
  if (!defaultDb) defaultDb = require('../../database/db');
  return defaultDb;
}

function watcherLog(msg) {
  console.log('[PageApi] 👀 ' + msg);
  try {
    const path = require('path');
    const { APP_DATA_ROOT } = require('../../utils/appDataRoot');
    const { appendRotating } = require('../../utils/rotatingDebugLog');
    appendRotating(path.join(APP_DATA_ROOT, 'page-api-runs.log'), JSON.stringify({ at: new Date().toISOString(), status: 'watcher', note: String(msg).slice(0, 300) }) + '\n', 10 * 1024 * 1024);
  } catch (_) {}
}

function ensureSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS page_api_config (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
}

function readConfig(key, database = getDb()) {
  ensureSchema(database);
  const row = database.prepare('SELECT value FROM page_api_config WHERE key = ?').get(key);
  if (!row || !row.value) return {};
  try { return JSON.parse(row.value) || {}; } catch (_) { return {}; }
}

function writeConfig(key, patch, database = getDb()) {
  ensureSchema(database);
  const next = { ...readConfig(key, database), ...patch };
  database.prepare(`
    INSERT INTO page_api_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
  `).run(key, JSON.stringify(next));
  return next;
}

const GLOBAL_KEY = '__global__';

const accountKey = (accountId) => `account:${String(accountId)}`;

function getOrCreateVerifyToken(database = getDb()) {
  const g = readConfig(GLOBAL_KEY, database);
  const envToken = (process.env.WEBHOOK_VERIFY_TOKEN || '').trim();
  if (envToken) {
    if (g.verify_token !== envToken) {
      writeConfig(GLOBAL_KEY, { verify_token: envToken }, database);
      if (g.verify_token) {
        console.log('[PageApi] 🔁 Đã đồng bộ verify token theo .env (ghi đè token cũ trong CSDL).');
      }
    }
    return envToken;
  }
  if (g.verify_token) return g.verify_token;
  const token = 'crmwb_' + crypto.randomBytes(16).toString('hex');
  writeConfig(GLOBAL_KEY, { verify_token: token }, database);
  console.log(`[PageApi] 🔑 Verify token webhook đang dùng: ${token}`);
  return token;
}

function getGlobalConfig(database = getDb()) {
  return readConfig(GLOBAL_KEY, database);
}

function setBridgeUrl(url, database = getDb()) {
  const clean = String(url || '').trim().split('?')[0];
  return writeConfig(GLOBAL_KEY, { bridge_url: clean || null }, database);
}

function appAdd(accountId, rec, database = getDb()) {
  const cur = readConfig(accountKey(accountId), database);
  const apps = Array.isArray(cur.apps) ? cur.apps : [];
  apps.unshift({ ...rec, pages: rec.pages || [] });
  return writeConfig(accountKey(accountId), { apps: apps.slice(0, 50) }, database).apps[0];
}

function appGetLatest(accountId, database = getDb()) {
  const cur = readConfig(accountKey(accountId), database);
  return (Array.isArray(cur.apps) && cur.apps[0]) || null;
}

function appUpdate(accountId, appId, patch, database = getDb()) {
  const cur = readConfig(accountKey(accountId), database);
  const apps = Array.isArray(cur.apps) ? cur.apps : [];
  const i = apps.findIndex((x) => x.appId === String(appId));
  if (i >= 0) {
    apps[i] = { ...apps[i], ...patch };
    writeConfig(accountKey(accountId), { apps }, database);
  }
  return apps;
}

function appRemove(accountId, appId, database = getDb()) {
  const cur = readConfig(accountKey(accountId), database);
  const apps = (Array.isArray(cur.apps) ? cur.apps : []).filter((x) => x.appId !== String(appId));
  writeConfig(accountKey(accountId), { apps }, database);
  return apps;
}

function appList(accountId, database = getDb()) {
  const cur = readConfig(accountKey(accountId), database);
  return Array.isArray(cur.apps) ? cur.apps : [];
}

function appMergeScanned(accountId, scanned, database = getDb()) {
  const cur = readConfig(accountKey(accountId), database);
  const apps = Array.isArray(cur.apps) ? cur.apps.slice() : [];
  let added = 0;
  let updated = 0;
  for (const s of Array.isArray(scanned) ? scanned : []) {
    if (!s || !/^\d+$/.test(String(s.appId || ''))) continue;
    const i = apps.findIndex((x) => x.appId === String(s.appId));
    if (i >= 0) {
      apps[i] = {
        ...apps[i],
        name: s.name || apps[i].name,
        mode: s.mode || apps[i].mode || null,
        type: s.type || apps[i].type || null,
        lastSeenAt: new Date().toISOString(),
      };
      updated++;
    } else {
      apps.push({
        appId: String(s.appId),
        name: s.name || ('App ' + s.appId),
        status: 'scanned',
        source: 'scan',
        mode: s.mode || null,
        type: s.type || null,
        note: 'Quét từ developers.facebook.com',
        createdAt: new Date().toISOString(),
        pages: [],
      });
      added++;
    }
  }
  if (added || updated) writeConfig(accountKey(accountId), { apps: apps.slice(0, 50) }, database);
  return { added, updated, total: apps.length };
}

function upsertPages(accountId, pages, database = getDb()) {
  for (const p of pages || []) {
    if (!p || !p.pageId) continue;
    const existing = database.prepare(
      "SELECT id, owner_account_id FROM inbox_sources WHERE source_type = 'page_messenger' AND external_id = ?"
    ).get(String(p.pageId));
    if (existing) {
      const ownerChanged = accountId && existing.owner_account_id !== String(accountId);
      // KHÔNG đụng status: trước đây UPDATE ép status='ACTIVE', làm page user
      // vừa bấm "Ngắt" sống lại mỗi lần automation "Lấy token & Đăng ký" cào
      // lại danh sách trang. Page chỉ ACTIVE lại qua savePages (token mới) hoặc
      // "Kết nối Page" thủ công.
      database.prepare(
        "UPDATE inbox_sources SET owner_account_id = ?, display_name = COALESCE(NULLIF(?, ''), display_name), avatar_url = COALESCE(avatar_url, 'https://graph.facebook.com/' || external_id || '/picture?type=normal') WHERE id = ?"
      ).run(accountId || existing.owner_account_id, p.name || '', existing.id);
      // Đổi chủ source → kéo theo toàn bộ thread của source sang chủ mới
      if (ownerChanged) {
        database.prepare(
          'UPDATE threads SET account_id = ? WHERE source_id = ? AND (account_id IS NULL OR account_id != ?)'
        ).run(String(accountId), existing.id, String(accountId));
      }
    } else {
      InboxSourceService.ensurePageSource({ pageId: String(p.pageId), accountId, pageName: p.name }, database);
    }
  }
}

function listPages(accountId, database = getDb()) {
  return database.prepare(`
    SELECT external_id AS pageId, display_name AS name, avatar_url, access_token_encrypted
    FROM inbox_sources WHERE source_type = 'page_messenger' AND owner_account_id = ? AND status = 'ACTIVE'
  `).all(String(accountId));
}

function savePages(accountId, pages, database = getDb()) {
  const { encryptToken } = require('../../utils/tokenEncryption');
  for (const p of pages || []) {
    if (!p || !p.pageId) continue;
    let existing = database.prepare(
      "SELECT id, owner_account_id, access_token_encrypted FROM inbox_sources WHERE source_type = 'page_messenger' AND external_id = ?"
    ).get(String(p.pageId));
    if (!existing) {
      InboxSourceService.ensurePageSource({ pageId: String(p.pageId), accountId, pageName: p.name }, database);
      existing = database.prepare(
        "SELECT id, owner_account_id, access_token_encrypted FROM inbox_sources WHERE source_type = 'page_messenger' AND external_id = ?"
      ).get(String(p.pageId));
    }
    if (!existing) continue;
    // Automation chạy trong phiên login của account này → page này thuộc account đó
    if (accountId && existing.owner_account_id !== String(accountId)) {
      database.prepare('UPDATE inbox_sources SET owner_account_id = ? WHERE id = ?').run(String(accountId), existing.id);
    }
    if (p.token && /^EA[A-Za-z0-9_-]{20,}/.test(p.token)) {
      // Gắn luôn owner theo account chạy Lấy token — không để page có token mà mồ côi
      // (owner NULL làm watcher/webhook không biế tin về account nào — lỗi 2026-10-06)
      database.prepare("UPDATE inbox_sources SET access_token_encrypted = ?, status = 'ACTIVE', owner_account_id = COALESCE(owner_account_id, ?) WHERE id = ?")
        .run(encryptToken(p.token), accountId || null, existing.id);
      console.log(`[PageApi] 🔐 Đã lưu Page Access Token cho page ${p.pageId} (owner: ${accountId || existing.owner_account_id})`);
      syncPageTokenToCloud(p.pageId, p.name, p.token);
    }
    if (p.name && !/^Trang \d+$/.test(p.name)) {
      database.prepare('UPDATE inbox_sources SET display_name = ? WHERE id = ? AND display_name LIKE ?', database)
        .run(p.name, existing.id, 'Page %');
    }
  }
}

function clearPageTokens(accountId, database = getDb()) {
  database.prepare(
    "UPDATE inbox_sources SET access_token_encrypted = NULL WHERE source_type = 'page_messenger' AND owner_account_id = ?"
  ).run(String(accountId));
}

function removeAccountPages(accountId, database = getDb()) {
  const srcs = database.prepare(
    "SELECT id FROM inbox_sources WHERE source_type = 'page_messenger' AND owner_account_id = ?"
  ).all(String(accountId));
  let threads = 0;
  database.transaction(() => {
    for (const s of srcs) {
      threads += database.prepare('DELETE FROM threads WHERE source_id = ?').run(s.id).changes;
    }
    database.prepare(
      "DELETE FROM inbox_sources WHERE source_type = 'page_messenger' AND owner_account_id = ?"
    ).run(String(accountId));
  })();
  console.log(`[PageApi] 🗑️ Đã xóa ${srcs.length} page source + ${threads} hội thoại của account ${accountId} (app đã gỡ).`);
  return { sources: srcs.length, threads };
}

function knownPageIds(database = getDb()) {
  return database.prepare(
    "SELECT external_id FROM inbox_sources WHERE source_type = 'page_messenger'"
  ).all().map((r) => String(r.external_id));
}

function reclaimPages(accountId, pageIds, database = getDb()) {
  if (!accountId) return 0;
  let changed = 0;
  for (const pageId of pageIds || []) {
    if (!pageId) continue;
    const existing = database.prepare(
      "SELECT id, owner_account_id FROM inbox_sources WHERE source_type = 'page_messenger' AND external_id = ?"
    ).get(String(pageId));
    if (!existing || existing.owner_account_id === String(accountId)) continue;
    upsertPages(accountId, [{ pageId: String(pageId) }], database);
    changed++;
  }
  return changed;
}

function findAccountForPage(pageId, database = getDb()) {
  const rows = database.prepare("SELECT key, value FROM page_api_config WHERE key LIKE 'account:%'").all();
  for (const r of rows) {
    try {
      const j = JSON.parse(r.value);
      for (const app of (j.apps || [])) {
        if ((app.pages || []).some((p) => String(p.pageId) === String(pageId))) {
          return r.key.slice('account:'.length);
        }
      }
    } catch (_) {}
  }
  return null;
}

module.exports = {
  GRAPH_VERSION,
  GRAPH_BASE,
  CLOUD_SERVER_URL,
  GLOBAL_KEY,
  syncPageTokenToCloud,
  getDb,
  watcherLog,
  ensureSchema,
  readConfig,
  writeConfig,
  getOrCreateVerifyToken,
  getGlobalConfig,
  setBridgeUrl,
  appAdd,
  appGetLatest,
  appUpdate,
  appRemove,
  appList,
  appMergeScanned,
  upsertPages,
  listPages,
  savePages,
  clearPageTokens,
  removeAccountPages,
  knownPageIds,
  reclaimPages,
  findAccountForPage,
};
