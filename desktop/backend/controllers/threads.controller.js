const path = require('path');
const WebSocket = require('ws');
const PageApiService = require('../services/PageApiService');

function createThreadsController(ctx) {
  const {
    db,
    io,
    APP_DATA_ROOT,
    enterpriseAccess,
    assignmentManager,
    followupService,
    InboxSyncScheduler,
    OutboundAttachmentService,
    RichMessageCapabilityService,
    ConversationRepository,
    OutboundDomCorrelationService,
    resolveInternalThreadId,
    state,
    messageDeliveryHelpers,
  } = ctx;

  const { extensionConnections } = state;
  const {
    getRichMessageCapabilityOptions,
    createAttachmentContentToken,
    verifyAttachmentContentToken,
    sendRichMessageError,
    inboundMediaHydration,
    deleteOutboundMessageRows,
    cleanupStalePendingOutbound,
    prepareMessagesForClient,
  } = messageDeliveryHelpers;

  const CAMPAIGN_ATTACHMENTS_DIR = path.join(APP_DATA_ROOT, 'campaign-attachments');

  function sendFollowupError(res, error) {
    return res.status(error.statusCode || 500).json({ error: error.message || 'Không thể cập nhật follow-up.' });
  }

  function getWaitingCount(req, res) {
    try {
      const accessibleAccountIds = enterpriseAccess.listAccounts(req.user).map((account) => String(account.id));
      res.setHeader('Cache-Control', 'no-store');
      if (accessibleAccountIds.length === 0) return res.json({ count: 0 });
      const placeholders = accessibleAccountIds.map(() => '?').join(',');
      const row = db.prepare(`
        SELECT COUNT(*) as count FROM threads t
        JOIN accounts a ON a.id = t.account_id
        WHERE COALESCE(t.inbox_folder, 'INBOX') IN ('MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE')
        AND t.archived_at IS NULL
        AND t.account_id IN (${placeholders})
      `).get(...accessibleAccountIds);
      res.json({ count: row?.count || 0 });
    } catch (error) {
      res.json({ count: 0 });
    }
  }

  function listThreads(req, res) {
    const { tab = 'ALL', source = 'all', limit, offset } = req.query;
    const threads = assignmentManager.getThreadsByFilter(req.user.id, req.user.role, tab, source, req.user.company_id, req.user.company_role, req.user.username);
    const lim = Math.min(500, Math.max(0, parseInt(limit, 10) || 0));
    if (lim) {
      const off = Math.max(0, parseInt(offset, 10) || 0);
      return res.json({ threads: threads.slice(off, off + lim), total: threads.length, hasMore: off + lim < threads.length });
    }
    res.json(threads);
  }

  function setReminder(req, res) {
    try {
      res.json(followupService.setReminder(req.params.id, req.body?.due_at, req.body?.note));
    } catch (error) {
      sendFollowupError(res, error);
    }
  }

  function completeReminder(req, res) {
    try {
      res.json(followupService.completeReminder(req.params.id));
    } catch (error) {
      sendFollowupError(res, error);
    }
  }

  function cancelReminder(req, res) {
    try {
      res.json(followupService.cancelReminder(req.params.id));
    } catch (error) {
      sendFollowupError(res, error);
    }
  }

  function archiveThread(req, res) {
    try {
      const result = followupService.archive(req.params.id);
      res.json({ success: true, archived_at: result.archived_at });
    } catch (error) {
      sendFollowupError(res, error);
    }
  }

  function restoreThread(req, res) {
    try {
      followupService.restore(req.params.id);
      res.json({ success: true, archived_at: null });
    } catch (error) {
      sendFollowupError(res, error);
    }
  }

  function setThreadUnread(req, res) {
    try {
      const rawId = String(req.params.id || '').trim();
      const row = db.prepare(`
        SELECT id, account_id, external_thread_id, is_unread, unread_manual FROM threads
        WHERE id = ? OR external_thread_id = ? OR id LIKE '%:' || ?
        ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
        LIMIT 1
      `).get(rawId, rawId, rawId, rawId);
      if (!row) return res.status(404).json({ error: 'Không tìm thấy hội thoại.' });
      const id = String(row.id);
      const desired = req.body && req.body.unread !== undefined ? Number(req.body.unread) : null;
      const next = desired === null ? (Number(row.is_unread) ? 0 : 1) : (desired ? 1 : 0);
      const nextManual = next ? 1 : -1;
      if (next === 0) {
        const nowMs = Date.now();
        if (!globalThis.__CRM_OPERATOR_READ_AT__) globalThis.__CRM_OPERATOR_READ_AT__ = new Map();
        globalThis.__CRM_OPERATOR_READ_AT__.set(id, nowMs);
        globalThis.__CRM_OPERATOR_READ_AT__.set(rawId, nowMs);
        if (row.external_thread_id) {
          globalThis.__CRM_OPERATOR_READ_AT__.set(String(row.external_thread_id), nowMs);
        }
        if (row.account_id && state?.mediaHintLastSeen) {
          state.mediaHintLastSeen.delete(`${row.account_id}:${id}`);
          state.mediaHintLastSeen.delete(`${row.account_id}:${rawId}`);
          if (row.external_thread_id) {
            state.mediaHintLastSeen.delete(`${row.account_id}:${row.external_thread_id}`);
          }
        }
        const maxMsgRow = db.prepare('SELECT MAX(timestamp_ms) AS maxTs FROM messages WHERE thread_id = ?').get(id);
        const watermarkTs = Math.max(Number(maxMsgRow?.maxTs || 0), nowMs);
        db.prepare(`
          UPDATE threads
          SET is_unread = 0, unread_manual = -1,
              last_read_ts = MAX(COALESCE(last_read_ts, 0), ?)
          WHERE id = ? OR external_thread_id = ?
        `).run(watermarkTs, id, rawId);
      } else {
        db.prepare('UPDATE threads SET is_unread = ?, unread_manual = ? WHERE id = ? OR external_thread_id = ?').run(next, nextManual, id, rawId);
      }
      io.emit('THREAD_UNREAD_CHANGED', { thread_id: id, is_unread: next, unread_manual: nextManual });
      res.json({ success: true, id, is_unread: next, unread_manual: nextManual });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Không thể cập nhật trạng thái chưa đọc.' });
    }
  }

  function markThreadSeen(req, res) {
    try {
      const rawId = req.params.id;
      const accountId = req.body?.account_id || null;
      const canonicalId = resolveInternalThreadId(db, accountId, rawId) || rawId;
      const last = db.prepare(
        'SELECT id FROM messages WHERE thread_id = ? AND is_outgoing = 1 ORDER BY COALESCE(sequence_order, id) DESC LIMIT 1'
      ).get(canonicalId);
      if (!last) return res.json({ success: true, last_seen_message_id: null });
      const prev = db.prepare('SELECT last_seen_message_id FROM threads WHERE id = ?').get(canonicalId);
      if (String(prev?.last_seen_message_id || '') !== String(last.id)) {
        db.prepare('UPDATE threads SET last_seen_message_id = ? WHERE id = ?').run(String(last.id), canonicalId);
        io.emit('THREAD_SEEN', { thread_id: String(canonicalId), last_seen_message_id: String(last.id) });
      }
      res.json({ success: true, last_seen_message_id: String(last.id) });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Không thể ghi nhận đã xem.' });
    }
  }

  function pinThread(req, res) {
    try {
      const id = req.params.id;
      const row = db.prepare('SELECT pinned FROM threads WHERE id = ?').get(id);
      if (!row) return res.status(404).json({ error: 'Không tìm thấy hội thoại.' });
      const desired = req.body && req.body.pinned !== undefined ? Number(req.body.pinned) : null;
      const next = desired === null ? (Number(row.pinned) ? 0 : 1) : (desired ? 1 : 0);
      let pinnedAt = null;
      if (next !== Number(row.pinned)) {
        if (next === 1) {
          pinnedAt = db.prepare("SELECT strftime('%Y-%m-%d %H:%M:%f', 'now') AS ts").get().ts;
          db.prepare('UPDATE threads SET pinned = ?, pinned_at = ? WHERE id = ?').run(next, pinnedAt, id);
        } else {
          db.prepare('UPDATE threads SET pinned = ?, pinned_at = NULL WHERE id = ?').run(next, id);
        }
      } else if (next === 1) {
        pinnedAt = db.prepare('SELECT pinned_at FROM threads WHERE id = ?').get(id)?.pinned_at || null;
      }
      io.emit('THREAD_PIN_CHANGED', { thread_id: String(id), pinned: next, pinned_at: pinnedAt });
      res.json({ success: true, id: String(id), pinned: next, pinned_at: pinnedAt });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Không thể cập nhật trạng thái ghim.' });
    }
  }

  function assignThread(req, res) {
    const user_id = req.user.id;
    const result = assignmentManager.assignThread(req.params.id, user_id);
    if (result.success) io.emit('THREAD_ASSIGNED', { thread_id: req.params.id, user_id });
    res.json(result);
  }

  function completeThread(req, res) {
    const result = assignmentManager.completeThread(req.params.id);
    io.emit('THREAD_COMPLETED', { thread_id: req.params.id });
    res.json(result);
  }

  function resyncThread(req, res) {
    try {
      const id = req.params.id;
      if (req.user && !enterpriseAccess.canAccessThread(req.user, id)) {
        return res.status(403).json({ error: 'Không có quyền truy cập hội thoại này.' });
      }
      const thread = db.prepare('SELECT id, account_id, history_completed FROM threads WHERE id = ?').get(id);
      if (!thread) return res.status(404).json({ error: 'Không tìm thấy hội thoại.' });

      db.prepare('UPDATE threads SET history_completed = 0 WHERE id = ?').run(id);
      InboxSyncScheduler.resetThreadHistoryCompleted(id, thread.account_id);
      io.emit('THREAD_HISTORY_RESET', { thread_id: String(id), account_id: thread.account_id });

      res.json({ success: true, id: String(id), history_completed: 0 });
    } catch (error) {
      res.status(500).json({ error: error.message || 'Không thể đặt lại trạng thái đồng bộ.' });
    }
  }

  function getRichMessageCapabilities(req, res) {
    try {
      if (!enterpriseAccess.canAccessThread(req.user, req.params.threadId)) return res.status(404).json({ error: 'Không tìm thấy hội thoại.' });
      res.json(RichMessageCapabilityService.getForThread(
        req.params.threadId,
        getRichMessageCapabilityOptions()
      ));
    } catch (error) {
      sendRichMessageError(res, error);
    }
  }

  function stageOutboundAttachment(req, res) {
    try {
      if (!enterpriseAccess.canAccessThread(req.user, req.params.threadId)) return res.status(404).json({ error: 'Không tìm thấy hội thoại.' });
      const operatorId = req.user.id;
      if (operatorId == null) {
        return res.status(401).json({ code: 'AUTH_REQUIRED', error: 'CRM chưa có operator hợp lệ.' });
      }
      const parsed = OutboundAttachmentService.parseMultipartBody(
        req.body,
        req.headers['content-type']
      );
      const attachment = OutboundAttachmentService.stageUpload({
        threadId: req.params.threadId,
        createdBy: operatorId,
        originalName: parsed.file.originalName,
        declaredMimeType: parsed.file.declaredMimeType,
        buffer: parsed.file.buffer
      }, {
        database: db,
        capabilityOptions: getRichMessageCapabilityOptions()
      });
      const access = createAttachmentContentToken(attachment.id);
      res.status(201).json({
        attachment: {
          ...attachment,
          preview_url: '/api/outbound-attachments/' + attachment.id +
            '/content?expires=' + access.expires + '&token=' + access.token
        }
      });
    } catch (error) {
      sendRichMessageError(res, error);
    }
  }

  function discardOutboundAttachment(req, res) {
    try {
      if (!enterpriseAccess.canAccessThread(req.user, req.params.threadId)) return res.status(404).json({ error: 'Không tìm thấy hội thoại.' });
      const operatorId = req.user.id;
      if (operatorId == null) {
        return res.status(401).json({ code: 'AUTH_REQUIRED', error: 'CRM chưa có operator hợp lệ.' });
      }
      const discarded = OutboundAttachmentService.discard(
        req.params.threadId,
        req.params.attachmentId,
        operatorId,
        { database: db }
      );
      if (discarded === false) {
        return res.status(409).json({
          code: 'ATTACHMENT_NOT_DISCARDABLE',
          error: 'File không thuộc hội thoại này hoặc không còn ở trạng thái chờ gửi.'
        });
      }
      res.status(204).end();
    } catch (error) {
      sendRichMessageError(res, error);
    }
  }

  function getCampaignAttachment(req, res) {
    try {
      const filename = path.basename(req.params.filename);
      const filePath = path.join(CAMPAIGN_ATTACHMENTS_DIR, filename);
      if (!filePath.startsWith(CAMPAIGN_ATTACHMENTS_DIR)) {
        return res.status(403).json({ error: 'Forbidden' });
      }
      res.set('Cache-Control', 'private, max-age=86400');
      res.sendFile(filePath);
    } catch (err) {
      res.status(404).json({ error: 'File không tồn tại' });
    }
  }

  function getOutboundAttachmentContent(req, res) {
    try {
      if (verifyAttachmentContentToken(
        req.params.attachmentId,
        req.query.expires,
        req.query.token
      ) === false) {
        const att = db.prepare('SELECT thread_id FROM outbound_attachments WHERE id = ?')
          .get(req.params.attachmentId);
        if (!req.user || !att || !enterpriseAccess.canAccessThread(req.user, att.thread_id)) {
          return res.status(403).json({
            code: 'ATTACHMENT_TOKEN_INVALID',
            error: 'Liên kết file không hợp lệ hoặc đã hết hạn.'
          });
        }
      }
      const attachment = OutboundAttachmentService.resolveContent(
        req.params.attachmentId,
        { database: db }
      );
      if (attachment == null) {
        return res.status(404).json({ code: 'ATTACHMENT_NOT_FOUND', error: 'Không tìm thấy file.' });
      }
      const disposition = (attachment.media_type === 'image' || attachment.media_type === 'video' || attachment.media_type === 'voice') ? 'inline' : 'attachment';
      res.set('Cache-Control', 'private, no-store');
      res.set('Content-Type', attachment.mime_type);
      res.set(
        'Content-Disposition',
        disposition + "; filename*=UTF-8''" + encodeURIComponent(attachment.safe_name)
      );
      res.sendFile(attachment.storage_path);
    } catch (error) {
      sendRichMessageError(res, error);
    }
  }

  function getThreadMembers(req, res) {
    if (!enterpriseAccess.canAccessThread(req.user, req.params.id)) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    const members = db.prepare('SELECT name, avatar_url FROM group_members WHERE thread_id = ? ORDER BY name COLLATE NOCASE').all(String(req.params.id));
    res.json({ success: true, members });
  }

  function syncThreadMembers(req, res) {
    if (!enterpriseAccess.canAccessThread(req.user, req.params.id)) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    const thread = db.prepare('SELECT account_id, thread_url FROM threads WHERE id = ?').get(String(req.params.id));
    if (!thread?.account_id) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    const extWs = extensionConnections.get(thread.account_id);
    if (!extWs || extWs.readyState !== WebSocket.OPEN) {
      return res.status(409).json({ error: 'Extension chưa kết nối cho tài khoản này' });
    }
    extWs.send(JSON.stringify({
      type: 'SYNC_GROUP_MEMBERS',
      data: { account_id: thread.account_id, thread_id: String(req.params.id), thread_url: String(thread.thread_url || '') }
    }));
    res.json({ ok: true });
  }

  function fetchProfileUrl(req, res) {
    const threadId = String(req.params.id || '');
    if (!threadId || !enterpriseAccess.canAccessThread(req.user, threadId)) {
      return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    }
    const thread = db.prepare(`
      SELECT t.id, t.account_id, t.external_thread_id, t.thread_url, t.contact_name, t.source_id,
             COALESCE(s.source_type, 'personal_messenger') AS source_type,
             s.external_id AS page_id
      FROM threads t
      LEFT JOIN inbox_sources s ON s.id = t.source_id
      WHERE t.id = ?
    `).get(threadId);
    if (!thread) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });

    const contact = db.prepare('SELECT profile_url FROM contacts WHERE thread_id = ?').get(threadId);
    const existingUrl = String(contact?.profile_url || '').trim();
    if (existingUrl) {
      return res.json({ success: true, profile_url: existingUrl, cached: true });
    }
    const extWs = extensionConnections.get(String(thread.account_id || ''));
    if (!extWs || extWs.readyState !== WebSocket.OPEN) {
      return res.status(409).json({
        error: 'Tài khoản chưa kết nối Chrome. Hãy mở Chrome cho tài khoản này rồi thử lại.'
      });
    }

    if (thread.source_type === 'page_messenger') {
      PageApiService.releasePageProfileScrape(threadId);
      const scrapePayload = PageApiService.beginPageProfileScrape(thread, db);
      if (!scrapePayload) {
        return res.status(400).json({
          error: 'Hội thoại Fanpage thiếu mã định danh để mở trên Business Suite.'
        });
      }
      extWs.send(JSON.stringify({
        type: 'REQUEST_PAGE_PROFILE_SCRAPE',
        data: { ...scrapePayload, account_id: String(thread.account_id) }
      }));
      return res.json({ success: true, pending: true, mode: 'page_messenger' });
    }

    extWs.send(JSON.stringify({
      type: 'REQUEST_PERSONAL_PROFILE_SCRAPE',
      data: {
        account_id: String(thread.account_id),
        thread_id: threadId,
        external_thread_id: String(thread.external_thread_id || threadId),
        thread_url: String(thread.thread_url || '')
      }
    }));
    return res.json({ success: true, pending: true, mode: 'personal_messenger' });
  }

  async function getThreadMessages(req, res) {
    const threadId = String(req.params.id || '');
    if (!enterpriseAccess.canAccessThread(req.user, threadId)) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    const threadMeta = db.prepare(`
      SELECT t.id, t.source_id, s.source_type
      FROM threads t
      LEFT JOIN inbox_sources s ON s.id = t.source_id
      WHERE t.id = ?
    `).get(threadId);
    const isPageThread = threadMeta?.source_type === 'page_messenger';

    if (isPageThread) {
      let msgs = db.prepare(`
        SELECT * FROM messages WHERE thread_id = ?
        ORDER BY COALESCE(sequence_order, id) ASC, id ASC
      `).all(threadId);
      if (msgs.length === 0) {
        await PageApiService.syncSinglePageThreadMessages(threadId, io, { limit: 50 }, db).catch(() => {});
        msgs = db.prepare(`
          SELECT * FROM messages WHERE thread_id = ?
          ORDER BY COALESCE(sequence_order, id) ASC, id ASC
        `).all(threadId);
      }
      const payload = prepareMessagesForClient(msgs);
      res.json(payload);
      setImmediate(() => {
        try { inboundMediaHydration.hydrateThread(threadId); } catch (_) {}
      });
      return;
    }

    try {
      OutboundDomCorrelationService.collapseStoredMediaCompanions(db, threadId);
      OutboundDomCorrelationService.collapseStoredTemporaryIdUpgrades(db, threadId);
    } catch (error) {
      console.warn('[MESSAGE_READ_REPAIR] Skipped unsafe legacy collapse:', error.message);
    }
    const failedRows = db.prepare(`
      SELECT id, thread_id, client_message_id, delivery_error FROM messages
      WHERE thread_id = ? AND is_outgoing = 1 AND delivery_status = 'failed'
    `).all(threadId);
    for (const failedRow of failedRows) {
      io.emit('MESSAGE_SEND_FAILED', {
        thread_id: failedRow.thread_id,
        client_message_id: failedRow.client_message_id,
        success: false,
        status: 'failed',
        error: failedRow.delivery_error || 'Tin nhắn không gửi được.'
      });
    }
    deleteOutboundMessageRows({ threadId, failedOnly: true });

    cleanupStalePendingOutbound(threadId);
    const hasUnsequencedRows = db.prepare(
      'SELECT 1 FROM messages WHERE thread_id = ? AND sequence_order IS NULL LIMIT 1'
    ).get(threadId);
    if (hasUnsequencedRows) {
      ConversationRepository.normalizeMessageSequence(threadId, db);
    }

    const msgs = db.prepare(`
      SELECT * FROM messages WHERE thread_id=?
      ORDER BY COALESCE(sequence_order, id) ASC, id ASC
    `).all(threadId);
    ConversationRepository.repairLatePersonalMessages(threadId, msgs, db);
    res.json(prepareMessagesForClient(msgs));
    setImmediate(() => {
      try { inboundMediaHydration.hydrateThread(threadId); } catch (_) {}
      try {
        if (InboxSyncScheduler && thread) {
          if (!createThreadsController._openSyncCooldown) createThreadsController._openSyncCooldown = new Map();
          const lastAutoSync = createThreadsController._openSyncCooldown.get(threadId) || 0;
          if (Date.now() - lastAutoSync >= 180000) {
            createThreadsController._openSyncCooldown.set(threadId, Date.now());
            InboxSyncScheduler.enqueueThreadSync({
              account_id: thread.account_id,
              thread_id: threadId,
              external_thread_id: thread.external_thread_id || threadId,
              thread_url: thread.thread_url || null,
              contact_name: thread.contact_name || null,
              reason: 'open_thread_refresh',
              priority: 'normal',
              sync_mode: 'incremental',
              allow_navigation: true
            });
          }
        }
      } catch (_) {}
    });
  }

  function getThreadMessageTimestamps(req, res) {
    if (!enterpriseAccess.canAccessThread(req.user, req.params.id)) return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
    res.json(ConversationRepository.getMessageTimestamps(req.params.id));
  }

  async function refreshMessageMedia(req, res) {
    const threadId = String(req.params.id || '');
    const messageId = Number(req.params.messageId);
    if (!enterpriseAccess.canAccessThread(req.user, threadId)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy hội thoại' });
    }
    if (!Number.isFinite(messageId) || messageId <= 0) {
      return res.status(400).json({ success: false, error: 'Mã tin nhắn không hợp lệ' });
    }
    try {
      const result = await inboundMediaHydration.refreshSingleMessage(threadId, messageId);
      if (!result?.success) {
        return res.status(200).json({
          success: false,
          code: result?.code || 'REFRESH_FAILED',
          error: result?.error || 'Không thể tải lại ảnh từ Facebook.',
        });
      }
      const prepared = prepareMessagesForClient([result.message])[0] || result.message;
      return res.json({ success: true, message: prepared });
    } catch (error) {
      return res.status(500).json({
        success: false,
        code: 'INTERNAL_ERROR',
        error: error?.message || 'Lỗi máy chủ khi tải lại ảnh.',
      });
    }
  }

  return {
    getWaitingCount,
    listThreads,
    setReminder,
    completeReminder,
    cancelReminder,
    archiveThread,
    restoreThread,
    setThreadUnread,
    markThreadSeen,
    pinThread,
    assignThread,
    completeThread,
    resyncThread,
    getRichMessageCapabilities,
    stageOutboundAttachment,
    discardOutboundAttachment,
    getCampaignAttachment,
    getOutboundAttachmentContent,
    getThreadMembers,
    syncThreadMembers,
    fetchProfileUrl,
    getThreadMessages,
    getThreadMessageTimestamps,
    refreshMessageMedia,
  };
}

module.exports = { createThreadsController };
