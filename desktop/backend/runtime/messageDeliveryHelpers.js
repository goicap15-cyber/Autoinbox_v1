const fs = require('fs');
const recipientHistory = require('../utils/recipientHistory');
const crypto = require('crypto');
const WebSocket = require('ws');
const { isLoopbackAddress } = require('../utils/localDevAccess');
const {
  isSystemOrMetadataText,
  cleanMessageText,
  isInvalidContactName,
  cleanContactName,
} = require('../utils/textFilter');
const { saveAvatarFromBase64OrUrl } = require('../utils/avatarManager');
const LinkPreviewService = require('../services/LinkPreviewService');
const ConversationRepository = require('../repositories/ConversationRepository');
const MessageQueueRepository = require('../repositories/MessageQueueRepository');
const InboundMediaHydrationService = require('../services/InboundMediaHydrationService');
const InboxSourceService = require('../services/InboxSourceService');
const CampaignEligibilityService = require('../services/CampaignEligibilityService');
const CampaignService = require('../services/CampaignService');
const CampaignRepository = require('../repositories/CampaignRepository');
const CommentLeadsService = require('../services/CommentLeadsService');

function createMessageDeliveryHelpers({
  db,
  io,
  mediaDownloader,
  pageApiService,
  state,
}) {
  const { extensionConnections } = state;
  const richContentSecret = crypto.randomBytes(32);

  function requireLocalCrmRequest(req, res, next) {
    if (isLoopbackAddress(req.socket?.remoteAddress) === false) {
      return res.status(403).json({
        code: 'LOCAL_CRM_REQUIRED',
        error: 'Rich-message chỉ được phép từ CRM chạy trên máy này.'
      });
    }
    next();
  }

  function getLocalOperatorId() {
    return db.prepare(
      "SELECT id FROM users WHERE role = 'ADMIN' ORDER BY id ASC LIMIT 1"
    ).get()?.id || null;
  }

  function getRichMessageCapabilityOptions() {
    return {
      database: db,
      getConnection: (accountId) => extensionConnections.get(accountId)
    };
  }

  function createAttachmentContentToken(attachmentId, lifetimeMs = 60 * 60 * 1000) {
    const expires = Date.now() + lifetimeMs;
    const payload = String(attachmentId) + ':' + expires;
    const token = crypto.createHmac('sha256', richContentSecret).update(payload).digest('hex');
    return { expires, token };
  }

  function verifyAttachmentContentToken(attachmentId, expiresValue, tokenValue) {
    const expires = Number(expiresValue);
    const token = String(tokenValue || '');
    if (Number.isSafeInteger(expires) === false || expires < Date.now() || /^[a-f0-9]{64}$/.test(token) === false) {
      return false;
    }
    const expected = crypto.createHmac('sha256', richContentSecret)
      .update(String(attachmentId) + ':' + expires)
      .digest('hex');
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected));
  }

  function withAttachmentAccessUrl(message) {
    if (!message || !message.attachment_id) return message;
    const { expires, token } = createAttachmentContentToken(message.attachment_id);
    return {
      ...message,
      media_url: '/api/outbound-attachments/' + message.attachment_id + '/content' +
        '?expires=' + expires + '&token=' + token,
      local_media_path: null
    };
  }

  function hasMessageMediaPayload(message = {}) {
    return Boolean(
      message.media_url
      || message.local_media_path
      || message.attachment_id
      || message.attachment?.preview_url
      || message.attachment?.media_url
      || message.attachment?.local_media_path
      || message.attachment?.id
    );
  }

  const LITERAL_STATUS_TEXT_RE = /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i;

  function resolveRenderableMessageText(message = {}) {
    const rawText = String(message.content ?? message.cleaned ?? message.text ?? '').trim();
    if (LITERAL_STATUS_TEXT_RE.test(rawText) && (message.id != null || message.is_verified_literal)) {
      return rawText;
    }
    return cleanMessageText(rawText) || '';
  }

  function isRenderableStoredMessage(message = {}) {
    const cleaned = resolveRenderableMessageText(message);
    const mediaType = String(message.media_type || 'text').toLowerCase();
    return Boolean(
      hasMessageMediaPayload(message)
      || mediaType === 'call'
      || (cleaned && (LITERAL_STATUS_TEXT_RE.test(cleaned) || !isSystemOrMetadataText(cleaned)))
    );
  }

  async function upsertMemberAvatar(threadId, senderName, avatarData, { onlyIfMissing = false } = {}) {
    const name = String(senderName || '').trim();
    const data = String(avatarData || '');
    if (!threadId || !name || !data) return null;
    if (/^https?:\/\//i.test(data) && /transparent|blank|\/emoji\.php|\/rsrc\.php|static\.xx\.fbcdn\.net|\/images\/emoji|\/images\/loaders\/|\/stickers\/|\/reaction|\.gif(?:[?#]|$)/i.test(data)) {
      return null;
    }
    try {
      if (onlyIfMissing) {
        const existing = db.prepare(
          'SELECT avatar_url FROM message_sender_avatars WHERE thread_id = ? AND sender_name = ?'
        ).get(String(threadId), name);
        if (existing?.avatar_url) return existing.avatar_url;
      }
      const slug = crypto.createHash('md5').update(`${threadId}::${name}`).digest('hex').substring(0, 10);
      const localAvatarPath = await saveAvatarFromBase64OrUrl(data, `sender_${threadId}_${slug}`);
      if (!localAvatarPath) return null;
      db.prepare(`
        INSERT INTO message_sender_avatars (thread_id, sender_name, avatar_url, updated_at)
        VALUES (?, ?, ?, datetime('now'))
        ON CONFLICT(thread_id, sender_name) DO UPDATE SET
          avatar_url = COALESCE(excluded.avatar_url, message_sender_avatars.avatar_url),
          updated_at = datetime('now')
      `).run(String(threadId), name, localAvatarPath);
      return localAvatarPath;
    } catch (err) {
      console.warn('[WS] Member avatar save failed:', err.message);
      return null;
    }
  }

  function resolveReplyTargetRow(threadId, replyToText, beforeTsMs = null) {
    const text = String(replyToText || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (!text || !threadId) return null;
    const base = `
      SELECT m.id, m.is_outgoing, m.sender_name, t.contact_name
      FROM messages m JOIN threads t ON t.id = m.thread_id
      WHERE m.thread_id = ? AND TRIM(REPLACE(REPLACE(m.content, char(10), ' '), char(13), ' ')) = ?`;
    const ts = Number.isFinite(Number(beforeTsMs)) && Number(beforeTsMs) > 0 ? Number(beforeTsMs) : null;
    let row = db.prepare(`${base} AND m.timestamp_ms <= ? ORDER BY m.timestamp_ms DESC, m.id DESC LIMIT 1`)
      .get(threadId, text, ts ?? Number.MAX_SAFE_INTEGER);
    if (!row && ts != null) {
      row = db.prepare(`${base} ORDER BY ABS(m.timestamp_ms - ?) ASC LIMIT 1`).get(threadId, text, ts);
    }
    if (!row) row = db.prepare(`${base} ORDER BY m.timestamp_ms DESC, m.id DESC LIMIT 1`).get(threadId, text);
    if (!row) return null;
    return {
      id: Number(row.id),
      name: Number(row.is_outgoing) === 1
        ? 'Bạn'
        : (String(row.sender_name || '').trim() || String(row.contact_name || '').trim() || null)
    };
  }

  function storeReplyTargetForRow(messageRowId, threadId, replyToText, beforeTsMs = null) {
    const target = resolveReplyTargetRow(threadId, replyToText, beforeTsMs);
    if (!target) return false;
    try {
      db.prepare('UPDATE messages SET reply_to_id = ?, reply_to_sender_name = ? WHERE id = ?')
        .run(target.id, target.name, messageRowId);
      return true;
    } catch (_) { return false; }
  }

function prepareMessagesForClient(rows = []) {
  const prepared = rows
    .map((row) => {
      const cleaned = resolveRenderableMessageText(row);
      // System/DOM labels are never useful as a caption. Keep text only when
      // it survives cleaning; a real attachment remains renderable by itself.
      return withAttachmentAccessUrl({ ...row, content: cleaned || '' });
    })
    .filter(isRenderableStoredMessage)
    // Old malformed observer rows can already be in SQLite when an update is
    // installed. Hide an incoming echo of the operator's just-sent text here
    // too, not only at the WebSocket write boundary.
    .filter((row) => !isRecentOutgoingTextEcho(row.thread_id, row));
  // Avatar từng thành viên nhóm: tra theo (thread_id, sender_name) một lượt
  // cho cả snapshot thay vì query per-row.
  const memberNamesByThread = new Map();
  for (const row of prepared) {
    const name = String(row.sender_name || '').trim();
    if (!name || Number(row.is_outgoing) === 1) continue;
    if (!memberNamesByThread.has(row.thread_id)) memberNamesByThread.set(row.thread_id, new Set());
    memberNamesByThread.get(row.thread_id).add(name);
  }
  for (const [threadId, names] of memberNamesByThread) {
    try {
      const nameList = [...names];
      const avatarRows = db.prepare(`
        SELECT sender_name, avatar_url FROM message_sender_avatars
        WHERE thread_id = ? AND sender_name IN (${nameList.map(() => '?').join(',')})
      `).all(threadId, ...nameList);
      const avatarByName = new Map(avatarRows.map((r) => [String(r.sender_name), r.avatar_url]));
      for (const row of prepared) {
        if (row.thread_id !== threadId) continue;
        const name = String(row.sender_name || '').trim();
        const localAvatar = name && avatarByName.get(name);
        if (localAvatar) row.sender_avatar_url = localAvatar;
      }
    } catch (_) { /* enrich là lành hóa */ }
  }
  LinkPreviewService.attachPreviews(prepared);
  return prepared;
}

function isRecentOutgoingTextEcho(threadId, message = {}, database = db) {
  const content = cleanMessageText(message.content ?? message.cleaned ?? '');
  if (!threadId || !content || hasMessageMediaPayload(message)) return false;
  const mediaType = String(message.media_type || 'text').toLowerCase();
  if (mediaType && mediaType !== 'text') return false;
  const isExplicitOutgoing = message.is_outgoing === true || message.is_outgoing === 1;
  if (isExplicitOutgoing) return false;
  const isSyntheticObserverId = /^(?:dom_|history_|network_|websocket_|mercury_|xhr_)/i.test(String(message.fb_message_id || ''));
  if (!isSyntheticObserverId) return false;
  if (/^(?=[\s\S]*\p{Extended_Pictographic})[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(content)) return false;
  return ConversationRepository.hasRecentMatchingOutgoing(threadId, content, database, {
    windowMs: 24 * 60 * 60 * 1000,
    futureToleranceMs: 60 * 1000
  });
}

  const inboundMediaHydration = new InboundMediaHydrationService({
    database: db,
    downloader: mediaDownloader,
    maxConcurrency: 4,
    refreshMediaUrl: (row) => pageApiService.refreshMessageMediaUrl(row, db),
    onHydrated: (stored) => io.emit('THREAD_MESSAGES_UPDATED', {
      thread_id: String(stored.thread_id),
      messages: [withAttachmentAccessUrl(stored)]
    })
  });

  function sendRichMessageError(res, error) {
    const status = Number(error?.httpStatus) || 400;
    res.status(status).json({
      error: error?.message || 'Không thể xử lý rich-message.',
      code: error?.code || 'RICH_MESSAGE_ERROR',
      details: error?.details || null
    });
  }

function deleteOutboundMessageRows({ messageId = null, threadId = null, clientMessageId = null, failedOnly = false } = {}) {
  const clauses = [];
  const params = [];
  if (messageId != null) { clauses.push('id = ?'); params.push(messageId); }
  if (threadId != null) { clauses.push('thread_id = ?'); params.push(String(threadId)); }
  if (clientMessageId != null) { clauses.push('client_message_id = ?'); params.push(String(clientMessageId)); }
  if (!clauses.length) return 0;
  const failedClause = failedOnly ? " AND delivery_status = 'failed'" : '';
  const rows = db.prepare(`SELECT id FROM messages WHERE ${clauses.join(' AND ')}${failedClause}`).all(...params);
  if (!rows.length) return 0;
  return db.transaction((messageIds) => {
    const attempts = db.prepare(`SELECT id FROM outbound_attempts WHERE message_id IN (${messageIds.map(() => '?').join(',')})`).all(...messageIds);
    if (attempts.length) {
      const attemptIds = attempts.map((row) => row.id);
      const placeholders = attemptIds.map(() => '?').join(',');
      db.prepare(`UPDATE message_queue SET outbound_attempt_id = NULL WHERE outbound_attempt_id IN (${placeholders})`).run(...attemptIds);
      db.prepare(`UPDATE messages SET latest_attempt_id = NULL WHERE latest_attempt_id IN (${placeholders})`).run(...attemptIds);
      db.prepare(`DELETE FROM outbound_attempts WHERE id IN (${placeholders})`).run(...attemptIds);
    }
    return db.prepare(`DELETE FROM messages WHERE id IN (${messageIds.map(() => '?').join(',')})`).run(...messageIds).changes;
  })(rows.map((row) => row.id));
}

  function emitOutboundCleanupResolved(threadId, pendingRow, confirmedRow) {
    const clientMessageId = String(pendingRow?.client_message_id || '');
    if (!clientMessageId.startsWith('client_') && !clientMessageId.startsWith('queue_')) return;
    io.emit('MESSAGE_SENT', {
      thread_id: String(threadId),
      client_message_id: clientMessageId,
      fb_message_id: confirmedRow?.fb_message_id || undefined,
      status: 'sent'
    });
  }

  function cleanupStalePendingOutbound(threadId) {
    if (!threadId) return 0;
    db.prepare(`
      UPDATE message_queue SET status = 'failed', error_reason = 'ATTEMPT_LOST'
      WHERE status = 'processing' AND outbound_attempt_id IS NULL
        AND processed_at IS NOT NULL AND processed_at < datetime('now', '-5 minutes')
    `).run();

    const confirmedOutgoing = db.prepare(`
      SELECT content, media_type, timestamp_ms, fb_message_id FROM messages
      WHERE thread_id = ? AND is_outgoing = 1 AND fb_message_id LIKE 'mid.%'
    `).all(String(threadId));
    if (!confirmedOutgoing.length) return 0;

    const confirmedContents = new Set(confirmedOutgoing.map(c => (c.content || '').trim()).filter(Boolean));
    const stalePending = db.prepare(`
      SELECT p.id, p.client_message_id, p.content, p.media_type, p.attachment_id, p.timestamp_ms,
             a.status AS attempt_status, aq.status AS queue_status
      FROM messages p
      LEFT JOIN outbound_attempts a ON a.id = p.latest_attempt_id
      LEFT JOIN message_queue aq ON aq.outbound_attempt_id = a.id
      WHERE p.thread_id = ? AND p.is_outgoing = 1 AND (p.fb_message_id LIKE 'pending_%' OR p.fb_message_id NOT LIKE 'mid.%')
    `).all(String(threadId));

    let deletedCount = 0;
    for (const pending of stalePending) {
      if (['queued', 'dispatching', 'awaiting_confirmation'].includes(String(pending.attempt_status || ''))) continue;
      if (['pending', 'processing'].includes(String(pending.queue_status || ''))) continue;
      const pContent = (pending.content || '').trim();
      if (pContent && confirmedContents.has(pContent)) {
        if (pending.attachment_id || (pending.media_type && pending.media_type !== 'text')) {
          continue;
        }
        const confirmedRow = confirmedOutgoing.find(c => (c.content || '').trim() === pContent);
        deleteOutboundMessageRows({ messageId: pending.id });
        emitOutboundCleanupResolved(threadId, pending, confirmedRow);
        deletedCount++;
        continue;
      }
      if (pending.attachment_id || (pending.media_type && pending.media_type !== 'text')) {
        const pTime = Number(pending.timestamp_ms) || 0;
        const matchingMidMedia = confirmedOutgoing.find(c =>
          c.media_type !== 'text' && pTime > 0 && Number(c.timestamp_ms) > 0 && Math.abs(pTime - Number(c.timestamp_ms)) <= 120000
        );
        if (matchingMidMedia) {
          deleteOutboundMessageRows({ messageId: pending.id });
          emitOutboundCleanupResolved(threadId, pending, matchingMidMedia);
          deletedCount++;
        }
      }
    }
    return deletedCount;
  }

  function normMentionKey(name) {
    return String(name || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function autoDetectMentionsFromText(text, threadId) {
    const raw = String(text || '');
    if (!raw.includes('@')) return [];
    let members;
    try {
      members = db.prepare('SELECT name FROM group_members WHERE thread_id = ?').all(threadId)
        .map((r) => String(r?.name || '').trim())
        .filter(Boolean);
    } catch (_) {
      return [];
    }
    if (!members.length) return [];
    const byKey = new Map();
    for (const name of members) {
      const key = normMentionKey(name);
      if (key && !byKey.has(key)) byKey.set(key, name);
    }
    const found = [];
    const seen = new Set();
    const re = /(^|\s)@([^\n@]{1,120})/g;
    let match;
    while ((match = re.exec(raw)) !== null) {
      const tokens = String(match[2] || '').split(/\s+/).filter(Boolean);
      for (let len = Math.min(6, tokens.length); len >= 1; len--) {
        const name = byKey.get(normMentionKey(tokens.slice(0, len).join(' ')));
        if (name) {
          if (!seen.has(name)) { seen.add(name); found.push({ name, user_id: '' }); }
          break;
        }
      }
    }
    return found;
  }

const personalDirectSendChains = new Map();
const pageThreadSendChains = new Map();
function enqueueSerialChain(chainMap, rawKey, operation) {
  const key = String(rawKey || 'default');
  const prev = chainMap.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(operation);
  chainMap.set(key, next);
  next.finally(() => {
    if (chainMap.get(key) === next) chainMap.delete(key);
  }).catch(() => {});
  return next;
}

async function sendViaExtension(thread_id, text, client_message_id = null, mentions = null) {
  let mentionList = Array.isArray(mentions)
    ? mentions.slice(0, 20)
      .map((m) => ({ name: String(m?.name || '').trim().slice(0, 80), user_id: String(m?.user_id ?? m?.userId ?? '').trim().slice(0, 40) }))
      .filter((m) => m.name)
    : [];
  const autoMentions = autoDetectMentionsFromText(text, thread_id);
  if (autoMentions.length) {
    const keys = new Set(mentionList.map((m) => normMentionKey(m.name)));
    for (const am of autoMentions) {
      const key = normMentionKey(am.name);
      if (!keys.has(key)) { keys.add(key); mentionList.push(am); }
    }
    mentionList = mentionList.slice(0, 20);
    console.log(`[Mention] auto-split thread=${thread_id}: ${mentionList.map((m) => m.name).join(' | ')}`);
  }
  const thread = db.prepare(
    'SELECT account_id, contact_name, thread_url FROM threads WHERE id = ?'
  ).get(thread_id);
  if (!thread) throw new Error(`Thread ${thread_id} không tồn tại`);

  const { sourceType } = ConversationRepository.getThreadSource(thread_id);
  const isPageThread = sourceType === 'page_messenger';

  let clientMsgId;
  let queueId = null;
  if (isPageThread) {
    queueId = MessageQueueRepository.insert({ thread_id, account_id: thread.account_id, content: text });
    clientMsgId = `queue_${queueId}`;
  } else {
    clientMsgId = client_message_id || `client_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  }
  const pendingFbId = `pending_${clientMsgId}`;
  const trace = (stage, extra = {}) => console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage, thread_id: String(thread_id), client_message_id: clientMsgId, route: isPageThread ? 'page_queue' : 'direct_extension', at: new Date().toISOString(), ...extra }));
  trace('BACKEND_SEND_REQUEST', queueId ? { queue_id: queueId } : {});

  // Insert optimistic DB row synchronously in strict arrival order BEFORE any
  // async socket wait so rapid operator bursts always preserve exact sequence_order.
  const maxSeqRow = db.prepare('SELECT MAX(COALESCE(sequence_order, id)) AS max_seq FROM messages WHERE thread_id = ?').get(thread_id);
  const nextSeq = (Number.isFinite(Number(maxSeqRow?.max_seq)) && Number(maxSeqRow.max_seq) > 0) ? Number(maxSeqRow.max_seq) + 1 : 1;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  const result = db.prepare(`
    INSERT INTO messages (thread_id, fb_message_id, client_message_id, sender_id, content, is_outgoing, delivery_status, sequence_order, timestamp_ms, timestamp_source, created_at)
    VALUES (?, ?, ?, 'SYSTEM', ?, 1, 'pending', ?, ?, 'client_submit', ?)
  `).run(thread_id, pendingFbId, clientMsgId, text, nextSeq, nowMs, nowIso);
  trace('BACKEND_PENDING_CREATED', { row_id: result.lastInsertRowid, sequence_order: nextSeq, timestamp_ms: nowMs });

  db.prepare(`
    UPDATE threads SET last_message = ?, last_activity = CURRENT_TIMESTAMP WHERE id = ?
  `).run(text, thread_id);

  io.emit('NEW_MESSAGE', {
    id: result.lastInsertRowid,
    thread_id,
    content: text,
    is_outgoing: true,
    status: 'pending',
    created_at: nowIso,
    client_message_id: clientMsgId,
    original_client_message_id: client_message_id || clientMsgId
  });

  if (isPageThread) {
    trace('BACKEND_QUEUED_FOR_PAGE_SEND');
    return;
  }

  return enqueueSerialChain(personalDirectSendChains, thread.account_id, async () => {
    let extWs = extensionConnections.get(thread.account_id);
    if (!extWs || extWs.readyState !== WebSocket.OPEN) {
      const startWait = Date.now();
      while ((!extWs || extWs.readyState !== WebSocket.OPEN) && Date.now() - startWait < 8000) {
        await new Promise(resolve => setTimeout(resolve, 500));
        extWs = extensionConnections.get(thread.account_id);
      }
    }
    if (!extWs || extWs.readyState !== WebSocket.OPEN) {
      db.prepare('DELETE FROM messages WHERE id = ? AND is_outgoing = 1').run(result.lastInsertRowid);
      throw new Error(`Extension cho tài khoản ${thread.account_id} không kết nối`);
    }

    extWs.send(JSON.stringify({
      type: 'SEND_MESSAGE',
      data: {
        account_id: thread.account_id,
        thread_id,
        thread_url: thread.thread_url || null,
        expected_contact_name: thread.contact_name || null,
        known_message_ids: recipientHistory(db, thread_id, thread.account_id),
        content: text,
        client_message_id: clientMsgId,
        ...(mentionList.length ? { mentions: mentionList } : {})
      }
    }));
    trace('BACKEND_DISPATCHED_EXTENSION');

    // Never leave the CRM bubble pending forever when an extension handler
    // stalls before returning SEND_MESSAGE_RESULT. Nhưng KHÔNG đánh failed để tránh hiện nút Thử lại.
    // Chỉ delete khi tin đã lưu ở chỗ khác (echo/history bắt được mid thật).
    const sweeperTimer = setTimeout(() => {
      try {
      const pending = db.prepare(`
        SELECT id, fb_message_id, content, created_at FROM messages
        WHERE client_message_id = ? AND delivery_status = 'pending'
      `).get(clientMsgId);
      if (!pending) return;

      if (pending.fb_message_id && !String(pending.fb_message_id).startsWith('pending_')) {
        console.log(`[WS] Sweeper thấy mid thật cho ${clientMsgId}, giữ pending.`);
        return;
      }

      const capturedElsewhere = db.prepare(`
        SELECT id FROM messages
        WHERE thread_id = ? AND is_outgoing = 1 AND id != ?
          AND COALESCE(content, '') = COALESCE(?, '')
          AND (fb_message_id LIKE 'mid.%' OR fb_message_id LIKE '%@msgr.%')
          AND datetime(created_at) >= datetime(?)
        LIMIT 1
      `).get(thread_id, pending.id, pending.content ?? text, pending.created_at || new Date().toISOString());

      if (capturedElsewhere) {
        deleteOutboundMessageRows({ messageId: pending.id });
        io.emit('MESSAGE_SENT', {
          thread_id,
          client_message_id: clientMsgId,
          status: 'sent'
        });
        console.log(`[WS] Sweeper tìm thấy bản trùng cho ${clientMsgId}, xóa row optimistic.`);
        return;
      }

      console.log(`[WS] Sweeper giữ pending ${clientMsgId} (+30s), chờ echo/crawler.`);
      } catch (_) {}
    }, 30000);
    if (typeof sweeperTimer.unref === 'function') sweeperTimer.unref();
  });
}

  async function sendPageThreadViaGraphAttachment(thread_id, text, client_message_id, attachment_id, socket) {
    const LocalAttachmentStageTokenStore = require('../services/LocalAttachmentStageTokenStore');
    const { checksumSha256 } = require('../services/attachmentValidation');
    const threadRow = db.prepare(`
      SELECT t.id, t.account_id, t.contact_name, t.thread_url, s.id AS source_id, s.external_id AS page_id, s.source_type, s.owner_account_id
      FROM threads t LEFT JOIN inbox_sources s ON s.id = t.source_id
      WHERE t.id = ?
    `).get(thread_id);
    if (!threadRow || threadRow.source_type !== 'page_messenger' || !threadRow.source_id) {
      throw new Error('Thread Page không hợp lệ hoặc thiếu Page source.');
    }
    const att = db.prepare('SELECT * FROM outbound_attachments WHERE id = ?').get(attachment_id);
    if (!att || !att.storage_path || !fs.existsSync(att.storage_path)) {
      throw new Error('Tệp đính kèm không còn trên máy — hãy đính lại file.');
    }
    const psid = String(thread_id).includes(':') ? String(thread_id).split(':').pop() : String(thread_id);
    const maxSeqRow = db.prepare('SELECT MAX(COALESCE(sequence_order, id)) AS max_seq FROM messages WHERE thread_id = ?').get(thread_id);
    const nextSeq = (Number.isFinite(Number(maxSeqRow?.max_seq)) && Number(maxSeqRow.max_seq) > 0) ? Number(maxSeqRow.max_seq) + 1 : 1;
    const clientMsgId = client_message_id || `client_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const nowMs = Date.now();
    const pendingFbId = `pending_${clientMsgId}`;
    const captionText = String(text || '').trim();
    const storedMediaUrl = `/api/outbound-attachments/${att.id}/content`;
    const insert = db.prepare(`
      INSERT INTO messages (thread_id, fb_message_id, client_message_id, sender_id, content, media_type, media_url, attachment_id, media_name, media_mime_type, media_size, is_outgoing, sender_role, delivery_status, sequence_order, timestamp_ms, timestamp_source, created_at)
      VALUES (?, ?, ?, 'SYSTEM', ?, ?, ?, ?, ?, ?, ?, 1, 'operator', 'pending', ?, ?, 'client_submit', ?)
    `).run(
      thread_id,
      pendingFbId,
      clientMsgId,
      captionText || null,
      att.media_type,
      storedMediaUrl,
      att.id,
      att.safe_name || att.original_name || null,
      att.mime_type || null,
      att.byte_size || null,
      nextSeq,
      nowMs,
      new Date(nowMs).toISOString()
    );
    const rowId = insert.lastInsertRowid;
    db.prepare('UPDATE threads SET last_message = ?, last_activity = CURRENT_TIMESTAMP WHERE id = ?')
      .run(captionText || (att.media_type === 'image' ? '[Hình ảnh]' : ('[' + att.media_type + ']')), thread_id);
    const pendingRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
    io.emit('NEW_MESSAGE', withAttachmentAccessUrl({ ...pendingRow, status: 'pending' }));

    const failPageSend = async (err) => {
      db.prepare("UPDATE messages SET delivery_status = 'failed', delivery_error = ? WHERE id = ?").run(String(err.message || err), rowId);
      const failedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
      io.emit('NEW_MESSAGE', withAttachmentAccessUrl({ ...failedRow, thread_id, account_id: threadRow.account_id }));
      throw err;
    };

    const fallbackToDom = async (reason, { textOnly = false } = {}) => {
      console.log(`[PageApi] 🔄 Chuyển gửi attachment+text sang DOM Business Suite — reason=${reason} rowId=${rowId} page=${threadRow.page_id} psid=${psid} textOnly=${textOnly}`);
      if (!threadRow.owner_account_id) {
        const err = new Error('Page chưa gắn nick quản lý (owner_account_id).');
        err.code = 'PAGE_OWNER_UNKNOWN';
        return await failPageSend(err);
      }
      const adminWs = extensionConnections.get(threadRow.owner_account_id);
      if (!adminWs || adminWs.readyState !== 1) {
        db.prepare("UPDATE messages SET delivery_channel = 'dom' WHERE id = ?").run(rowId);
        const err = new Error('Hội thoại ngoài khung 24h — cần mở Chrome của nick quản lý Page rồi thử lại.');
        err.code = 'FAILED_ADMIN_OFFLINE';
        return await failPageSend(err);
      }
      db.prepare("UPDATE messages SET delivery_channel = 'dom' WHERE id = ?").run(rowId);
      const extractUid = (url) => {
        if (!url) return null;
        const m1 = String(url).match(/[?&]id=(\d+)/);
        if (m1) return m1[1];
        const m2 = String(url).match(/facebook\.com\/(?:profile\.php\?id=)?(\d+)/);
        if (m2 && !['1000', 'pages'].includes(m2[1])) return m2[1];
        return null;
      };
      let resolvedCustomerUid = null;
      try {
        const contactRow = db.prepare('SELECT profile_url FROM contacts WHERE thread_id = ?').get(thread_id);
        resolvedCustomerUid = extractUid(contactRow?.profile_url);
        if (!resolvedCustomerUid && threadRow.contact_name) {
          const matchByName = db.prepare('SELECT profile_url FROM contacts WHERE name = ? AND profile_url IS NOT NULL LIMIT 1').get(threadRow.contact_name);
          resolvedCustomerUid = extractUid(matchByName?.profile_url);
        }
      } catch (_) {}

      let builtAttachment = null;
      if (!textOnly) {
        const fileBytes = fs.readFileSync(att.storage_path);
        const fileName = att.original_name || att.safe_name || 'attachment';
        builtAttachment = {
          id: att.id,
          media_type: String(att.mime_type || '').startsWith('video/') ? 'video' : (att.media_type || 'image'),
          mime_type: att.mime_type,
          name: fileName,
          byte_size: fileBytes.length,
          checksum_sha256: att.checksum_sha256 || checksumSha256(fileBytes),
          local_path: att.storage_path,
          local_url: LocalAttachmentStageTokenStore.issueStageUrl(att.storage_path, att.mime_type, fileName),
        };
      }

      const envelope = {
        type: 'SEND_QUEUED_MESSAGE',
        data: {
          contract_version: builtAttachment ? 2 : 1,
          queue_id: String(rowId),
          thread_id,
          recipient_thread_id: psid,
          thread_url: threadRow.thread_url || null,
          expected_contact_name: threadRow.contact_name || null,
          customer_uid: resolvedCustomerUid || null,
          account_id: threadRow.owner_account_id,
          content: captionText,
          ...(builtAttachment ? { attachment: builtAttachment } : {}),
          source_type: 'page_messenger',
          page_id: threadRow.page_id,
          source_id: threadRow.source_id,
          dispatch_mode: 'business_suite_single_tab'
        }
      };
      try {
        adminWs.send(JSON.stringify(envelope));
      } catch (_) {
        const err = new Error('Không gửi được lệnh cho Chrome admin.');
        err.code = 'DOM_DISPATCH_FAILED';
        return await failPageSend(err);
      }
      return { success: true, dispatchedViaDom: true };
    };

    try {
      const window = pageApiService.classifyReplyWindow(thread_id);
      if (window.status === 'outside') {
        return await fallbackToDom('REPLY_WINDOW_OUTSIDE_24H');
      }

      const mediaResult = await pageApiService.sendPageAttachment(threadRow.source_id, psid, att, db);
      if (!mediaResult.success) {
        if (mediaResult.fallbackToDom) {
          return await fallbackToDom('GRAPH_2018001_OUTSIDE_WINDOW');
        }
        const err = new Error(mediaResult.error || 'Gửi tệp thất bại.');
        err.code = mediaResult.errorCode || 'GRAPH_ERROR';
        throw err;
      }

      // Meta Graph API yêu cầu tách riêng 2 request cho attachment và text.
      // Ngay sau khi gửi ảnh/video/file thành công, gửi nối tiếp lời nhắn đi kèm.
      if (captionText) {
        const textResult = await pageApiService.sendPageMessage(threadRow.source_id, psid, captionText, db);
        if (!textResult.success) {
          if (textResult.fallbackToDom) {
            return await fallbackToDom('GRAPH_2018001_CAPTION_OUTSIDE_WINDOW', { textOnly: true });
          }
          const err = new Error('Đã gửi tệp đính kèm nhưng gửi lời nhắn đi kèm thất bại: ' + (textResult.error || 'Graph API lỗi'));
          err.code = textResult.errorCode || 'PAGE_CAPTION_SEND_FAILED';
          throw err;
        }
      }

      db.prepare(`
        UPDATE messages SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL, delivery_channel = 'graph_api' WHERE id = ?
      `).run(mediaResult.messageId || pendingFbId, rowId);
      try {
        db.prepare("UPDATE outbound_attachments SET status = 'sent', consumed_by_message_id = ? WHERE id = ?").run(rowId, attachment_id);
      } catch (_) {}
      const sentRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
      console.log(`[PageApi] ✅ Đã gửi ${att.media_type}${captionText ? ' + text' : ''} qua Page thread=${thread_id} mid=${mediaResult.messageId || 'n/a'}`);
      io.emit('MESSAGE_SENT', { thread_id, client_message_id: clientMsgId, fb_message_id: mediaResult.messageId || pendingFbId, status: 'sent' });
      io.emit('NEW_MESSAGE', withAttachmentAccessUrl({ ...sentRow, thread_id, account_id: threadRow.account_id }));
      io.emit('THREAD_LIST_UPDATED', { thread_id, account_id: threadRow.account_id });
    } catch (err) {
      await failPageSend(err);
    }
  }

  async function sendPageThreadViaGraph(thread_id, text, client_message_id, socket) {
    const threadRow = db.prepare(`
      SELECT t.id, t.account_id, t.contact_name, t.thread_url, s.id AS source_id, s.external_id AS page_id, s.source_type, s.owner_account_id
      FROM threads t LEFT JOIN inbox_sources s ON s.id = t.source_id
      WHERE t.id = ?
    `).get(thread_id);
    if (!threadRow || threadRow.source_type !== 'page_messenger' || !threadRow.source_id) {
      throw new Error('Thread Page không hợp lệ hoặc thiếu Page source.');
    }
    const psid = String(thread_id).includes(':') ? String(thread_id).split(':').pop() : String(thread_id);

    const maxSeqRow = db.prepare('SELECT MAX(COALESCE(sequence_order, id)) AS max_seq FROM messages WHERE thread_id = ?').get(thread_id);
    const nextSeq = (Number.isFinite(Number(maxSeqRow?.max_seq)) && Number(maxSeqRow.max_seq) > 0) ? Number(maxSeqRow.max_seq) + 1 : 1;
    const clientMsgId = client_message_id || `client_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const nowMs = Date.now();
    const pendingFbId = `pending_${clientMsgId}`;
    const insert = db.prepare(`
      INSERT INTO messages (thread_id, fb_message_id, client_message_id, sender_id, content, is_outgoing, sender_role, delivery_status, sequence_order, timestamp_ms, timestamp_source, created_at)
      VALUES (?, ?, ?, 'SYSTEM', ?, 1, 'operator', 'pending', ?, ?, 'client_submit', ?)
    `).run(thread_id, pendingFbId, clientMsgId, text, nextSeq, nowMs, new Date(nowMs).toISOString());
    const rowId = insert.lastInsertRowid;
    db.prepare('UPDATE threads SET last_message = ?, last_activity = CURRENT_TIMESTAMP WHERE id = ?').run(text, thread_id);

    const pendingRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
    io.emit('NEW_MESSAGE', { ...pendingRow, status: 'pending' });

    return enqueueSerialChain(pageThreadSendChains, thread_id, async () => {
    const fallbackToDom = async (reason) => {
      console.log(`[PageApi] 🔄 Quyết định chuyển luồng DOM — reason=${reason} rowId=${rowId} page=${threadRow.page_id} psid=${psid} owner_account_id=${threadRow.owner_account_id || 'none'} contact=${threadRow.contact_name || 'none'}`);
      if (!threadRow.owner_account_id) {
        db.prepare("UPDATE messages SET delivery_status = 'failed', delivery_error = ? WHERE id = ?")
          .run('Page chưa gắn nick quản lý (owner_account_id).', rowId);
        const failedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
        io.emit('NEW_MESSAGE', { ...failedRow, thread_id, account_id: threadRow.account_id });
        const err = new Error('Page chưa gắn nick quản lý.');
        err.code = 'PAGE_OWNER_UNKNOWN';
        throw err;
      }
      const adminWs = extensionConnections.get(threadRow.owner_account_id);
      if (!adminWs || adminWs.readyState !== 1) {
        db.prepare("UPDATE messages SET delivery_status = 'failed', delivery_error = ?, delivery_channel = 'dom' WHERE id = ?")
          .run('Chrome của nick quản lý Page chưa bật. Hãy mở Chrome, đăng nhập app rồi bấm "Thử lại".', rowId);
        const failedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
        io.emit('NEW_MESSAGE', { ...failedRow, thread_id, account_id: threadRow.account_id });
        const err = new Error('Chrome của nick quản lý Page chưa bật.');
        err.code = 'FAILED_ADMIN_OFFLINE';
        throw err;
      }

      db.prepare(`UPDATE messages SET delivery_channel = 'dom' WHERE id = ?`).run(rowId);

      const extractUid = (url) => {
        if (!url) return null;
        const m1 = String(url).match(/[?&]id=(\d+)/);
        if (m1) return m1[1];
        const m2 = String(url).match(/facebook\.com\/(?:profile\.php\?id=)?(\d+)/);
        if (m2 && !['1000', 'pages'].includes(m2[1])) return m2[1];
        return null;
      };
      let resolvedCustomerUid = null;
      try {
        const contactRow = db.prepare('SELECT profile_url FROM contacts WHERE thread_id = ?').get(thread_id);
        resolvedCustomerUid = extractUid(contactRow?.profile_url);
        if (!resolvedCustomerUid && threadRow.contact_name) {
          const matchByName = db.prepare('SELECT profile_url FROM contacts WHERE name = ? AND profile_url IS NOT NULL LIMIT 1').get(threadRow.contact_name);
          resolvedCustomerUid = extractUid(matchByName?.profile_url);
        }
      } catch (_) {}

      const envelope = {
        type: 'SEND_QUEUED_MESSAGE',
        data: {
          contract_version: 1,
          queue_id: rowId,
          thread_id: thread_id,
          recipient_thread_id: psid,
          thread_url: threadRow.thread_url || null,
          expected_contact_name: threadRow.contact_name || null,
          customer_uid: resolvedCustomerUid || null,
          account_id: threadRow.owner_account_id,
          content: text,
          source_type: 'page_messenger',
          page_id: threadRow.page_id,
          source_id: threadRow.source_id,
          dispatch_mode: 'business_suite_single_tab'
        }
      };
      try {
        adminWs.send(JSON.stringify(envelope));
      } catch (sendErr) {
        db.prepare("UPDATE messages SET delivery_status = 'failed', delivery_error = ? WHERE id = ?")
          .run('Không gửi được lệnh cho Chrome admin.', rowId);
        const failedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
        io.emit('NEW_MESSAGE', { ...failedRow, thread_id, account_id: threadRow.account_id });
        const err = new Error('Không gửi được lệnh cho Chrome admin.');
        err.code = 'DOM_DISPATCH_FAILED';
        throw err;
      }
      console.log(`[PageApi] 🔄 Chuyển luồng DOM: rowId=${rowId} page=${threadRow.page_id} psid=${psid} admin=${threadRow.owner_account_id}`);
      return { success: true, dispatchedViaDom: true };
    };

    const window = pageApiService.classifyReplyWindow(thread_id);
    if (window.status === 'outside') {
      return await fallbackToDom('REPLY_WINDOW_OUTSIDE_24H');
    }

    const result = await pageApiService.sendPageMessage(threadRow.source_id, psid, text);
    if (result.success) {
      db.prepare(`
        UPDATE messages SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL WHERE id = ?
      `).run(result.messageId || pendingFbId, rowId);
      const sentRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
      console.log(`[PageApi] ✅ Đã gửi tin Page thread=${thread_id} page=${threadRow.page_id} mid=${result.messageId || 'n/a'}`);
      io.emit('NEW_MESSAGE', { ...sentRow, thread_id, account_id: threadRow.account_id });
      io.emit('THREAD_LIST_UPDATED', { thread_id, account_id: threadRow.account_id });
      return { success: true };
    }

    if (result.fallbackToDom) {
      return await fallbackToDom('GRAPH_2018001_OUTSIDE_WINDOW');
    }

    db.prepare(`
      UPDATE messages SET delivery_status = 'failed', delivery_error = ? WHERE id = ?
    `).run(String(result.error || 'SEND_FAILED'), rowId);
    const failedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
    io.emit('NEW_MESSAGE', { ...failedRow, thread_id, account_id: threadRow.account_id });
    const err = new Error(result.error || 'Gửi tin nhắn Page thất bại.');
    err.code = result.errorCode || 'SEND_FAILED';
    throw err;
    });
  }

function enqueueCampaignMessage({ campaign, recipient, attempt, content, attachment = null, manifest = null }) {
  const route = CampaignEligibilityService.revalidateSnapshotRecipient(recipient, db, {
    getConnection: (accId) => extensionConnections.get(accId),
    hasAttachment: Boolean(attachment) || Boolean(manifest),
    attachmentMediaType: manifest ? 'file' : (attachment?.media_type || null)
  });
  const effectiveSourceType = route.source_type;
  const effectiveSourceId = route.source_id;
  const pageId = effectiveSourceType === "page_messenger" ? route.source_external_id : null;

  const config = CampaignService.getConfig();
  if (config.testMode && effectiveSourceId && !config.testSourceIds.includes(String(effectiveSourceId))) {
    const error = new Error('Source không nằm trong CAMPAIGN_TEST_SOURCE_IDS');
    error.code = 'SOURCE_UNAVAILABLE';
    throw error;
  }
  if (CampaignRepository.countAccountSentToday(recipient.account_id, db, { excludeAttemptId: attempt?.id }) >= config.accountDailyCap) {
    const error = new Error("Tài khoản đã đạt giới hạn gửi trong ngày");
    error.code = "SEND_LIMIT_REACHED";
    throw error;
  }

  const { queueId, clientMessageId, messageId } = MessageQueueRepository.insertCampaignDispatch({
    thread_id: recipient.thread_id,
    account_id: recipient.account_id,
    source_id: effectiveSourceId,
    source_type: effectiveSourceType,
    page_id: pageId,
    content,
    attachment_id: attachment?.id || null,
    attachment_path: attachment?.storage_path || null,
    attachment_mime_type: attachment?.mime_type || null,
    attachment_name: attachment?.original_name || null,
    attachment_media_type: attachment?.media_type || null,
    attachment_byte_size: attachment?.byte_size || null,
    attachment_checksum: attachment?.checksum || null,
    manifest_id: manifest?.id || null,
    campaign_id: campaign.id,
    campaign_recipient_id: recipient.id,
    campaign_attempt_id: attempt.id,
    idempotency_key: attempt.idempotency_key
  }, db);
  io.emit("NEW_MESSAGE", {
    id: messageId,
    thread_id: recipient.thread_id,
    content,
    is_outgoing: true,
    status: "pending",
    created_at: new Date().toISOString(),
    client_message_id: clientMessageId,
    original_client_message_id: clientMessageId,
    campaign_id: campaign.id,
    campaign_recipient_id: recipient.id
  });
  return { queueId, clientMessageId };
}

  function updateQueueStatusFromClientMessage(clientMessageId, status, errorReason = null) {
    if (typeof clientMessageId !== 'string' || !clientMessageId.startsWith('queue_')) return false;
    const queueId = clientMessageId.slice('queue_'.length);
    if (!queueId) return false;
    const updated = MessageQueueRepository.updateStatus(queueId, status, errorReason);
    if (updated && status === 'sent') {
      try { CommentLeadsService.markQueueSent(queueId); } catch (_) {}
    }
    if (updated && status === 'failed') {
      try { CommentLeadsService.markQueueFailed(queueId, errorReason); } catch (_) {}
    }
    return updated;
  }

  function ensureThreadRecord({ threadId, accountId, contactName, pageId, initialLastMessage = 'Chưa có tin nhắn' }, database = db) {
    if (!threadId) return null;
    const tid = String(threadId);
    let existing = database.prepare('SELECT id, contact_name, source_id, account_id FROM threads WHERE id = ?').get(tid);
    if (!existing) {
      const cleanName = (contactName && !isInvalidContactName(contactName)) ? cleanContactName(contactName) : 'Khách hàng';
      ConversationRepository.upsertThread({
        id: tid,
        account_id: accountId,
        contact_name: cleanName,
        last_message: initialLastMessage,
        is_unread: 0,
        inbox_folder: 'INBOX'
      }, database);
      existing = database.prepare('SELECT id, contact_name, source_id, account_id FROM threads WHERE id = ?').get(tid);
      console.log(`[ensureThreadRecord] ✅ Tự động tạo bản ghi thread: ${tid} (account=${accountId}, name="${cleanName}")`);

      if (io) {
        io.emit('THREAD_CREATED', {
          thread_id: tid,
          account_id: accountId,
          source_id: pageId ? ('src_page_' + pageId) : null,
          contact_name: cleanName
        });
      }
    }
    if (pageId) {
      try {
        InboxSourceService.ensurePageSource({
          pageId: String(pageId),
          accountId: accountId || existing?.account_id,
          threadId: tid
        }, database);
      } catch (e) {
        console.warn('[ensureThreadRecord] ensurePageSource error:', e.message);
      }
    }
    return existing;
  }

  return {
    requireLocalCrmRequest,
    getLocalOperatorId,
    getRichMessageCapabilityOptions,
    createAttachmentContentToken,
    verifyAttachmentContentToken,
    withAttachmentAccessUrl,
    hasMessageMediaPayload,
    isRenderableStoredMessage,
    upsertMemberAvatar,
    resolveReplyTargetRow,
    storeReplyTargetForRow,
    prepareMessagesForClient,
    isRecentOutgoingTextEcho,
    inboundMediaHydration,
    sendRichMessageError,
    deleteOutboundMessageRows,
    emitOutboundCleanupResolved,
    cleanupStalePendingOutbound,
    normMentionKey,
    autoDetectMentionsFromText,
    sendViaExtension,
    sendPageThreadViaGraphAttachment,
    sendPageThreadViaGraph,
    enqueueCampaignMessage,
    updateQueueStatusFromClientMessage,
    ensureThreadRecord,
  };
}

module.exports = { createMessageDeliveryHelpers };
