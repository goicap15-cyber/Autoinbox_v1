const fs = require('fs');
const path = require('path');
const InboxSourceService = require('../InboxSourceService');
const { saveAvatarFromBase64OrUrl } = require('../../utils/avatarManager');
const { GRAPH_BASE, getDb, watcherLog } = require('./pageConfigStore');

async function graphGet(path, params, database = getDb()) {
  const url = new URL(`${GRAPH_BASE}/${path}`);
  for (const [k, v] of Object.entries(params || {})) {
    if (k !== 'access_token') url.searchParams.set(k, v);
  }
  url.searchParams.set('access_token', params.access_token);
  // TIMEOUT BẮT BUỘC: fetch treo (mạng chợp) không có timeout làm watcher
  // kẹt busy vĩnh viễn — mọi chu kỳ sau bị bỏ (lỗi 2026-10-06)
  const res = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(10000) });
  const data = await res.json().catch(() => ({}));
  return data;
}

async function fetchMessengerCustomerProfile(sourceId, psid, database = getDb()) {
  try {
    const token = InboxSourceService.getDecryptedToken(sourceId, database);
    if (!token) return null;
    const res = await graphGet(String(psid), {
      fields: 'first_name,last_name,profile_pic',
      access_token: token,
    }, database);
    if (!res || res.error) {
      if (res?.error) console.warn(`[PageApi] Lấy profile khách psid=${psid} lỗi:`, res.error.message);
      return null;
    }
    const name = [res.first_name, res.last_name].filter(Boolean).join(' ').trim() || null;
    const profilePic = typeof res.profile_pic === 'string' && res.profile_pic.startsWith('http') ? res.profile_pic : null;
    if (!name && !profilePic) return null;
    return { name, profile_pic: profilePic };
  } catch (err) {
    console.warn(`[PageApi] Lấy profile khách psid=${psid} lỗi:`, err.message);
    return null;
  }
}

const inFlightCustomerProfiles = new Set();

async function enrichPageContactProfile(threadId, sourceId, psid, io, database = getDb()) {
  const key = `${sourceId}:${psid}`;
  if (inFlightCustomerProfiles.has(key)) return;
  const existing = database.prepare('SELECT name FROM contacts WHERE thread_id = ?').get(threadId);
  if (existing?.name && existing.name !== 'Khách hàng') return;
  inFlightCustomerProfiles.add(key);
  try {
    const profile = await fetchMessengerCustomerProfile(sourceId, psid, database);
    if (!profile) return;
    let localAvatarPath = null;
    if (profile.profile_pic) {
      localAvatarPath = await saveAvatarFromBase64OrUrl(profile.profile_pic, threadId);
    }
    if (profile.name) {
      database.prepare('UPDATE threads SET contact_name = ? WHERE id = ?').run(profile.name, threadId);
    }
    database.prepare(`
      INSERT INTO contacts (thread_id, name, avatar_url)
      VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        name = COALESCE(excluded.name, contacts.name),
        avatar_url = COALESCE(excluded.avatar_url, contacts.avatar_url)
    `).run(threadId, profile.name, localAvatarPath);
    if (io) {
      io.emit('CONTACT_UPDATED', {
        thread_id: threadId,
        ...(profile.name ? { name: profile.name } : {}),
        ...(localAvatarPath ? { avatar_url: localAvatarPath } : {})
      });
    }
    console.log(`[PageApi] 👤 Profile khách psid=${psid} thread=${threadId}: name="${profile.name || '-'}" avatar=${localAvatarPath ? 'OK' : 'không tải được'}`);
  } finally {
    inFlightCustomerProfiles.delete(key);
  }
}

const pageProfileScrapeInFlight = new Map();

const PAGE_PROFILE_SCRAPE_INFLIGHT_MS = 60000;

function derivePageConvId(thread) {
  const ext = String(thread.external_thread_id || '').trim();
  const mExt = ext.match(/^t_(\d+)$/);
  if (mExt) return mExt[1];
  const url = String(thread.thread_url || '');
  const mInbox = url.match(/\/inbox\/(\d+)/);
  if (mInbox) return mInbox[1];
  const mParam = url.match(/[?&](?:selected_item_id|thread_id)=(\d+)/);
  if (mParam) return mParam[1];
  if (/^\d{6,}$/.test(ext)) return ext;
  return null;
}

function beginPageProfileScrape(thread, database = getDb()) {
  if (!thread || String(thread.source_type || '') !== 'page_messenger' || !thread.page_id) return null;
  const existing = database.prepare('SELECT profile_url FROM contacts WHERE thread_id = ?').get(thread.id);
  if (existing?.profile_url) return null;
  const convId = derivePageConvId(thread);
  if (!convId) return null;
  const threadId = String(thread.id);
  if (pageProfileScrapeInFlight.has(threadId)) return null;
  pageProfileScrapeInFlight.set(threadId, setTimeout(() => pageProfileScrapeInFlight.delete(threadId), PAGE_PROFILE_SCRAPE_INFLIGHT_MS));
  return {
    thread_id: threadId,
    page_id: String(thread.page_id),
    conv_id: convId,
    contact_name: thread.contact_name || null,
    thread_url: thread.thread_url || null
  };
}

function releasePageProfileScrape(threadId) {
  const key = String(threadId || '');
  const timer = pageProfileScrapeInFlight.get(key);
  if (timer) {
    clearTimeout(timer);
    pageProfileScrapeInFlight.delete(key);
  }
}

function isPlausibleFacebookProfileUrl(rawUrl) {
  const url = String(rawUrl || '').trim();
  if (!/^https:\/\/(www\.)?facebook\.com\//i.test(url)) return false;
  if (/login\.php|checkpoint|business\.facebook\.com|\/help\//i.test(url)) return false;
  return true;
}

function formatPageProfileScrapeError(reason) {
  switch (String(reason || '').toLowerCase()) {
    case 'nav_failed':
      return 'Không tìm thấy hội thoại này trên Business Suite.';
    case 'identity_mismatch':
      return 'Tên khách trên Business Suite chưa khớp với hội thoại này.';
    case 'panel_closed':
    case 'panel_no_profile_link':
      return 'Business Suite không hiển thị link trang cá nhân của khách này.';
    case 'page_busy':
      return 'Tab Business Suite đang bận xử lý hội thoại khác, hãy thử lại sau vài giây.';
    case 'timeout':
      return 'Quá thời gian chờ Business Suite tải trang.';
    case 'no_conv_id':
      return 'Hội thoại thiếu mã định danh để mở trên Business Suite.';
    case 'invalid_url':
      return 'Link cào được không phải trang cá nhân Facebook hợp lệ.';
    default:
      return 'Chưa lấy được link profile từ Business Suite. Vui lòng thử lại.';
  }
}

async function handlePageProfileScrapeResult(payload, io, database = getDb()) {
  const threadId = String(payload?.thread_id || '');
  if (!threadId) return { ok: false, reason: 'bad_request' };
  releasePageProfileScrape(threadId);
  const rawUrl = String(payload.profile_url || '').trim();
  if (!rawUrl) {
    const reason = payload.reason || 'no_profile_link';
    watcherLog('🔗 profile scrape thread=' + threadId + ' chưa bắt được link (reason=' + reason + ', attempts=' + (payload.attempts || 0) + ')');
    if (io) {
      io.emit('PAGE_PROFILE_SCRAPE_FAILED', {
        thread_id: threadId,
        reason,
        message: formatPageProfileScrapeError(reason),
      });
    }
    return { ok: false, reason };
  }
  if (!isPlausibleFacebookProfileUrl(rawUrl)) {
    watcherLog('🔗 profile scrape thread=' + threadId + ' URL bất thường, bỏ qua: ' + rawUrl.slice(0, 120));
    if (io) {
      io.emit('PAGE_PROFILE_SCRAPE_FAILED', {
        thread_id: threadId,
        reason: 'invalid_url',
        message: formatPageProfileScrapeError('invalid_url'),
      });
    }
    return { ok: false, reason: 'invalid_url' };
  }
  const threadNameRow = database.prepare('SELECT contact_name FROM threads WHERE id = ?').get(threadId);
  const realThreadName = threadNameRow?.contact_name && !/^khách hàng(?:\s*\([^)]*\))?$/i.test(String(threadNameRow.contact_name).trim())
    ? String(threadNameRow.contact_name).trim()
    : null;
  database.prepare(`
    INSERT INTO contacts (thread_id, name, profile_url)
    VALUES (?, COALESCE(?, 'Khách hàng'), ?)
    ON CONFLICT(thread_id) DO UPDATE SET
      profile_url = excluded.profile_url,
      name = CASE
        WHEN ? IS NOT NULL AND (contacts.name IS NULL OR TRIM(contacts.name) = '' OR contacts.name = 'Khách hàng' OR contacts.name LIKE 'Khách hàng (%')
        THEN ?
        ELSE contacts.name
      END
  `).run(threadId, realThreadName, rawUrl, realThreadName, realThreadName);
  if (io) {
    io.emit('CONTACT_UPDATED', { thread_id: threadId, profile_url: rawUrl });
  }
  watcherLog('🔗 profile scrape thread=' + threadId + ': lưu link ' + rawUrl);
  return { ok: true };
}

const PERMANENT_PAGE_TOKEN_ERROR_PATTERNS = [
  'error validating access token',
  'error validating application',
  'application has been deleted',
  'session has been invalidated',
  'session has expired',
];

function isPermanentPageTokenError(graphError) {
  if (!graphError || typeof graphError !== 'object') return false;
  const code = Number(graphError.code);
  if (code === 190 || code === 102) return true;
  const msg = String(graphError.message || '').toLowerCase();
  if (!msg) return false;
  return PERMANENT_PAGE_TOKEN_ERROR_PATTERNS.some((p) => msg.includes(p));
}

async function sendPageMessage(sourceId, recipientPsid, text, database = getDb()) {
  const token = InboxSourceService.getDecryptedToken(sourceId, database);
  if (!token) {
    return { success: false, error: 'Page chưa có Page Access Token. Hãy chạy "Lấy token & Đăng ký" trong modal Fanpage.', errorCode: 'NO_PAGE_TOKEN' };
  }
  const source = InboxSourceService.getSourceById(sourceId, database);
  if (!source) return { success: false, error: 'Không tìm thấy Page source.', errorCode: 'SOURCE_NOT_FOUND' };

  const body = {
    recipient: { id: String(recipientPsid) },
    message: { text: String(text || '') },
    messaging_type: 'RESPONSE',
    access_token: token,
  };
  const res = await fetch(`${GRAPH_BASE}/${source.external_id}/messages`, {
    method: 'POST',
    signal: AbortSignal.timeout(20000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (data.error) {
    if (isPermanentPageTokenError(data.error)) {
      try {
        InboxSourceService.updateSourceStatus(source.id, 'TOKEN_EXPIRED', database);
      } catch (_) {}
    }
    // Meta xác nhận ngoài cửa sổ 24h (tính từ tin cuối CỦA KHÁCH): code 10 /
    // subcode 2018001. Cờ fallbackToDom để luồng gửi chuyển sang DOM Business Suite.
    const outside24h = data.error.code === 10 && data.error.error_subcode === 2018001;
    console.warn(`[PageApi] Gửi tin lỗi cho page ${source.external_id}:`, data.error.message);
    return {
      success: false,
      error: data.error.error_data?.message || data.error.message || 'Graph API lỗi không rõ',
      errorCode: data.error.code ? `GRAPH_${data.error.code}` : 'GRAPH_ERROR',
      errorSubcode: data.error.error_subcode || null,
      fallbackToDom: outside24h,
      reason: outside24h ? 'OUTSIDE_24H' : null,
    };
  }
  return { success: true, messageId: data.message_id || null, recipientId: data.recipient_id || null };
}

async function sendPageAttachment(sourceId, recipientPsid, attachment, database = getDb()) {
  const token = InboxSourceService.getDecryptedToken(sourceId, database);
  if (!token) {
    return { success: false, error: 'Page chưa có Page Access Token. Hãy chạy "Lấy token & Đăng ký" trong modal Fanpage.', errorCode: 'NO_PAGE_TOKEN' };
  }
  const source = InboxSourceService.getSourceById(sourceId, database);
  if (!source) return { success: false, error: 'Không tìm thấy Page source.', errorCode: 'SOURCE_NOT_FOUND' };

  const localPath = attachment?.local_path || attachment?.storage_path || '';
  if (!localPath || !fs.existsSync(localPath)) {
    return { success: false, error: 'Không tìm thấy tệp đính kèm trên máy chủ.', errorCode: 'ATTACHMENT_UNAVAILABLE' };
  }

  const mimeType = String(attachment?.mime_type || 'application/octet-stream').toLowerCase();
  const rawType = String(attachment?.media_type || '').toLowerCase();
  const fbType = (rawType === 'image' || mimeType.startsWith('image/'))
    ? 'image'
    : (rawType === 'video' || mimeType.startsWith('video/'))
      ? 'video'
      : (rawType === 'audio' || mimeType.startsWith('audio/'))
        ? 'audio'
        : 'file';

  const fileBytes = fs.readFileSync(localPath);
  const fileName = String(attachment?.name || attachment?.safe_name || path.basename(localPath) || 'attachment');
  const form = new FormData();
  form.append('recipient', JSON.stringify({ id: String(recipientPsid) }));
  form.append('messaging_type', 'RESPONSE');
  form.append('message', JSON.stringify({
    attachment: {
      type: fbType,
      payload: { is_reusable: true }
    }
  }));
  form.append('filedata', new Blob([fileBytes], { type: mimeType }), fileName);
  form.append('access_token', token);

  const timeoutMs = fbType === 'video' ? 180000 : 60000;
  const res = await fetch(`${GRAPH_BASE}/${source.external_id}/messages`, {
    method: 'POST',
    signal: AbortSignal.timeout(timeoutMs),
    body: form,
  });
  const data = await res.json().catch(() => ({}));
  if (data.error) {
    if (isPermanentPageTokenError(data.error)) {
      try {
        InboxSourceService.updateSourceStatus(source.id, 'TOKEN_EXPIRED', database);
      } catch (_) {}
    }
    const outside24h = data.error.code === 10 && data.error.error_subcode === 2018001;
    console.warn(`[PageApi] Gửi media (${fbType}) lỗi cho page ${source.external_id}:`, data.error.message);
    return {
      success: false,
      error: data.error.error_data?.message || data.error.message || 'Graph API lỗi không rõ khi gửi file',
      errorCode: data.error.code ? `GRAPH_${data.error.code}` : 'GRAPH_ERROR',
      errorSubcode: data.error.error_subcode || null,
      fallbackToDom: outside24h,
      reason: outside24h ? 'OUTSIDE_24H' : null,
    };
  }
  return { success: true, messageId: data.message_id || null, recipientId: data.recipient_id || null };
}

function bareThreadId(threadId) {
  return String(threadId || '').includes(':') ? String(threadId).split(':').pop() : String(threadId || '');
}

const PAGE_REPLY_WINDOW_MS = 24 * 3600 * 1000;

function getLastCustomerMessageAt(threadId, database = getDb()) {
  const row = database.prepare(
    'SELECT MAX(timestamp_ms) AS last_ts FROM messages WHERE thread_id = ? AND is_outgoing = 0'
  ).get(threadId);
  const lastTs = row && row.last_ts ? Number(row.last_ts) : 0;
  return lastTs > 0 ? lastTs : null;
}

function classifyReplyWindow(threadId, database = getDb()) {
  const lastCustomerMessageAt = getLastCustomerMessageAt(threadId, database);
  if (lastCustomerMessageAt == null) return { status: 'unknown', lastCustomerMessageAt: null };
  const status = Date.now() - lastCustomerMessageAt > PAGE_REPLY_WINDOW_MS ? 'outside' : 'within';
  return { status, lastCustomerMessageAt };
}

const PAGE_SUBSCRIBE_FIELDS = ['messages', 'messaging_postbacks', 'message_reads', 'message_deliveries', 'message_reactions', 'messaging_referrals'];

async function subscribePage(sourceId, database = getDb()) {
  const source = InboxSourceService.getSourceById(sourceId, database);
  const token = InboxSourceService.getDecryptedToken(sourceId, database);
  if (!source || !token) return { ok: false, reason: 'NO_TOKEN' };
  try {
    const res = await fetch(`${GRAPH_BASE}/${source.external_id}/subscribed_apps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ subscribed_fields: PAGE_SUBSCRIBE_FIELDS.join(','), access_token: token }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.error) {
      console.warn(`[PageApi] Subscribe page ${source.external_id} lỗi:`, data.error.message);
      return { ok: false, reason: data.error.message };
    }
    console.log(`[PageApi] ✅ Page ${source.external_id} đã đăng ký webhook fields: ${PAGE_SUBSCRIBE_FIELDS.join(', ')}`);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

async function resubscribeAllPages(database = getDb()) {
  const sources = database.prepare(`
    SELECT id FROM inbox_sources
    WHERE source_type = 'page_messenger' AND status = 'ACTIVE' AND access_token_encrypted IS NOT NULL
  `).all();
  let ok = 0;
  for (const s of sources) {
    const r = await subscribePage(s.id, database).catch(() => ({ ok: false }));
    if (r && r.ok) ok++;
  }
  console.log(`[PageApi] 📡 Re-subscribe webhook fields: ${ok}/${sources.length} page OK.`);
  return { total: sources.length, ok };
}

module.exports = {
  graphGet,
  fetchMessengerCustomerProfile,
  enrichPageContactProfile,
  derivePageConvId,
  beginPageProfileScrape,
  releasePageProfileScrape,
  isPlausibleFacebookProfileUrl,
  formatPageProfileScrapeError,
  handlePageProfileScrapeResult,
  isPermanentPageTokenError,
  sendPageMessage,
  sendPageAttachment,
  bareThreadId,
  PAGE_REPLY_WINDOW_MS,
  getLastCustomerMessageAt,
  classifyReplyWindow,
  subscribePage,
  resubscribeAllPages,
};
