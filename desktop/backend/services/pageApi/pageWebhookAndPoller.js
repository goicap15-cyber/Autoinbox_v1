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

const GRAPH_MESSAGE_FIELDS = 'id,message,from,created_time,sticker,attachments{id,mime_type,name,image_data,video_data,image_url,video_url,audio_url,file_url,generic_template}';

function resolveFallbackOwnerAccountId(pageId, database) {
  const fromCfg = findAccountForPage(pageId, database);
  if (fromCfg) {
    const exists = database.prepare('SELECT id FROM accounts WHERE id = ?').get(String(fromCfg));
    if (exists?.id) return String(exists.id);
  }
  return null;
}

function hasActiveOwnerAccount(ownerAccountId, database) {
  if (!ownerAccountId) return false;
  const row = database.prepare('SELECT id FROM accounts WHERE id = ?').get(String(ownerAccountId));
  return Boolean(row?.id);
}

function buildPageThreadSummary(thread, source) {
  if (!thread || !source) return null;
  return {
    id: String(thread.id),
    account_id: thread.account_id || source.owner_account_id || null,
    source_id: source.id,
    source_type: 'page_messenger',
    source_name: source.display_name || ('Page ' + source.external_id),
    source_external_id: String(source.external_id),
    source_status: source.status || 'ACTIVE',
    contact_name: thread.contact_name || 'Khách hàng',
    inbox_folder: 'INBOX',
  };
}

async function backfillConversations(sourceId, io, options = {}, database = getDb()) {
  const source = InboxSourceService.getSourceById(sourceId, database);
  const token = InboxSourceService.getDecryptedToken(sourceId, database);
  if (!source || !token) return { ok: false, reason: 'NO_TOKEN' };
  const pageId = String(source.external_id);
  const accountId = (source.owner_account_id ? String(source.owner_account_id) : null)
    || resolveFallbackOwnerAccountId(pageId, database);
  if (accountId && !source.owner_account_id) {
    database.prepare('UPDATE inbox_sources SET owner_account_id = ? WHERE id = ? AND owner_account_id IS NULL')
      .run(accountId, source.id);
    source.owner_account_id = accountId;
  }
  const convLimit = Math.max(10, Number(options.convLimit || 200));
  const deepHistory = options.deepHistory !== false;

  if (accountId) {
    database.prepare(
      'UPDATE threads SET account_id = ? WHERE source_id = ? AND (account_id IS NULL OR account_id != ?)'
    ).run(accountId, source.id, accountId);
  }

  const [sub] = await Promise.all([
    subscribePage(sourceId, database).catch((e) => ({ ok: false, reason: e?.message || 'subscribe_error' })),
    (async () => {
      try {
        const me = await graphGet('me', { fields: 'name,picture.type(normal)', access_token: token }, database);
        if (me?.name && InboxSourceService.isValidPageDisplayName(me.name) && me.name !== source.display_name) {
          database.prepare('UPDATE inbox_sources SET display_name = ? WHERE id = ?').run(me.name, source.id);
          source.display_name = me.name;
        }
        const picUrl = me?.picture?.data?.url;
        if (picUrl && picUrl !== source.avatar_url) {
          database.prepare('UPDATE inbox_sources SET avatar_url = ? WHERE id = ?').run(picUrl, source.id);
          source.avatar_url = picUrl;
        }
      } catch (_) {}
    })(),
  ]);
  if (!sub.ok) console.warn(`[PageApi] Backfill tiếp tục dù subscribe lỗi: ${sub.reason}`);

  try {
    const convItems = [];
    let nextAfter = null;
    const maxPages = Math.max(1, Math.ceil(convLimit / 100));
    for (let pageIdx = 0; pageIdx < maxPages && convItems.length < convLimit; pageIdx++) {
      const pageSize = Math.min(100, convLimit - convItems.length);
      const convParams = {
        fields: 'id,participants,updated_time,message_count,snippet,link',
        limit: String(pageSize),
        access_token: token,
      };
      if (nextAfter) convParams.after = nextAfter;
      const convData = await graphGet(`${pageId}/conversations`, convParams, database);
      if (convData.error) {
        if (pageIdx === 0) {
          if (isPermanentPageTokenError(convData.error)) {
            markPageTokenExpired(source, convData.error.message, io, database);
          } else {
            console.warn(`[PageApi] Backfill hội thoại lỗi page=${pageId}:`, convData.error.message);
          }
          return { ok: false, reason: convData.error.message };
        }
        break;
      }
      const batch = Array.isArray(convData.data) ? convData.data : [];
      if (batch.length === 0) break;
      convItems.push(...batch);
      nextAfter = convData.paging?.cursors?.after || null;
      if (!convData.paging?.next || !nextAfter) break;
    }

    const preparedConvs = [];
    for (const conv of convItems) {
      const participant = (conv.participants?.data || []).find((p) => String(p.id) !== pageId);
      const contactPsid = participant?.id;
      if (!contactPsid) continue;
      const snippetPreview = conv.snippet ? String(conv.snippet).trim().substring(0, 200) : null;
      const thread = ConversationRepository.upsertThread({
        id: String(contactPsid),
        account_id: accountId,
        source_id: source.id,
        external_thread_id: String(contactPsid),
        contact_name: participant?.name || null,
        last_message: snippetPreview || undefined,
        is_unread: 0,
        thread_url: conv.link || null,
      }, database);
      if (!thread) continue;
      if (!thread.source_id) {
        database.prepare('UPDATE threads SET source_id = ? WHERE id = ?').run(source.id, thread.id);
      }
      rememberPageThread(source.id, contactPsid, thread.id);
      if (conv.id) rememberPageConvId(source.id, thread.id, conv.id);
      preparedConvs.push({ conv, thread, contactPsid });
    }
    if (io && preparedConvs.length > 0) {
      io.emit('THREAD_LIST_UPDATED', { account_id: accountId, page_id: pageId });
    }

    let convCount = 0;
    let insertedNew = 0;
    const BACKFILL_CONCURRENCY = 6;
    let cursorIdx = 0;
    const backfillWorker = async () => {
      while (cursorIdx < preparedConvs.length) {
        const { conv, thread } = preparedConvs[cursorIdx++];
        try {
          const updatedMs = conv.updated_time ? new Date(conv.updated_time).getTime() : 0;
          if (!options.forceFull && updatedMs > 0) {
            const existingStats = database.prepare(
              'SELECT COUNT(*) AS cnt, MAX(COALESCE(timestamp_ms, 0)) AS max_ts FROM messages WHERE thread_id = ?'
            ).get(thread.id);
            const threadMeta = database.prepare('SELECT history_completed FROM threads WHERE id = ?').get(thread.id);
            if (
              Number(threadMeta?.history_completed || 0) === 1
              && Number(existingStats?.cnt || 0) >= 5
              && Number(existingStats?.max_ts || 0) >= updatedMs - 2000
            ) {
              convCount++;
              continue;
            }
          }
          const allConvMsgs = [];
          let msgAfter = null;
          let reachedAllHistory = false;
          const maxMsgPages = deepHistory ? 2 : 1;
          for (let mp = 0; mp < maxMsgPages; mp++) {
            const msgParams = {
              fields: GRAPH_MESSAGE_FIELDS,
              limit: deepHistory ? '100' : '50',
              access_token: token,
            };
            if (msgAfter) msgParams.after = msgAfter;
            const msgData = await graphGet(`${conv.id}/messages`, msgParams, database);
            if (msgData.error) break;
            const batchMsgs = Array.isArray(msgData.data) ? msgData.data : [];
            allConvMsgs.push(...batchMsgs);
            msgAfter = msgData.paging?.cursors?.after || null;
            reachedAllHistory = !msgData.paging?.next || !msgAfter;
            if (reachedAllHistory || batchMsgs.length === 0) break;
          }
          if (allConvMsgs.length === 0 && msgAfter === null && !reachedAllHistory) continue;

          for (const msg of allConvMsgs.reverse()) {
            await enrichAttachmentUrls(msg, token, database);
            const inserted = insertGraphMessage(thread.id, source, msg, database, { markUnread: false, io });
            if (inserted != null) insertedNew++;
            else if (backfillMediaUrlOnExistingRow(msg, database)) insertedNew++;
          }
          database.prepare(`
            UPDATE threads
            SET sync_cursor = COALESCE(?, sync_cursor),
                history_completed = CASE WHEN ? = 1 THEN 1 ELSE history_completed END
            WHERE id = ?
          `).run(msgAfter, reachedAllHistory ? 1 : 0, thread.id);
          alignPageThreadFromStoredMessages(thread.id, database);
          convCount++;
        } catch (convErr) {
          console.warn(`[PageApi] Backfill 1 hội thoại lỗi:`, convErr.message);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(BACKFILL_CONCURRENCY, Math.max(1, preparedConvs.length)) }, () => backfillWorker())
    );

    console.log(`[PageApi] ✅ Backfill page=${pageId}: ${convCount} hội thoại (+${insertedNew} tin)`);
    if (io && (insertedNew > 0 || convCount > 0)) {
      io.emit('THREAD_LIST_UPDATED', { account_id: accountId, page_id: pageId, new_messages: insertedNew });
    }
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
    const source = InboxSourceService.getSourceByExternalId('page_messenger', pageId, database);
    if (!source) {
      // Tuyệt đối KHÔNG tự tạo nguồn Page mới từ sự kiện Webhook/Cloud Bridge khi
      // ứng dụng Desktop này chưa từng kết nối Page đó (tránh lọt Page lạ từ cầu nối chung
      // hoặc hồi sinh lại Page của tài khoản Facebook đã bị gỡ khỏi CRM).
      continue;
    }
    if (!source.owner_account_id) {
      const resolved = resolveFallbackOwnerAccountId(pageId, database);
      if (resolved) {
        database.prepare('UPDATE inbox_sources SET owner_account_id = ? WHERE id = ? AND owner_account_id IS NULL')
          .run(String(resolved), source.id);
        source.owner_account_id = String(resolved);
        console.log('[PageApi] 🔗 Tự gắn owner ' + resolved + ' cho page ' + pageId);
      }
    }
    if (!hasActiveOwnerAccount(source.owner_account_id, database)) {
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
const pageConvIdCache = new Map();
const inFlightSinglePageThreadSync = new Map();

const pageThreadCacheWarming = new Set();

const loggedConvLinks = new Set();

const MAX_PAGE_THREAD_CACHE = 10000;

function rememberPageThread(sourceId, psid, threadId) {
  if (!sourceId || !psid || !threadId) return;
  if (pageThreadCache.size > MAX_PAGE_THREAD_CACHE) pageThreadCache.clear();
  pageThreadCache.set(String(sourceId) + ':' + String(psid), String(threadId));
}

function rememberPageConvId(sourceId, threadId, convId) {
  if (!sourceId || !threadId || !convId) return;
  if (pageConvIdCache.size > MAX_PAGE_THREAD_CACHE) pageConvIdCache.clear();
  pageConvIdCache.set(String(sourceId) + ':' + String(threadId), String(convId));
}

async function syncSinglePageThreadMessages(threadId, io, options = {}, database = getDb()) {
  const tid = String(threadId || '').trim();
  if (!tid) return { ok: false, reason: 'NO_THREAD_ID' };
  const inFlightKey = `${tid}:${options.older ? 'older' : 'initial'}`;
  if (inFlightSinglePageThreadSync.has(inFlightKey)) {
    return inFlightSinglePageThreadSync.get(inFlightKey);
  }
  const run = (async () => {
    try {
      const threadRow = database.prepare(`
        SELECT t.id, t.external_thread_id, t.account_id, t.source_id, t.thread_url,
               t.sync_cursor, t.history_completed, t.contact_name,
               s.external_id AS page_id, s.display_name AS source_name, s.status AS source_status, s.owner_account_id
        FROM threads t
        JOIN inbox_sources s ON s.id = t.source_id
        WHERE t.id = ? AND s.source_type = 'page_messenger'
      `).get(tid);
      if (!threadRow) return { ok: false, reason: 'NOT_PAGE_THREAD' };
      if (options.older && Number(threadRow.history_completed) === 1) {
        return { ok: true, inserted: 0, history_completed: 1 };
      }
      const token = InboxSourceService.getDecryptedToken(threadRow.source_id, database);
      if (!token) return { ok: false, reason: 'NO_TOKEN' };

      const pageId = String(threadRow.page_id);
      const rawPsid = String(threadRow.external_thread_id || threadRow.id || '').includes(':')
        ? String(threadRow.external_thread_id || threadRow.id).split(':').pop()
        : String(threadRow.external_thread_id || threadRow.id);
      let convId = pageConvIdCache.get(`${threadRow.source_id}:${tid}`) || null;
      if (!convId && /^t_/i.test(rawPsid)) convId = rawPsid;
      if (!convId && threadRow.thread_url) {
        const m = String(threadRow.thread_url).match(/selected_item_id=([^&#]+)/i);
        if (m && /^t_/i.test(decodeURIComponent(m[1]))) convId = decodeURIComponent(m[1]);
      }
      if (!convId) {
        const lookup = await graphGet(`${pageId}/conversations`, {
          user_id: rawPsid,
          fields: 'id',
          limit: '1',
          access_token: token,
        }, database);
        if (lookup?.error) return { ok: false, reason: lookup.error.message || 'CONV_LOOKUP_ERROR' };
        convId = lookup?.data?.[0]?.id || null;
        if (convId) rememberPageConvId(threadRow.source_id, tid, convId);
      }
      if (!convId) return { ok: false, reason: 'CONV_NOT_FOUND' };

      const queryParams = {
        fields: GRAPH_MESSAGE_FIELDS,
        limit: String(options.limit || 50),
        access_token: token,
      };
      if (options.older && threadRow.sync_cursor) {
        queryParams.after = String(threadRow.sync_cursor);
      }
      const msgData = await graphGet(`${convId}/messages`, queryParams, database);
      if (msgData?.error) return { ok: false, reason: msgData.error.message || 'MESSAGES_FETCH_ERROR' };

      const sourceObj = {
        id: threadRow.source_id,
        external_id: pageId,
        display_name: threadRow.source_name,
        owner_account_id: threadRow.owner_account_id || threadRow.account_id || null,
        status: threadRow.source_status || 'ACTIVE',
      };
      let inserted = 0;
      for (const msg of (msgData.data || []).reverse()) {
        await enrichAttachmentUrls(msg, token, database);
        const insId = insertGraphMessage(tid, sourceObj, msg, database, { markUnread: false, io });
        if (insId != null) inserted++;
        else if (backfillMediaUrlOnExistingRow(msg, database)) inserted++;
      }
      const nextAfterCursor = msgData.paging?.cursors?.after || null;
      const reachedEnd = !msgData.paging?.next;
      database.prepare(`
        UPDATE threads
        SET sync_cursor = COALESCE(?, sync_cursor),
            history_completed = CASE WHEN ? = 1 THEN 1 ELSE history_completed END
        WHERE id = ?
      `).run(nextAfterCursor, reachedEnd ? 1 : 0, tid);
      alignPageThreadFromStoredMessages(tid, database);

      const finalCompleted = reachedEnd ? 1 : Number(threadRow.history_completed || 0);
      if (io && (inserted > 0 || options.older)) {
        const allMsgs = database.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sequence_order, id) ASC, id ASC').all(tid);
        io.emit('THREAD_MESSAGES_UPDATED', {
          thread_id: tid,
          account_id: threadRow.account_id || threadRow.owner_account_id || null,
          messages: allMsgs,
          authoritative: true,
          history_completed: finalCompleted,
        });
      }
      return { ok: true, inserted, history_completed: finalCompleted };
    } catch (err) {
      return { ok: false, reason: err?.message || String(err) };
    } finally {
      inFlightSinglePageThreadSync.delete(inFlightKey);
    }
  })();
  inFlightSinglePageThreadSync.set(inFlightKey, run);
  return run;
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
  const hasWebhookSticker = Boolean(message.sticker_id);
  const hasWebhookAtt = hasWebhookSticker || (Array.isArray(message.attachments) && message.attachments.some((a) => a && (a.payload?.url || a.type)));
  const trimmedWebhookText = String(text || '').trim();
  if (!hasWebhookAtt && (!trimmedWebhookText || isKnownPageSystemNotice(trimmedWebhookText))) {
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

  const webhookStickerUrl = Array.isArray(message.attachments)
    ? (message.attachments.find((a) => a?.payload?.sticker_id || a?.type === 'image')?.payload?.url || null)
    : null;
  const insertId = insertGraphMessage(thread.id, source, {
    id: message.mid,
    message: text,
    sticker_id: message.sticker_id || null,
    sticker: message.sticker_id ? webhookStickerUrl : null,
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
  const refreshedThread = ConversationRepository.getThread(thread.id, database) || thread;
  const messageData = {
    ...savedRow,
    thread_id: thread.id,
    account_id: refreshedThread.account_id || source.owner_account_id || null,
    source_id: source.id,
    source_type: 'page_messenger',
    source_name: source.display_name,
    page_id: pageId,
    thread_summary: buildPageThreadSummary(refreshedThread, source),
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

function listExpiredPageSourcesPayload(database = getDb()) {
  try {
    return database.prepare(`
      SELECT s.id AS source_id, s.external_id AS page_id, s.display_name, s.avatar_url,
             s.owner_account_id, s.status, a.name AS owner_account_name
      FROM inbox_sources s
      JOIN accounts a ON a.id = s.owner_account_id
      WHERE s.source_type = 'page_messenger' AND s.status = 'TOKEN_EXPIRED'
      ORDER BY COALESCE(a.name, s.owner_account_id, '') ASC, COALESCE(s.display_name, s.external_id) ASC
    `).all();
  } catch (_) {
    return [];
  }
}

function markPageTokenExpired(source, errorMessage, io, database = getDb()) {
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
      expired_pages: listExpiredPageSourcesPayload(database),
    });
  }
}

async function verifyAllPageTokensHealth(io, database = getDb()) {
  const candidates = database.prepare(`
    SELECT id, external_id, display_name, owner_account_id, status, access_token_encrypted
    FROM inbox_sources
    WHERE source_type = 'page_messenger'
      AND status IN ('ACTIVE', 'TOKEN_EXPIRED')
      AND owner_account_id IN (SELECT id FROM accounts)
  `).all();
  if (!candidates.length) return { checked: 0, healed: 0, expired: 0 };

  let cursor = 0;
  let healed = 0;
  let newlyExpired = 0;
  const healedSourceIds = [];
  const CONCURRENCY = 6;

  const worker = async () => {
    while (cursor < candidates.length) {
      const row = candidates[cursor++];
      const token = row.access_token_encrypted
        ? InboxSourceService.getDecryptedToken(row.id, database)
        : null;
      if (!token) {
        if (row.status !== 'TOKEN_EXPIRED') {
          InboxSourceService.updateSourceStatus(row.id, 'TOKEN_EXPIRED', database);
          newlyExpired++;
        }
        continue;
      }
      try {
        const res = await graphGet(`${row.external_id}/conversations`, {
          limit: '1',
          fields: 'id',
          access_token: token,
        }, database);
        if (res && res.error) {
          if (isPermanentPageTokenError(res.error) && row.status !== 'TOKEN_EXPIRED') {
            InboxSourceService.updateSourceStatus(row.id, 'TOKEN_EXPIRED', database);
            clearPageBackoff(row.id);
            newlyExpired++;
          }
        } else if (row.status === 'TOKEN_EXPIRED') {
          InboxSourceService.updateSourceStatus(row.id, 'ACTIVE', database);
          clearPageBackoff(row.id);
          healed++;
          healedSourceIds.push(row.id);
        }
      } catch (_) {
        // Lỗi mạng tạm thời -> giữ nguyên trạng thái hiện tại, không báo giả hết hạn token
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => worker())
  );

  const expiredPages = listExpiredPageSourcesPayload(database);
  if (io && (healed > 0 || newlyExpired > 0)) {
    io.emit('INBOX_SOURCE_STATUS_CHANGED', { healed, newly_expired: newlyExpired });
  }
  if (io) {
    io.emit('PAGE_TOKENS_EXPIRED_ALERT', {
      checked: true,
      expired_pages: expiredPages,
    });
  }
  if (healedSourceIds.length > 0) {
    console.log(`[PageApi] ✅ Đã tự khôi phục trạng thái ACTIVE cho ${healedSourceIds.length} Fanpage có token còn sống.`);
    for (const sid of healedSourceIds) {
      backfillConversations(sid, io, { convLimit: 200, deepHistory: true }, database).catch(() => {});
    }
  }
  return { checked: candidates.length, healed, expired: expiredPages.length };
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
  const changedConvs = [];
  for (const conv of (data.data || [])) {
    const participant = (conv.participants?.data || []).find((p) => String(p.id) !== String(source.external_id));
    const psid = participant?.id;
    if (!psid) {
      failed++;
      watcherLog('conv ' + conv.id + ' KHÔNG có participants khách — participants=' + JSON.stringify(conv.participants).slice(0, 150));
      continue;
    }
    const updated = new Date(conv.updated_time).getTime();
    if (state.get(conv.id) === updated) continue;
    changedConvs.push({ conv, participant, psid, updated });
  }

  let convCursor = 0;
  const CONV_CONCURRENCY = Math.max(1, Number(opts.convConcurrency) || 4);
  const processChangedConv = async () => {
    while (convCursor < changedConvs.length) {
      const { conv, participant, psid, updated } = changedConvs[convCursor++];
      try {
        const msgData = await graphGet(conv.id + '/messages', {
          fields: GRAPH_MESSAGE_FIELDS,
          limit: '25',
          access_token: token,
        }, database);
        if (msgData.error) { failed++; watcherLog('kéo tin conv ' + conv.id + ' LỖI: ' + (msgData.error.message || '')); continue; }
        const thread = ensurePageThread(source, psid, participant?.name || null, database, { convId: conv.id });
        if (!thread) { failed++; watcherLog('conv ' + conv.id + ': ensurePageThread trả null (psid=' + psid + ')'); continue; }
        rememberPageConvId(source.id, thread.id, conv.id);
        const threadSummary = buildPageThreadSummary(thread, source);
        let convInserted = 0;
        for (const msg of (msgData.data || []).reverse()) {
          await enrichAttachmentUrls(msg, token, database);
          const id = insertGraphMessage(thread.id, source, msg, database, { markUnread: true, io });
          if (id != null) {
            insertedNew++; convInserted++;
            if (io) {
              const savedRow = database.prepare('SELECT * FROM messages WHERE id = ?').get(id);
              if (savedRow) io.emit('NEW_MESSAGE', { ...savedRow, thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, source_id: source.id, source_type: 'page_messenger', source_name: source.display_name, page_id: String(source.external_id), thread_summary: threadSummary });
            }
          } else if (backfillMediaUrlOnExistingRow(msg, database)) {
            insertedNew++; convInserted++;
            if (io && msg.id) {
              const updatedRow = database.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(String(msg.id));
              if (updatedRow) io.emit('NEW_MESSAGE', { ...updatedRow, thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, source_id: source.id, source_type: 'page_messenger', source_name: source.display_name, page_id: String(source.external_id), thread_summary: threadSummary });
            }
          }
        }
        alignPageThreadFromStoredMessages(thread.id, database);
        if (convInserted > 0 && io) {
          // Chỉ gửi tối đa 40 tin gần nhất qua socket để tránh bão RAM/IPC trên Electron UI khi cầm 50+ Page
          const recentThreadMsgs = database.prepare(
            'SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sequence_order, id) DESC, id DESC LIMIT 40'
          ).all(thread.id).reverse();
          io.emit('THREAD_MESSAGES_UPDATED', { thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, messages: recentThreadMsgs, authoritative: true });
          scheduleCoalescedThreadListUpdate(io, { thread_id: thread.id, account_id: thread.account_id || source.owner_account_id || null, new_messages: convInserted, page_id: source.external_id });
        }
        state.set(conv.id, updated);
      } catch (err) {
        failed++;
        watcherLog('conv ' + conv.id + ' LỖI ngoại lệ: ' + String(err && (err.stack || err.message || err)).slice(0, 400));
      }
    }
  };
  if (changedConvs.length > 0) {
    await Promise.all(Array.from({ length: Math.min(CONV_CONCURRENCY, changedConvs.length) }, () => processChangedConv()));
  }
  watcherLog(source.external_id + ': ' + (data.data || []).length + ' hội thoại, ' + insertedNew + ' tin mới' + (failed ? ', ' + failed + ' hội thoại lỗi' : ''));
  if (insertedNew > 0 && io) {
    scheduleCoalescedThreadListUpdate(io, { account_id: source.owner_account_id, new_messages: insertedNew, page_id: source.external_id });
    console.log('[PageApi] 🔄 Page ' + source.external_id + ': +' + insertedNew + ' tin mới về CRM');
  }
}

let coalescedThreadListTimer = null;
let coalescedThreadListPayload = null;

function scheduleCoalescedThreadListUpdate(io, payload = {}) {
  if (!io) return;
  if (!coalescedThreadListPayload) {
    coalescedThreadListPayload = { ...payload };
  } else {
    coalescedThreadListPayload.new_messages = (Number(coalescedThreadListPayload.new_messages) || 0) + (Number(payload.new_messages) || 0);
    if (payload.thread_id) coalescedThreadListPayload.thread_id = payload.thread_id;
    if (payload.account_id) coalescedThreadListPayload.account_id = payload.account_id;
    if (payload.page_id) coalescedThreadListPayload.page_id = payload.page_id;
  }
  if (coalescedThreadListTimer) return;
  coalescedThreadListTimer = setTimeout(() => {
    const out = coalescedThreadListPayload;
    coalescedThreadListTimer = null;
    coalescedThreadListPayload = null;
    if (out) io.emit('THREAD_LIST_UPDATED', out);
  }, 900);
  if (typeof coalescedThreadListTimer.unref === 'function') coalescedThreadListTimer.unref();
}

function computePageWatcherTuning(pageCount, baseIntervalMs = 5000) {
  const count = Math.max(0, Number(pageCount) || 0);
  const base = Math.max(3000, Number(baseIntervalMs) || 5000);
  if (count > 25) {
    return {
      intervalMs: Math.max(base, 25000),
      watcherConcurrency: 2,
      convConcurrency: 2,
      interPageDelayMs: 120,
      stuckTimeoutMs: Math.max(150000, count * 4000),
    };
  }
  if (count > 10) {
    return {
      intervalMs: Math.max(base, 12000),
      watcherConcurrency: 3,
      convConcurrency: 2,
      interPageDelayMs: 80,
      stuckTimeoutMs: Math.max(120000, count * 4000),
    };
  }
  return {
    intervalMs: base,
    watcherConcurrency: 4,
    convConcurrency: 4,
    interPageDelayMs: 50,
    stuckTimeoutMs: Math.max(90000, count * 4000),
  };
}

let pageWatcherRunning = false;
let pageWatcherLastPageCount = 0;

function startPageConversationWatcher(io, database = getDb(), intervalMs = 5000) {
  if (pageWatcherRunning) return;
  pageWatcherRunning = true;

  const scheduleNext = (delayMs) => {
    if (!pageWatcherRunning) return;
    if (pageWatcherTimer) clearTimeout(pageWatcherTimer);
    pageWatcherTimer = setTimeout(runCycle, delayMs);
    if (typeof pageWatcherTimer.unref === 'function') pageWatcherTimer.unref();
  };

  const runCycle = async () => {
    if (!pageWatcherRunning) return;
    const preTuning = computePageWatcherTuning(pageWatcherLastPageCount, intervalMs);
    if (pageWatcherBusy) {
      const stuckMs = Date.now() - pageWatcherCycleStartedAt;
      if (stuckMs < preTuning.stuckTimeoutMs) {
        scheduleNext(preTuning.intervalMs);
        return;
      }
      console.warn('[PageApi] Chu kỳ watcher kẹt ' + stuckMs + 'ms (ngưỡng ' + preTuning.stuckTimeoutMs + 'ms) — mở khóa cưỡng bức.');
      pageWatcherBusy = false;
    }
    pageWatcherBusy = true;
    pageWatcherCycleStartedAt = Date.now();
    let nextDelayMs = preTuning.intervalMs;
    try {
      const sources = database.prepare(`
        SELECT id, external_id, display_name, owner_account_id FROM inbox_sources
        WHERE source_type = 'page_messenger'
          AND status = 'ACTIVE'
          AND access_token_encrypted IS NOT NULL
          AND owner_account_id IN (SELECT id FROM accounts)
      `).all();
      pageWatcherLastPageCount = sources.length;
      const tuning = computePageWatcherTuning(sources.length, intervalMs);
      nextDelayMs = tuning.intervalMs;
      let pageCursor = 0;
      const watcherWorker = async () => {
        while (pageCursor < sources.length && pageWatcherRunning) {
          const s = sources[pageCursor++];
          try {
            await watchPageConversations(s, io, database, { convConcurrency: tuning.convConcurrency });
          } catch (err) {
            watcherLog('CHU KỲ LỖI page ' + s.external_id + ': ' + String(err && (err.stack || err.message || err)).slice(0, 400));
          }
          await new Promise((r2) => setTimeout(r2, tuning.interPageDelayMs));
        }
      };
      const workers = [];
      for (let i = 0; i < Math.min(tuning.watcherConcurrency, sources.length); i++) workers.push(watcherWorker());
      await Promise.all(workers);
    } catch (err) {
      watcherLog('CHU KỲ LỖI chung: ' + String(err && (err.stack || err.message || err)).slice(0, 400));
    } finally {
      pageWatcherBusy = false;
      scheduleNext(nextDelayMs);
    }
  };

  scheduleNext(intervalMs);
  console.log('[PageApi] 👀 Theo dõi hội thoại page thích ứng (khởi điểm ' + (intervalMs / 1000) + 's, tự giãn khi >10/>25 page) — khách nhắn là tin tự về CRM.');
}

function stopPageConversationWatcher() {
  pageWatcherRunning = false;
  if (pageWatcherTimer) clearTimeout(pageWatcherTimer);
  pageWatcherTimer = null;
  if (coalescedThreadListTimer) clearTimeout(coalescedThreadListTimer);
  coalescedThreadListTimer = null;
  coalescedThreadListPayload = null;
}

module.exports = {
  backfillConversations,
  syncSinglePageThreadMessages,
  handleWebhookBody,
  buildAdPostLink,
  applyAdReferral,
  startBridgePolling,
  stopBridgePolling,
  watchPageConversations,
  startPageConversationWatcher,
  stopPageConversationWatcher,
  computePageWatcherTuning,
  verifyAllPageTokensHealth,
  isPageBackedOff,
  recordTransientPageError,
  clearPageBackoff,
  _clearAllPageBackoffForTests: () => pageWatcherBackoff.clear(),
};
