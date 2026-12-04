const InboxSourceService = require('../InboxSourceService');
const ConversationRepository = require('../../repositories/ConversationRepository');
const { isKnownPageSystemNotice } = require('../../utils/pageSystemNotice');
const { isSystemOrMetadataText } = require('../../utils/textFilter');
const {
  getDb,
  watcherLog,
  GLOBAL_KEY,
  readConfig,
  getGlobalConfig,
  getOrCreateVerifyToken,
  findAccountForPage,
} = require('./pageConfigStore');
const {
  graphGet,
  enrichPageContactProfile,
  subscribePage,
  isPermanentPageTokenError,
} = require('./pageGraphClient');
const {
  alignPageThreadFromStoredMessages,
  captureContactLeads,
  captureLeadInfoFromGraph,
  startOfTodayMs,
  insertGraphMessage,
  resequenceThreadByTimestamp,
  enrichAttachmentUrls,
  backfillMediaUrlOnExistingRow,
} = require('./pageLeadAndMessageIngest');

async function backfillConversations(sourceId, io, options = {}, database = getDb()) {
  const source = InboxSourceService.getSourceById(sourceId, database);
  const token = InboxSourceService.getDecryptedToken(sourceId, database);
  if (!source || !token) return { ok: false, reason: 'NO_TOKEN' };
  const pageId = String(source.external_id);
  // account_id nullable từ 2026-10-07: page mồ côi (chưa có chủ) thì KHÔNG đổ
  // pageId vào account_id — trước đây fallback này gây FOREIGN KEY constraint
  // failed (pageId không phải account thật) và mất toàn bộ tin.
  const accountId = source.owner_account_id ? String(source.owner_account_id) : null;
  const convLimit = Number(options.convLimit || 25);

  // Thread của source này thuộc về chủ HIỆN HÀNH — re-point những thread trước
  // đây bị bind vào account khác (vd account test cũ đã ngắt), nếu không CRM
  // sẽ không hiện hội thoại ở inbox của account đang dùng (báo lỗi 2026-10-06:
  // backfill về đủ 55 tin nhưng account_id là account cũ nên không thấy gì).
  if (accountId) {
    database.prepare(
      'UPDATE threads SET account_id = ? WHERE source_id = ? AND (account_id IS NULL OR account_id != ?)'
    ).run(accountId, source.id, accountId);
  }

  // Đảm bảo page đã đăng ký webhook (tin khách mới về được) — idempotent, gọi lại không hại
  const sub = await subscribePage(sourceId, database);
  if (!sub.ok) console.warn(`[PageApi] Backfill tiếp tục dù subscribe lỗi: ${sub.reason}`);

  // Cập nhật tên page thật từ Graph (tên bóc từ DOM có khi là chữ UI như "Xem Thêm")
  try {
    const me = await graphGet('me', { fields: 'name,picture.type(normal)', access_token: token }, database);
    if (me?.name && InboxSourceService.isValidPageDisplayName(me.name) && me.name !== source.display_name) {
      database.prepare('UPDATE inbox_sources SET display_name = ? WHERE id = ?').run(me.name, source.id);
      source.display_name = me.name;
      console.log(`[PageApi] 🏷️ Cập nhật tên page ${pageId}: "${me.name}"`);
    }
    const picUrl = me?.picture?.data?.url;
    if (picUrl && picUrl !== source.avatar_url) {
      database.prepare('UPDATE inbox_sources SET avatar_url = ? WHERE id = ?').run(picUrl, source.id);
      source.avatar_url = picUrl;
      console.log(`[PageApi] 🖼️ Cập nhật avatar page ${pageId}`);
    }
  } catch (_) { /* không có tên mới thì giữ tên cũ */ }

  try {
    const convData = await graphGet(`${pageId}/conversations`, {
      fields: 'id,participants,updated_time,message_count,link',
      limit: String(convLimit),
      access_token: token,
    }, database);
    if (convData.error) {
      if (isPermanentPageTokenError(convData.error)) {
        markPageTokenExpired(source, convData.error.message, io, database);
      } else {
        console.warn(`[PageApi] Backfill hội thoại lỗi page=${pageId}:`, convData.error.message);
      }
      return { ok: false, reason: convData.error.message };
    }

    let convCount = 0;
    let insertedNew = 0;
    for (const conv of (convData.data || [])) {
      try {
        const participant = (conv.participants?.data || []).find((p) => String(p.id) !== pageId);
        const contactPsid = participant?.id;
        if (!contactPsid) continue;

        // Bare-first policy: repo quyết định id cuối (bare psid hoặc page:<pid>:<psid>)
        const thread = ConversationRepository.upsertThread({
          id: String(contactPsid),
          account_id: accountId,
          source_id: source.id,
          external_thread_id: String(contactPsid),
          contact_name: participant?.name || null,
          is_unread: 0,
          thread_url: conv.link || null,
        }, database);
        if (!thread) continue;
        if (!thread.source_id) {
          database.prepare('UPDATE threads SET source_id = ? WHERE id = ?').run(source.id, thread.id);
        }

        const msgData = await graphGet(`${conv.id}/messages`, {
          fields: 'id,message,from,created_time,attachments{mime_type,image_url,video_url,audio_url,file_url}',
          limit: '50',
          access_token: token,
        }, database);
        if (msgData.error) continue;

        for (const msg of (msgData.data || []).reverse()) {
          await enrichAttachmentUrls(msg, token, database);
          const inserted = insertGraphMessage(thread.id, source, msg, database, { markUnread: false, io });
          if (inserted != null) insertedNew++;
          else if (backfillMediaUrlOnExistingRow(msg, database)) insertedNew++;
        }
        alignPageThreadFromStoredMessages(thread.id, database);
        const lastMsg = null;
        if (lastMsg) {
          ConversationRepository.alignThreadActivity(
            thread.id,
            (lastMsg.message || '[Đính kèm]').substring(0, 200),
            lastMsg.created_time ? new Date(lastMsg.created_time).getTime() : 0,
            database
          );
        }
        convCount++;
      } catch (convErr) {
        console.warn(`[PageApi] Backfill 1 hội thoại lỗi:`, convErr.message);
      }
    }
    console.log(`[PageApi] ✅ Backfill page=${pageId}: ${convCount} hội thoại`);
    // Chỉ bắn event khi CÓ tin mới — tránh đẩy list refresh vô nghĩa mỗi chu kỳ
    if (io && insertedNew > 0) io.emit('THREAD_LIST_UPDATED', { account_id: accountId, new_messages: insertedNew });
    return { ok: true, count: convCount, newMessages: insertedNew };
  } catch (err) {
    console.warn(`[PageApi] Backfill thất bại page=${pageId}:`, err.message);
    return { ok: false, reason: err.message };
  }
}

function handleWebhookBody(body, io, database = getDb()) {
  const result = { processed: 0, errors: 0 };
  if (!body || body.object !== 'page') return result;

  for (const entry of (body.entry || [])) {
    const pageId = String(entry.id || '');
    let source = InboxSourceService.getSourceByExternalId('page_messenger', pageId, database);
    if (!source) {
      // TỰ HỒI PHỤC: khách nhắn page chưa có trong CRM (mới, hoặc bị dọn khi
      // gỡ app) — tự tạo source + gắn owner về account ACTIVE duy nhất (nếu
      // rõ ràng) để tin KHÔNG BAO GIỜ bị bỏ qua (báo lỗi 2026-10-06: user mới
      // nhắn lên page không thấy đồng bộ).
      console.warn(`[PageApi] 🩹 Webhook cho page chưa có source (${pageId}) — tự tạo và tiếp nhận tin.`);
      InboxSourceService.ensurePageSource({ pageId, pageName: 'Page ' + pageId }, database);
      source = InboxSourceService.getSourceByExternalId('page_messenger', pageId, database);
    }
    if (source && !source.owner_account_id) {
      const resolved = findAccountForPage(pageId, database) || (() => { const a = database.prepare("SELECT id FROM accounts WHERE status = 'ACTIVE' OR status IS NULL").all(); return a.length === 1 ? String(a[0].id) : null; })();
      if (resolved) {
        database.prepare('UPDATE inbox_sources SET owner_account_id = ? WHERE id = ? AND owner_account_id IS NULL')
          .run(String(resolved), source.id);
        console.log('[PageApi] 🔗 Tự gắn owner ' + resolved + ' cho page ' + pageId);
      }
    }
    if (!source) {
      console.warn(`[PageApi] Nhận webhook cho page chưa kết nối: ${pageId} — bỏ qua.`);
      result.errors++;
      continue;
    }
    if (source.status && source.status !== 'ACTIVE') {
      // Page bị user ngắt (DISCONNECTED) hoặc token chết (TOKEN_EXPIRED):
      // Meta vẫn đẩy webhook vì app chưa gỡ khỏi page — phải chặn ingest,
      // không để tin mới lọt vào nguồn đã ngắt (giống watcher/backfill).
      console.log(`[PageApi] Webhook cho page ${pageId} đang ${source.status} — bỏ qua.`);
      continue;
    }
    for (const event of (entry.messaging || [])) {
      try {
        applyAdReferral(event, source, io, database);
        const out = processMessagingEvent(event, source, io, database);
        if (out) result.processed++;
      } catch (err) {
        console.error('[PageApi] Lỗi xử lý webhook event:', err.message);
        result.errors++;
      }
    }
  }
  return result;
}

function buildAdPostLink(referral, pageId) {
  if (!referral) return null;
  const ctx = referral.ads_context_data || {};
  const postId = String(ctx.post_id || referral.post_id || '').trim();
  const adId = String(referral.ad_id || ctx.ad_id || '').trim();
  if (postId) {
    if (postId.includes('_')) {
      const [owner, story] = postId.split('_');
      return `https://www.facebook.com/permalink.php?story_fbid=${encodeURIComponent(story)}&id=${encodeURIComponent(owner)}`;
    }
    if (pageId) {
      return `https://www.facebook.com/permalink.php?story_fbid=${encodeURIComponent(postId)}&id=${encodeURIComponent(String(pageId))}`;
    }
  }
  if (adId) return `https://www.facebook.com/ads/library/?id=${encodeURIComponent(adId)}`;
  return null;
}

function applyAdReferral(event, source, io, database) {
  try {
    const referral = event.referral || event.postback?.referral || event.message?.referral || null;
    if (!referral || String(referral.source || '').toUpperCase() !== 'ADS') return false;
    const contactPsid = String(event.sender?.id || '');
    if (!contactPsid) return false;
    const ctx = referral.ads_context_data || {};
    const link = buildAdPostLink(referral, source.external_id);
    const title = String(ctx.ad_title || '').trim();
    const photo = String(ctx.photo_url || ctx.picture || '').trim();
    if (!link && !title && !photo) return false;
    const thread = ensurePageThread(source, contactPsid, null, database);
    if (!thread) return false;
    database.prepare(`
      UPDATE threads SET
        ad_post_link = COALESCE(NULLIF(?, ''), ad_post_link),
        ad_title = COALESCE(NULLIF(?, ''), ad_title),
        ad_photo_url = COALESCE(NULLIF(?, ''), ad_photo_url)
      WHERE id = ?
    `).run(link || '', title, photo, thread.id);
    console.log('[PageApi] 📣 Referral quảng cáo: thread=' + thread.id + ' link=' + (link || '(không rõ)'));
    if (io) io.emit('THREAD_LIST_UPDATED', { thread_id: thread.id, account_id: thread.account_id });
    return true;
  } catch (err) {
    console.warn('[PageApi] Lỗi xử lý referral quảng cáo: ' + (err && err.message));
    return false;
  }
}

const pageThreadCache = new Map();

const pageThreadCacheWarming = new Set();

const loggedConvLinks = new Set();

const MAX_PAGE_THREAD_CACHE = 10000;

function rememberPageThread(sourceId, psid, threadId) {
  if (!sourceId || !psid || !threadId) return;
  if (pageThreadCache.size > MAX_PAGE_THREAD_CACHE) pageThreadCache.clear();
  pageThreadCache.set(String(sourceId) + ':' + String(psid), String(threadId));
}

function resolveConvLinkedThread(source, convId, database) {
  const raw = String(convId || '').trim();
  const convKey = raw.replace(/^t_/, '');
  if (!raw || !convKey) return null;
  const candidates = [raw, 't_' + convKey, convKey];
  return database.prepare(`
    SELECT id, COALESCE(external_thread_id, id) AS external_thread_id FROM threads
    WHERE source_id = ? AND (id IN (?, ?, ?) OR COALESCE(external_thread_id, '') IN (?, ?, ?))
    LIMIT 1
  `).get(source.id, ...candidates, ...candidates) || null;
}

async function warmPageThreadCache(source, contactPsid, fallbackThreadId, database) {
  const cacheKey = source.id + ':' + contactPsid;
  try {
    const token = InboxSourceService.getDecryptedToken(source.id, database);
    if (!token) return;
    const data = await graphGet(source.external_id + '/conversations', {
      user_id: contactPsid,
      fields: 'id',
      limit: '1',
      access_token: token,
    }, database);
    if (data.error) return;
    const convId = data.data?.[0]?.id;
    if (convId) {
      const linked = resolveConvLinkedThread(source, convId, database);
      if (linked) {
        rememberPageThread(source.id, contactPsid, linked.id);
        console.log('[PageApi] 🔗 webhook psid=' + contactPsid + ' → thread cũ ' + linked.id + ' (conv=' + convId + ', page=' + source.external_id + ')');
        return;
      }
    }
    if (fallbackThreadId) rememberPageThread(source.id, contactPsid, fallbackThreadId);
  } catch (_) {
    // mạng/token lỗi — event sau sẽ warm lại
  } finally {
    pageThreadCacheWarming.delete(cacheKey);
  }
}

function processMessagingEvent(event, source, io, database) {
  const message = event.message;
  if (!message) return null;
  const pageId = String(source.external_id);
  const senderPsid = String(event.sender?.id || 'unknown');
  const isEcho = Boolean(message.is_echo);
  const isOutgoing = isEcho || senderPsid === pageId;
  const contactPsid = isOutgoing ? String(event.recipient?.id || '') : senderPsid;
  if (!contactPsid) return null;
  const text = message.text || '';
  const rawEventTs = Number(event.timestamp || Date.now());
  const ts = (Number.isFinite(rawEventTs) && rawEventTs > 0) ? Math.min(rawEventTs, Date.now() + 60000) : Date.now();
  const hasWebhookAtt = Array.isArray(message.attachments) && message.attachments.some((a) => a && a.payload && a.payload.url);
  const trimmedWebhookText = String(text || '').trim();
  if (!hasWebhookAtt && (!trimmedWebhookText || isKnownPageSystemNotice(trimmedWebhookText) || isSystemOrMetadataText(trimmedWebhookText))) {
    return null;
  }

  // B2: tra cache ấm trước — watcher/warm đã ghim thread cũ t_<conv> cho psid
  // này thì tin đổ thẳng vào thread cũ, không tạo twin psid nữa. Cache trượt
  // thì rơi về logic psid cũ và kích hoạt warm (fire-and-forget) cho event sau.
  const cacheKey = source.id + ':' + contactPsid;
  let cachedThread = pageThreadCache.has(cacheKey)
    ? ConversationRepository.getThread(pageThreadCache.get(cacheKey), database)
    : null;
  if (cachedThread && String(cachedThread.source_id || '') !== String(source.id)) cachedThread = null;
  if (!cachedThread) {
    const bySender = database.prepare("SELECT t.id, t.source_id, t.account_id, COALESCE(t.external_thread_id, t.id) AS external_thread_id FROM threads t JOIN messages m ON m.thread_id = t.id WHERE t.source_id = ? AND m.sender_id = ? ORDER BY m.id DESC LIMIT 1").get(source.id, contactPsid);
    if (bySender) { cachedThread = bySender; rememberPageThread(source.id, contactPsid, bySender.id); }
  }

  // Đa page / đa account: cùng một khách có thể nhắn NHIỀU page (thậm chí
  // qua account khác) — thread bare psid đã tồn tại ở nguồn KHÁC thì buộc
  // namespacing page:<pageId>:<psid> ngay từ đầu, tránh INSERT trùng khóa.
  let threadId = contactPsid;
  let externalThreadId = contactPsid;
  if (cachedThread) {
    threadId = cachedThread.id;
    // external_thread_id thật của thread cũ (t_...): khiến upsertThread khớp
    // đúng row thread cũ, không đụng thread psid nào khác trong cùng source.
    externalThreadId = String(cachedThread.external_thread_id || cachedThread.id);
  } else {
    const clash = database.prepare(
      "SELECT id, source_id, account_id FROM threads WHERE id = ? OR COALESCE(external_thread_id, '') = ?"
    ).get(contactPsid, contactPsid);
    if (clash && String(clash.source_id || '') !== String(source.id)) {
      threadId = 'page:' + pageId + ':' + contactPsid;
    }
  }

  const thread = ConversationRepository.upsertThread({
    id: threadId,
    account_id: source.owner_account_id || null,
    source_id: source.id,
    external_thread_id: externalThreadId,
    contact_name: null,
    last_message: (trimmedWebhookText || (hasWebhookAtt ? '[Đính kèm]' : '')).substring(0, 200) || null,
    is_unread: isOutgoing ? 0 : undefined,
  }, database);
  if (!thread) return null;
  rememberPageThread(source.id, contactPsid, thread.id);
  if (!cachedThread && !pageThreadCacheWarming.has(cacheKey)) {
    pageThreadCacheWarming.add(cacheKey);
    warmPageThreadCache(source, contactPsid, thread.id, database);
  }
  if (!thread.source_id) {
    database.prepare('UPDATE threads SET source_id = ? WHERE id = ?').run(source.id, thread.id);
  }
  // Fire-and-forget: tự skip nếu contacts đã có tên thật hoặc đang fetch
  enrichPageContactProfile(thread.id, source.id, contactPsid, io, database).catch(() => {});
  // Thread của source thuộc về chủ hiện hành — re-point nếu trước đây bị bind
  // vào account khác (account test cũ), ngược lại tin đổ vào account chết và
  // inbox của account đang dùng không thấy gì. Page chưa có chủ thì giữ nguyên.
  const webhookOwnerId = source.owner_account_id ? String(source.owner_account_id) : null;
  if (webhookOwnerId) {
    database.prepare(
      'UPDATE threads SET account_id = ? WHERE id = ? AND (account_id IS NULL OR account_id != ?)'
    ).run(webhookOwnerId, thread.id, webhookOwnerId);
  }

  // ECHO = page gửi tin TRỰC TIẾP từ Messenger (không qua CRM) — phải ghi lại,
  // không bỏ qua. Tin gửi TỪ CRM đã có row pending: đối soát theo nội dung
  // ±5 phút rồi gắn mid thật; không khớp row nào thì ghi tin mới.
  if (isEcho) {
    const existing = database.prepare(`
      SELECT id, fb_message_id, delivery_status FROM messages WHERE thread_id = ? AND is_outgoing = 1 AND content = ?
        AND ABS(COALESCE(timestamp_ms, 0) - ?) <= 300000
      ORDER BY (delivery_status = 'pending') DESC, id DESC LIMIT 1
    `).get(thread.id, text, ts);
    if (existing) {
      if (String(existing.fb_message_id || '').startsWith('pending_') || existing.delivery_status !== 'sent') {
        database.prepare(`
          UPDATE messages SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL WHERE id = ?
        `).run(message.mid, existing.id);
        const row = database.prepare('SELECT * FROM messages WHERE id = ?').get(existing.id);
        if (io) io.emit('NEW_MESSAGE', { ...row, thread_id: thread.id, account_id: thread.account_id, source_id: source.id, source_type: 'page_messenger' });
      }
      return null;
    }
  }

  const insertId = insertGraphMessage(thread.id, source, {
    id: message.mid,
    message: text,
    from: { id: senderPsid },
    created_time: new Date(ts).toISOString(),
    attachments: message.attachments ? { data: message.attachments.map((a) => ({
      mime_type: a.type === 'image' ? 'image/*' : a.type === 'video' ? 'video/*' : a.type === 'audio' ? 'audio/*' : 'application/octet-stream',
      image_url: a.payload?.url || null,
      video_url: a.payload?.url || null,
      audio_url: a.payload?.url || null,
      file_url: a.payload?.url || null,
    })) } : undefined,
  }, database, { senderId: senderPsid, markUnread: !isOutgoing, io });

  if (insertId == null) return null; // trùng mid — đã có

  const savedRow = database.prepare('SELECT * FROM messages WHERE id = ?').get(insertId);
  const messageData = {
    ...savedRow,
    thread_id: thread.id,
    account_id: thread.account_id,
    source_id: source.id,
    source_type: 'page_messenger',
    source_name: source.display_name,
    page_id: pageId,
  };
  console.log('[PageApi] 💬 Tin Page mới: mid=' + message.mid + ' thread=' + thread.id + ' page=' + pageId + (isEcho ? ' (echo)' : ''));
  if (io) {
    io.emit('NEW_MESSAGE', messageData);
    const allThreadMsgs = database.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sequence_order, id) ASC, id ASC').all(thread.id);
    io.emit('THREAD_MESSAGES_UPDATED', { thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, messages: allThreadMsgs, authoritative: true });
    io.emit('THREAD_LIST_UPDATED', { thread_id: thread.id, account_id: thread.account_id });
  }
  return messageData;
}

let pollTimer = null;

let polling = false;

function startBridgePolling(io, database = getDb(), intervalMs = 2000) {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      const g = readConfig(GLOBAL_KEY, database);
      if (!g.bridge_url) return;
      // Token luôn chuẩn hóa theo .env (getOrCreateVerifyToken tự ghi đè KV cũ)
      const token = getOrCreateVerifyToken(database);
      const url = `${g.bridge_url}?key=${encodeURIComponent(token)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      const events = Array.isArray(data?.events) ? data.events : [];
      for (const ev of events) {
        const body = ev?.body;
        if (!body || body.object !== 'page') continue;
        try { handleWebhookBody(body, io, database); } catch (_) {}
      }
    } catch (_) {
      // hosting tạm không tới được — im lặng, chu kỳ sau thử lại
    } finally {
      polling = false;
    }
  }, intervalMs);
  console.log(`[PageApi] 🌉 Đã bật poller cầu nối hosting (mỗi ${intervalMs / 1000}s).`);
}

function stopBridgePolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

let pageWatcherTimer = null;

let pageWatcherBusy = false;

const pageWatcherState = new Map();

function ensurePageThread(source, contactPsid, contactName, database, { convId } = {}) {
  // B1: biết conv id (watcher) → tra thread cũ t_<conv> trước. Thấy thì ghi
  // thẳng vào thread cũ — hết tạo twin psid song song với hội thoại trên web.
  const linked = convId ? resolveConvLinkedThread(source, convId, database) : null;
  if (linked) {
    const incomingName = String(contactName || '').trim();
    database.prepare(
      'UPDATE threads SET contact_name = COALESCE(?, contact_name) WHERE id = ?'
    ).run(incomingName && incomingName !== 'Khách hàng' ? incomingName : null, linked.id);
    const linkedThread = ConversationRepository.getThread(linked.id, database);
    if (!linkedThread) return null;
    rememberPageThread(source.id, contactPsid, linkedThread.id);
    const linkLogKey = convId + '→' + linkedThread.id;
    if (!loggedConvLinks.has(linkLogKey)) {
      if (loggedConvLinks.size > 5000) loggedConvLinks.clear();
      loggedConvLinks.add(linkLogKey);
      watcherLog('🔗 conv=' + convId + ' → thread cũ ' + linkedThread.id + ' (psid=' + contactPsid + ')');
    }
    enrichPageContactProfile(linkedThread.id, source.id, contactPsid, null, database).catch(() => {});
    const linkedOwnerId = source.owner_account_id ? String(source.owner_account_id) : null;
    if (linkedOwnerId) {
      database.prepare(
        'UPDATE threads SET account_id = ? WHERE id = ? AND (account_id IS NULL OR account_id != ?)'
      ).run(linkedOwnerId, linkedThread.id, linkedOwnerId);
    }
    return linkedThread;
  }
  let threadId = contactPsid;
  const clash = database.prepare(
    "SELECT id, source_id FROM threads WHERE id = ? OR COALESCE(external_thread_id, '') = ?"
  ).get(contactPsid, contactPsid);
  if (clash && String(clash.source_id || '') !== String(source.id)) {
    threadId = 'page:' + source.external_id + ':' + contactPsid;
  }
  const thread = ConversationRepository.upsertThread({
    id: threadId,
    account_id: source.owner_account_id || null,
    source_id: source.id,
    external_thread_id: contactPsid,
    contact_name: contactName || null,
    is_unread: 0,
  }, database);
  if (!thread) return null;
  rememberPageThread(source.id, contactPsid, thread.id);
  if (!thread.source_id) {
    database.prepare('UPDATE threads SET source_id = ? WHERE id = ?').run(source.id, thread.id);
  }
  // Watcher/referral không emit trực tiếp — persist; UI tự nạp ở lần refresh
  enrichPageContactProfile(thread.id, source.id, contactPsid, null, database).catch(() => {});
  // owner_account_id bắt buộc phải là account THẬT — FK threads.account_id → accounts.id.
  // Watcher từng SELECT thiếu cột owner_account_id khiến fallback ID page đổ vào
  // account_id → FOREIGN KEY constraint failed, mất toàn bộ tin (lỗi 2026-10-06).
  const ownerId = source.owner_account_id ? String(source.owner_account_id) : null;
  if (ownerId) {
    database.prepare(
      'UPDATE threads SET account_id = ? WHERE id = ? AND (account_id IS NULL OR account_id != ?)'
    ).run(ownerId, thread.id, ownerId);
  }
  return thread;
}



let pageWatcherCycleStartedAt = 0;

const PAGE_WATCHER_BACKOFF_STEPS_MS = [15000, 30000, 60000, 120000, 300000];
const pageWatcherBackoff = new Map();

function isPageBackedOff(sourceId, now = Date.now()) {
  const entry = pageWatcherBackoff.get(sourceId);
  return Boolean(entry && entry.retryAt > now);
}

function recordTransientPageError(sourceId, now = Date.now()) {
  const prev = pageWatcherBackoff.get(sourceId);
  const failures = (prev ? prev.failures : 0) + 1;
  const idx = Math.min(failures - 1, PAGE_WATCHER_BACKOFF_STEPS_MS.length - 1);
  const delayMs = PAGE_WATCHER_BACKOFF_STEPS_MS[idx];
  pageWatcherBackoff.set(sourceId, { failures, retryAt: now + delayMs });
  return delayMs;
}

function clearPageBackoff(sourceId) {
  pageWatcherBackoff.delete(sourceId);
}

function markPageTokenExpired(source, errorMessage, io, database) {
  try {
    InboxSourceService.updateSourceStatus(source.id, 'TOKEN_EXPIRED', database);
  } catch (err) {
    console.warn(`[PageApi] Không thể cập nhật TOKEN_EXPIRED cho page ${source.external_id}:`, err.message);
  }
  clearPageBackoff(source.id);
  const pageLabel = source.display_name ? `${source.external_id} (${source.display_name})` : source.external_id;
  console.warn(
    `[PageApi] ⛔ Page ${pageLabel} đã chuyển sang TOKEN_EXPIRED (ngừng poll cho đến khi kết nối lại): ${errorMessage || 'Token không hợp lệ'}`
  );
  if (io) {
    io.emit('INBOX_SOURCES_UPDATED', {
      source_id: source.id,
      page_id: String(source.external_id),
      status: 'TOKEN_EXPIRED',
      reason: errorMessage || 'Token không hợp lệ',
    });
  }
}

async function watchPageConversations(source, io, database, opts = {}) {
  const now = opts.now ?? Date.now();
  if (isPageBackedOff(source.id, now)) return { skipped: true, reason: 'BACKOFF' };

  const token = InboxSourceService.getDecryptedToken(source.id, database);
  if (!token) { watcherLog(source.external_id + ': bỏ qua — không có token'); return; }
  const fetchGraph = opts.graphGetFn || graphGet;
  let data;
  try {
    data = await fetchGraph(source.external_id + '/conversations', {
      fields: 'id,updated_time,participants',
      limit: '25',
      access_token: token,
    }, database);
  } catch (netErr) {
    const delayMs = recordTransientPageError(source.id, now);
    watcherLog(
      source.external_id +
        ' conversations LỖI mạng (thử lại sau ' +
        Math.round(delayMs / 1000) +
        's): ' +
        (netErr?.message || netErr)
    );
    return;
  }
  if (data && data.error) {
    if (isPermanentPageTokenError(data.error)) {
      markPageTokenExpired(source, data.error.message, io, database);
      return;
    }
    const delayMs = recordTransientPageError(source.id, now);
    watcherLog(
      source.external_id +
        ' conversations LỖI tạm thời (thử lại sau ' +
        Math.round(delayMs / 1000) +
        's): ' +
        (data.error.message || '')
    );
    return;
  }
  clearPageBackoff(source.id);
  let state = pageWatcherState.get(source.id);
  if (!state) { state = new Map(); pageWatcherState.set(source.id, state); }
  let insertedNew = 0;
  let failed = 0;
  for (const conv of (data.data || [])) {
    const participant = (conv.participants?.data || []).find((p) => String(p.id) !== String(source.external_id));
    const psid = participant?.id;
    if (!psid) {
      failed++;
      watcherLog('conv ' + conv.id + ' KHÔNG có participants khách — participants=' + JSON.stringify(conv.participants).slice(0, 150));
      continue;
    }
    const updated = new Date(conv.updated_time).getTime();
    if (state.get(conv.id) === updated) continue; // không đổi — bỏ qua
    // CHỈ đánh dấu updated SAU khi kéo + ghi tin THÀNH CÔNG — ném lỗi giữa
    // chừng (SQLITE_BUSY, trùng mid...) trước đây "đầu độc" state khiến hội
    // thoại bị bỏ qua vĩnh viễn (lỗi mất tin Síosss/xcxcxc 2026-10-06)
    try {
      const msgData = await graphGet(conv.id + '/messages', {
        fields: 'id,message,from,created_time,attachments{mime_type,image_url,video_url,audio_url,file_url}',
        limit: '25',
        access_token: token,
      }, database);
      if (msgData.error) { failed++; watcherLog('kéo tin conv ' + conv.id + ' LỖI: ' + (msgData.error.message || '')); continue; }
      const thread = ensurePageThread(source, psid, participant?.name || null, database, { convId: conv.id });
      if (!thread) { failed++; watcherLog('conv ' + conv.id + ': ensurePageThread trả null (psid=' + psid + ')'); continue; }
      let convInserted = 0; for (const msg of (msgData.data || []).reverse()) {
        await enrichAttachmentUrls(msg, token, database);
        const id = insertGraphMessage(thread.id, source, msg, database, { markUnread: true, io });
        if (id != null) {
          insertedNew++; convInserted++;
          if (io) {
            const savedRow = database.prepare('SELECT * FROM messages WHERE id = ?').get(id);
            if (savedRow) io.emit('NEW_MESSAGE', { ...savedRow, thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, source_id: source.id, source_type: 'page_messenger', source_name: source.display_name, page_id: String(source.external_id) });
          }
        } else if (backfillMediaUrlOnExistingRow(msg, database)) {
          insertedNew++; convInserted++;
          if (io && msg.id) {
            const updatedRow = database.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(String(msg.id));
            if (updatedRow) io.emit('NEW_MESSAGE', { ...updatedRow, thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, source_id: source.id, source_type: 'page_messenger', source_name: source.display_name, page_id: String(source.external_id) });
          }
        }
      }
      if (convInserted > 0 && io) {
        const allThreadMsgs = database.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sequence_order, id) ASC, id ASC').all(thread.id);
        io.emit('THREAD_MESSAGES_UPDATED', { thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, messages: allThreadMsgs, authoritative: true });
        io.emit('THREAD_LIST_UPDATED', { thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, new_messages: convInserted, page_id: source.external_id });
      }
      alignPageThreadFromStoredMessages(thread.id, database);
      const lastMsg = null;
      if (lastMsg) {
        ConversationRepository.alignThreadActivity(
          thread.id,
          (lastMsg.message || '[Đính kèm]').substring(0, 200),
          lastMsg.created_time ? new Date(lastMsg.created_time).getTime() : 0,
          database
        );
      }
      state.set(conv.id, updated);
    } catch (err) {
      failed++;
      watcherLog('conv ' + conv.id + ' LỖI ngoại lệ: ' + String(err && (err.stack || err.message || err)).slice(0, 400));
    }
  }
  watcherLog(source.external_id + ': ' + (data.data || []).length + ' hội thoại, ' + insertedNew + ' tin mới' + (failed ? ', ' + failed + ' hội thoại lỗi' : ''));
  if (insertedNew > 0 && io) {
    io.emit('THREAD_LIST_UPDATED', { account_id: source.owner_account_id, new_messages: insertedNew, page_id: source.external_id });
    console.log('[PageApi] 🔄 Page ' + source.external_id + ': +' + insertedNew + ' tin mới về CRM');
  }
}

function startPageConversationWatcher(io, database = getDb(), intervalMs = 3500) {
  if (pageWatcherTimer) return;
  pageWatcherTimer = setInterval(async () => {
    if (pageWatcherBusy) {
      const stuckMs = Date.now() - pageWatcherCycleStartedAt;
      if (stuckMs < 45000) return; // chu kỳ trước còn chạy — bỏ tick, KHÔNG chạy song song
      console.warn('[PageApi] Chu kỳ watcher kẹt ' + stuckMs + 'ms — mở khóa cưỡng bức.');
      pageWatcherBusy = false;
    }
    pageWatcherBusy = true;
    pageWatcherCycleStartedAt = Date.now();
    try {
      const sources = database.prepare(`
        SELECT id, external_id, display_name, owner_account_id FROM inbox_sources
        WHERE source_type = 'page_messenger' AND status = 'ACTIVE' AND access_token_encrypted IS NOT NULL
      `).all();
      const WATCHER_CONCURRENCY = 8;
      let pageCursor = 0;
      const watcherWorker = async () => {
        while (pageCursor < sources.length) {
          const s = sources[pageCursor++];
          try {
            await watchPageConversations(s, io, database);
          } catch (err) {
            watcherLog('CHU KỲ LỖI page ' + s.external_id + ': ' + String(err && (err.stack || err.message || err)).slice(0, 400));
          }
          await new Promise((r2) => setTimeout(r2, 50));
        }
      };
      const workers = [];
      for (let i = 0; i < Math.min(WATCHER_CONCURRENCY, sources.length); i++) workers.push(watcherWorker());
      await Promise.all(workers);
    } catch (err) {
      watcherLog('CHU KỲ LỖI chung: ' + String(err && (err.stack || err.message || err)).slice(0, 400));
    }
    finally {
      pageWatcherBusy = false;
    }
  }, intervalMs);
  console.log('[PageApi] 👀 Theo dõi hội thoại page mỗi ' + (intervalMs / 1000) + 's — khách nhắn là tin tự về CRM.');
}

function stopPageConversationWatcher() {
  if (pageWatcherTimer) clearInterval(pageWatcherTimer);
  pageWatcherTimer = null;
}

module.exports = {
  backfillConversations,
  handleWebhookBody,
  buildAdPostLink,
  applyAdReferral,
  startBridgePolling,
  stopBridgePolling,
  watchPageConversations,
  startPageConversationWatcher,
  stopPageConversationWatcher,
  isPageBackedOff,
  recordTransientPageError,
  clearPageBackoff,
  _clearAllPageBackoffForTests: () => pageWatcherBackoff.clear(),
};
