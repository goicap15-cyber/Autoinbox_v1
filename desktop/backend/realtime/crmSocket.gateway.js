const WebSocket = require('ws');
const { appendComposerDebugLog } = require('../runtime/runtimeContext');

// ────────────────────────────────────────────────
// Socket.io: Nhân viên gửi tin nhắn → AI auto-pause 30 phút
// ────────────────────────────────────────────────
function registerCrmSocketGateway(ctx) {
  const {
    db,
    io,
    enterpriseAccess,
    aiMediator,
    callEventDeduplicator,
    pageApiService,
    ConversationRepository,
    HistorySyncRetryPolicy,
    InboxSyncScheduler,
    InitialMessageSweepService,
    RichMessageService,
    state,
    accountProfileHelpers,
    messageDeliveryHelpers,
  } = ctx;

  const {
    extensionConnections,
    backgroundAfterConnectRequests,
    bulkHistoryJobs,
    historyBackfillJobs,
    messageRequestActionOwners,
  } = state;

  const { dispatchPageSidebarSync } = accountProfileHelpers;
  const {
    getRichMessageCapabilityOptions,
    withAttachmentAccessUrl,
    sendViaExtension,
    sendPageThreadViaGraph,
    sendPageThreadViaGraphAttachment,
  } = messageDeliveryHelpers;

  let startupUiAutoSyncTriggered = false;

  io.on('connection', (socket) => {
    try {
      const AccountService = ctx.AccountService || require('../services/AccountService');
      const userAccounts = enterpriseAccess.listAccounts(socket.user) || [];
      let maxExpiresAt = 0;
      if (!startupUiAutoSyncTriggered) {
        const connectedAccs = userAccounts
          .map((a) => String(a?.id || ''))
          .filter((accId) => accId && extensionConnections.get(accId)?.readyState === WebSocket.OPEN);
        if (connectedAccs.length > 0) {
          startupUiAutoSyncTriggered = true;
          const unsyncedAccs = connectedAccs.filter((accId) => !AccountService.hasCompletedInitialPersonalSync(accId, db));
          for (const accId of unsyncedAccs) {
            const st = InboxSyncScheduler.accounts.get(accId);
            if (!st || st.windowSource !== 'operator' || Number(st.syncEnabledUntil || 0) <= Date.now()) {
              const syncState = InboxSyncScheduler.startSyncWindow(accId, 120000);
              maxExpiresAt = Math.max(maxExpiresAt, Number(syncState?.expires_at || 0));
            } else {
              maxExpiresAt = Math.max(maxExpiresAt, Number(st.syncEnabledUntil || 0));
            }
            dispatchPageSidebarSync(accId, 'startup_auto_sync');
            socket.emit('FACEBOOK_SYNC_STATUS', { account_id: accId, status: 'running', count: 0 });
          }
        }
      }
      for (const acc of userAccounts) {
        const accId = String(acc?.id || '');
        const st = accId ? InboxSyncScheduler.accounts.get(accId) : null;
        if (st && !st.autoRealtimeOnly && Number(st.syncEnabledUntil || 0) > Date.now()) {
          maxExpiresAt = Math.max(maxExpiresAt, Number(st.syncEnabledUntil || 0));
        }
      }
      if (maxExpiresAt > Date.now()) {
        socket.emit('SIDEBAR_SYNC_WINDOW_STATE', { enabled: true, expires_at: maxExpiresAt });
      }
    } catch (_) {}

    socket.on('REQUEST_BULK_HISTORY_SYNC', ({ job_id, threads = [] } = {}) => {
      const requested = Array.isArray(threads) ? threads : [];
      const allowed = requested.filter((thread) =>
        thread?.thread_id && enterpriseAccess.canAccessThread(socket.user, thread.thread_id)
      );
      const groups = new Map();
      for (const thread of allowed) {
        const row = db.prepare('SELECT id, account_id, thread_url, contact_name, source_id FROM threads WHERE id = ?').get(thread.thread_id);
        if (!row?.account_id) continue;
        const source = ConversationRepository.getThreadSource(row.id);
        if (source?.sourceType === 'page_messenger') continue;
        const key = String(row.account_id);
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push({
          thread_id: String(row.id),
          thread_url: row.thread_url || thread.thread_url || null,
          contact_name: row.contact_name || thread.contact_name || null
        });
      }

      const id = String(job_id || require('crypto').randomUUID());
      const connectedGroups = [...groups.entries()].filter(([accountId]) => {
        const extWs = extensionConnections.get(accountId);
        return extWs && extWs.readyState === WebSocket.OPEN;
      });
      if (connectedGroups.length === 0) {
        socket.emit('BULK_HISTORY_SYNC_PROGRESS', { job_id: id, status: 'completed', total: 0, completed: 0, failed: allowed.length, error: 'EXTENSION_NOT_CONNECTED' });
        return;
      }

      bulkHistoryJobs.set(id, { id, expectedAccounts: connectedGroups.length, accounts: new Map() });
      socket.emit('BULK_HISTORY_SYNC_PROGRESS', { job_id: id, status: 'running', total: allowed.length, completed: 0, failed: 0 });
      for (const [accountId, accountThreads] of connectedGroups) {
        extensionConnections.get(accountId).send(JSON.stringify({
          type: 'BULK_HISTORY_SYNC',
          data: { job_id: id, account_id: accountId, threads: accountThreads }
        }));
      }
    });

    socket.on('SET_SIDEBAR_SYNC_WINDOW', ({ enabled, duration_ms = 60000, account_ids = [] } = {}) => {
      const requestedIds = Array.isArray(account_ids) && account_ids.length
        ? account_ids.map((id) => String(id || '')).filter(Boolean)
        : enterpriseAccess.listAccounts(socket.user).map((account) => String(account.id));
      const allowedIds = [...new Set(requestedIds)].filter((accountId) => enterpriseAccess.canAccessAccount(socket.user, accountId));
      const states = allowedIds.map((accountId) => {
        const syncState = enabled === true
          ? { account_id: accountId, ...InboxSyncScheduler.startSyncWindow(accountId, duration_ms) }
          : { account_id: accountId, ...InboxSyncScheduler.stopSyncWindow(accountId, 'operator_toggle') };
        if (enabled === true) dispatchPageSidebarSync(accountId, 'manual_sync_window');
        return syncState;
      });
      const expiresAt = states.reduce((latest, syncState) => Math.max(latest, Number(syncState.expires_at || 0)), 0);
      socket.emit('SIDEBAR_SYNC_WINDOW_STATE', {
        enabled: enabled === true && states.length > 0,
        expires_at: expiresAt,
        accounts: states
      });
    });

    socket.on('REQUEST_SYNC_THREADS', ({ account_id }) => {
      if (!account_id) return;
      dispatchPageSidebarSync(account_id, 'manual_crm_request');
      if (!InboxSyncScheduler.requestSidebarSync(account_id, 'crm_manual', { force: true })) {
        console.warn(`[Socket.io] Extension cho account ${account_id} chưa sẵn sàng WebSocket.`);
      }
    });

    socket.on('REQUEST_SYNC_MESSAGE_REQUESTS', ({ account_id } = {}) => {
      const accountId = String(account_id || '');
      if (!accountId || !enterpriseAccess.canAccessAccount(socket.user, accountId)) return;
      InboxSyncScheduler.requestMessageRequestsSync(accountId, 'crm_waiting_tab');
    });

    socket.on('MESSAGE_REQUEST_ACTION', ({ request_id, thread_id, action } = {}) => {
      const requestId = String(request_id || '');
      const threadId = String(thread_id || '');
      const requestedAction = String(action || 'query');
      if (!requestId || !threadId || !['query', 'accept', 'continue', 'delete', 'block'].includes(requestedAction)) {
        socket.emit('MESSAGE_REQUEST_ACTION_RESULT', { request_id: requestId, thread_id: threadId, action: requestedAction, success: false, error: 'Yêu cầu không hợp lệ.' });
        return;
      }
      if (!enterpriseAccess.canAccessThread(socket.user, threadId)) {
        socket.emit('MESSAGE_REQUEST_ACTION_RESULT', { request_id: requestId, thread_id: threadId, action: requestedAction, success: false, error: 'Không có quyền truy cập hội thoại.' });
        return;
      }
      const thread = db.prepare('SELECT id, external_thread_id, account_id, thread_url, contact_name, inbox_folder FROM threads WHERE id = ?').get(threadId);
      if (!thread?.account_id || !['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(thread.inbox_folder)) {
        socket.emit('MESSAGE_REQUEST_ACTION_RESULT', { request_id: requestId, thread_id: threadId, action: requestedAction, success: false, error: 'Hội thoại không còn ở Tin nhắn chờ.' });
        return;
      }
      const extension = extensionConnections.get(String(thread.account_id));
      if (!extension || extension.readyState !== WebSocket.OPEN) {
        socket.emit('MESSAGE_REQUEST_ACTION_RESULT', { request_id: requestId, thread_id: threadId, action: requestedAction, success: false, error: 'Extension Facebook chưa kết nối.' });
        return;
      }
      messageRequestActionOwners.set(requestId, { socket, threadId, createdAt: Date.now() });
      setTimeout(() => {
        const pending = messageRequestActionOwners.get(requestId);
        if (!pending) return;
        messageRequestActionOwners.delete(requestId);
        pending.socket.emit('MESSAGE_REQUEST_ACTION_RESULT', { request_id: requestId, thread_id: threadId, action: requestedAction, success: false, error: 'Messenger phản hồi quá thời gian.' });
      }, 15000).unref?.();
      extension.send(JSON.stringify({
        type: 'MESSAGE_REQUEST_ACTION',
        data: {
          request_id: requestId,
          thread_id: thread.id,
          external_thread_id: thread.external_thread_id || thread.id,
          account_id: thread.account_id,
          thread_url: thread.thread_url,
          contact_name: thread.contact_name,
          action: requestedAction
        }
      }));
    });

    socket.on('CONTINUE_FACEBOOK_SYNC', ({ account_id, account_ids = [] } = {}) => {
      const requestedIds = Array.isArray(account_ids) && account_ids.length
        ? account_ids.map((id) => String(id || '')).filter(Boolean)
        : (account_id ? [String(account_id)] : enterpriseAccess.listAccounts(socket.user).map((account) => String(account.id)));
      const allowedIds = [...new Set(requestedIds)].filter((accId) => enterpriseAccess.canAccessAccount(socket.user, accId));
      let expiresAt = 0;
      for (const accId of allowedIds) {
        backgroundAfterConnectRequests.set(accId, Date.now());
        if (!InboxSyncScheduler.accounts.has(accId)) InboxSyncScheduler.registerAccount(accId);
        const st = InboxSyncScheduler.accounts.get(accId);
        if (st) {
          st.operatorDisabled = false;
          st.windowSource = 'operator';
          st.autoRealtimeOnly = false;
          st.syncEnabledUntil = Date.now() + 120000;
          expiresAt = Math.max(expiresAt, st.syncEnabledUntil);
        }
        InboxSyncScheduler.requestSidebarSync(accId, 'crm_continue', { force: true, scanMode: 'full' });
      }
      if (expiresAt > 0) {
        socket.emit('SIDEBAR_SYNC_WINDOW_STATE', { enabled: true, expires_at: expiresAt });
      }
    });

    socket.on('CANCEL_FACEBOOK_SYNC', ({ account_id, account_ids = [] } = {}) => {
      const requestedIds = Array.isArray(account_ids) && account_ids.length
        ? account_ids.map((id) => String(id || '')).filter(Boolean)
        : (account_id ? [String(account_id)] : enterpriseAccess.listAccounts(socket.user).map((account) => String(account.id)));
      const allowedIds = [...new Set(requestedIds)].filter((accId) => enterpriseAccess.canAccessAccount(socket.user, accId));
      for (const accId of allowedIds) {
        InboxSyncScheduler.stopSyncWindow(accId, 'operator_toggle');
        const extension = extensionConnections.get(accId);
        if (extension?.readyState === WebSocket.OPEN) {
          extension.send(JSON.stringify({ type: 'CANCEL_THREADS_SYNC', data: { account_id: accId } }));
        }
      }
      socket.emit('SIDEBAR_SYNC_WINDOW_STATE', { enabled: false, expires_at: 0 });
    });

    socket.on('REQUEST_SYNC_THREAD_MESSAGES', async ({ thread_id, direction = 'initial', scroll_delta = 0 } = {}) => {
      const threadId = String(thread_id || '');
      if (!threadId || !enterpriseAccess.canAccessThread(socket.user, threadId)) return;
      const thread = db.prepare(`
        SELECT t.id, t.external_thread_id, t.account_id, t.thread_url, t.contact_name,
               t.sync_status, t.sync_cursor, t.history_completed, t.source_id,
               s.source_type, s.external_id AS page_id
        FROM threads t LEFT JOIN inbox_sources s ON s.id = t.source_id
        WHERE t.id = ?
      `).get(threadId);
      if (!thread?.account_id) return;

      if (thread.source_type === 'page_messenger') {
        if (thread.source_id && thread.external_thread_id) {
          pageApiService.enrichPageContactProfile(thread.id, thread.source_id, thread.external_thread_id, io).catch(() => {});
        }
        const wantsOlder = direction === 'older' || (direction === 'viewport' && Number(scroll_delta) < 0);
        if (wantsOlder && Number(thread.history_completed) === 1) {
          socket.emit('THREAD_HISTORY_COMPLETED', { thread_id: thread.id, account_id: thread.account_id });
          return;
        }
        if (thread.source_id) {
          const syncRes = await pageApiService.syncSinglePageThreadMessages(thread.id, io, { older: wantsOlder, limit: 50 }, db);
          if (!syncRes?.ok || (wantsOlder && Number(syncRes?.inserted || 0) === 0)) {
            const currentRows = db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sequence_order, id) ASC, id ASC').all(thread.id);
            socket.emit('THREAD_MESSAGES_UPDATED', {
              thread_id: thread.id,
              account_id: thread.account_id,
              messages: currentRows,
              authoritative: true,
              history_completed: syncRes?.history_completed ?? Number(thread.history_completed || 0),
            });
          }
        }
        return;
      }

      if ((direction === 'older' || (direction === 'viewport' && Number(scroll_delta) < 0)) && Number(thread.history_completed) === 1) {
        console.log(`[REQUEST_SYNC_THREAD_MESSAGES] thread=${threadId} skip=history_completed`);
        return;
      }

      const interactionExtension = extensionConnections.get(String(thread.account_id));
      if (interactionExtension?.readyState === WebSocket.OPEN && thread.source_type !== 'page_messenger') {
        interactionExtension.send(JSON.stringify({
          type: 'PREPARE_CHAT_THREAD',
          data: {
            account_id: thread.account_id,
            thread_id: thread.id,
            external_thread_id: thread.external_thread_id || thread.id,
            thread_url: thread.thread_url,
            contact_name: thread.contact_name
          }
        }));
      }
      HistorySyncRetryPolicy.noteManualRequest(thread.account_id, threadId);
      const laneKey = (thread.source_type === 'page_messenger' && thread.page_id)
        ? ('page:' + thread.page_id)
        : ('personal:' + thread.account_id);
      InitialMessageSweepService.noteUserActivity(thread.account_id, laneKey);
      InboxSyncScheduler.clearQueuedThreadSyncs(thread.account_id, (job) => (
        ['crm_navigation', 'crm_scroll_older', 'crm_scroll_viewport'].some((prefix) => String(job.reason || '').startsWith(prefix))
        && String(job.thread_id) !== threadId
      ));
      InboxSyncScheduler.clearPendingThreadSyncs(thread.account_id, (job) => (
        ['crm_navigation', 'crm_scroll_older', 'crm_scroll_viewport'].some((prefix) => String(job.reason || '').startsWith(prefix))
        && String(job.thread_id) !== threadId
      ));
      InboxSyncScheduler.preemptActiveThreadSync(thread.account_id, (job) => String(job.thread_id) !== threadId);
      const historyJobKey = String(thread.account_id);
      historyBackfillJobs.delete(historyJobKey);
      InboxSyncScheduler.enqueueThreadSync({
        account_id: thread.account_id,
        thread_id: thread.id,
        external_thread_id: thread.external_thread_id || thread.id,
        thread_url: thread.thread_url,
        page_id: ConversationRepository.getThreadSource(thread.id).pageId,
        contact_name: thread.contact_name,
        reason: (direction === 'older' || (direction === 'viewport' && Number(scroll_delta) < 0)) ? 'crm_scroll_older' : (direction === 'viewport' ? 'crm_scroll_viewport' : 'crm_navigation'),
        allow_navigation: true,
        priority: 'high',
        sync_mode: (direction === 'older' || (direction === 'viewport' && Number(scroll_delta) < 0)) ? 'ondemand_older' : (direction === 'viewport' ? 'ondemand_viewport' : 'ondemand_initial'),
        scroll_delta: ['viewport', 'older'].includes(direction) ? Number(scroll_delta) || 0 : 0
      });
    });

    socket.on('TRIGGER_CALL', ({ thread_id, call_type = 'audio', account_id, call_request_id }) => {
      if (!enterpriseAccess.canAccessThread(socket.user, thread_id)) return socket.emit('CALL_ERROR', { error: 'Không có quyền sử dụng hội thoại này.' });
      let targetAccId = account_id;
      if (!targetAccId && thread_id) {
        const thread = db.prepare('SELECT account_id FROM threads WHERE id = ?').get(thread_id);
        if (thread?.account_id) targetAccId = thread.account_id;
      }
      if (!targetAccId && extensionConnections.size > 0) {
        targetAccId = extensionConnections.keys().next().value;
      }
      if (!targetAccId || !thread_id) {
        socket.emit('CALL_TRIGGER_RESPONSE', { success: false, error: 'Thiếu thông tin tài khoản hoặc hội thoại' });
        return;
      }

      if (!callEventDeduplicator.claimOutgoing({
        accountId: targetAccId,
        threadId: thread_id,
        callType: call_type
      })) {
        socket.emit('CALL_TRIGGER_RESPONSE', {
          success: false,
          error: 'Cuộc gọi này vừa được kích hoạt. Vui lòng chờ trong giây lát.'
        });
        return;
      }

      const requestId = String(call_request_id || require('crypto').randomUUID());
      const extWs = extensionConnections.get(targetAccId);
      if (extWs && extWs.readyState === WebSocket.OPEN) {
        console.log(`[Socket.io] 📞 Yêu cầu kích hoạt cuộc gọi Messenger ${call_type} cho thread ${thread_id} (account ${targetAccId})`);
        extWs.send(JSON.stringify({
          type: 'TRIGGER_MESSENGER_CALL',
          data: { account_id: targetAccId, thread_id, call_type, call_request_id: requestId }
        }));
        socket.emit('CALL_TRIGGER_RESPONSE', { success: true, message: 'Đã gửi lệnh kích hoạt cuộc gọi tới Extension' });
      } else {
        console.warn(`[Socket.io] Extension cho account ${targetAccId} chưa sẵn sàng WebSocket.`);
        socket.emit('CALL_TRIGGER_RESPONSE', { success: false, error: 'Extension Facebook chưa được kết nối' });
      }
    });

    socket.on('ANSWER_INCOMING_CALL', ({ action, thread_id, account_id, source_tab_id, source_frame_id, call_id } = {}) => {
      if (action !== 'accept' && action !== 'decline') {
        socket.emit('ANSWER_INCOMING_CALL_RESPONSE', { success: false, action, thread_id, error: 'Invalid call action' });
        return;
      }
      const targetAccount = account_id || extensionConnections.keys().next().value;
      const extension = targetAccount ? extensionConnections.get(targetAccount) : null;
      if (extension?.readyState === WebSocket.OPEN) {
        extension.send(JSON.stringify({ type: 'ANSWER_INCOMING_CALL', data: { action, thread_id, account_id: targetAccount, source_tab_id, source_frame_id, call_id } }));
        socket.emit('ANSWER_INCOMING_CALL_RESPONSE', { success: true, action, thread_id });
      } else {
        socket.emit('ANSWER_INCOMING_CALL_RESPONSE', { success: false, action, thread_id, error: 'Facebook extension is not connected' });
      }
    });

    socket.on('SEND_MESSAGE', async (payload = {}) => {
      const { thread_id, content, client_message_id, attachment_id, contract_version, mentions } = payload;
      const isRichMessage = Number(contract_version) === 2 || Boolean(attachment_id);
      if (!enterpriseAccess.canAccessThread(socket.user, thread_id)) {
        return socket.emit('SEND_ERROR', { client_message_id, code: 'ACCOUNT_NOT_ASSIGNED', error: 'Tài khoản Facebook chưa được Admin cấp cho bạn.' });
      }

      const pauseResult = aiMediator.pauseForThread(thread_id);
      io.emit('AI_PAUSED', { thread_id, until: pauseResult.until });

      const threadRow = db.prepare(`
        SELECT t.id, t.account_id, s.source_type, s.external_id AS page_id
        FROM threads t LEFT JOIN inbox_sources s ON s.id = t.source_id
        WHERE t.id = ?
      `).get(thread_id);
      if (threadRow?.account_id) {
        const laneKey = (threadRow.source_type === 'page_messenger' && threadRow.page_id)
          ? ('page:' + threadRow.page_id)
          : ('personal:' + threadRow.account_id);
        InitialMessageSweepService.noteUserActivity(threadRow.account_id, laneKey);
        InboxSyncScheduler.preemptActiveThreadSync(threadRow.account_id, (job) => String(job.thread_id) !== String(thread_id));
      }

      try {
        const pageThreadRow = db.prepare(`
          SELECT s.source_type FROM threads t LEFT JOIN inbox_sources s ON s.id = t.source_id WHERE t.id = ?
        `).get(thread_id);
        if (pageThreadRow?.source_type === 'page_messenger') {
          if (isRichMessage && attachment_id) {
            await sendPageThreadViaGraphAttachment(thread_id, content, client_message_id, attachment_id, socket);
            return;
          }
          if (isRichMessage) {
            throw new RichMessageService.Error('PAGE_ATTACHMENT_NOT_SUPPORTED', 'Tin nhắn Page kèm file chưa hỗ trợ trên đường API mới.', 400);
          }
          await sendPageThreadViaGraph(thread_id, content, client_message_id, socket);
          return;
        }
        if (isRichMessage) {
          const forbiddenRoutingFields = ['account_id', 'source_id', 'source_type', 'page_id'];
          if (forbiddenRoutingFields.some((field) => Object.prototype.hasOwnProperty.call(payload, field))) {
            throw new RichMessageService.Error(
              'ROUTING_FIELDS_FORBIDDEN',
              'CRM không được tự chỉ định tài khoản hoặc nguồn gửi.',
              400
            );
          }
          const richThread = db.prepare('SELECT account_id FROM threads WHERE id = ?').get(thread_id);
          if (!richThread?.account_id) {
            throw new RichMessageService.Error('THREAD_NOT_FOUND', 'Conversation was not found.', 404);
          }
          const accepted = RichMessageService.submit({
            threadId: thread_id,
            clientMessageId: client_message_id,
            content: content || '',
            attachmentId: attachment_id || null
          }, {
            database: db,
            capabilityOptions: getRichMessageCapabilityOptions()
          });
          const message = db.prepare('SELECT * FROM messages WHERE id = ?').get(accepted.message_id);
          socket.emit('MESSAGE_SEND_ACCEPTED', accepted);
          io.emit('NEW_MESSAGE', withAttachmentAccessUrl({
            ...message,
            status: accepted.status,
            attempt_id: accepted.attempt_id,
            queue_id: accepted.queue_id,
            attachment: accepted.attachment
          }));
          return;
        }

        await sendViaExtension(thread_id, content, client_message_id, mentions);
      } catch (err) {
        console.error('[Socket] Lỗi gửi tin nhắn:', err.message);
        try {
          appendComposerDebugLog({
            at: new Date().toISOString(),
            stage: 'socket_send_error',
            thread_id: String(thread_id || ''),
            client_message_id: client_message_id || null,
            attachment_id: attachment_id || null,
            error_code: err.code || 'SEND_FAILED',
            error: err.message || String(err)
          });
        } catch (_) { }
        socket.emit('SEND_ERROR', {
          error: err.message,
          code: err.code || 'SEND_FAILED',
          client_message_id
        });
        io.emit('MESSAGE_SEND_FAILED', {
          thread_id,
          client_message_id,
          success: false,
          error: err.message,
          error_code: err.code || 'SEND_FAILED'
        });
      }
    });

    socket.on('RETRY_MESSAGE', (payload = {}) => {
      try {
        if (!enterpriseAccess.canAccessThread(socket.user, payload.thread_id)) throw Object.assign(new Error('Tài khoản Facebook chưa được Admin cấp cho bạn.'), { code: 'ACCOUNT_NOT_ASSIGNED' });
        const accepted = RichMessageService.retry({
          threadId: payload.thread_id,
          messageId: payload.message_id,
          expectedLatestAttemptId: payload.expected_latest_attempt_id
        }, {
          database: db,
          capabilityOptions: getRichMessageCapabilityOptions()
        });
        socket.emit('MESSAGE_SEND_ACCEPTED', accepted);
        io.emit('MESSAGE_SEND_STATUS', {
          thread_id: accepted.thread_id,
          client_message_id: accepted.client_message_id,
          message_id: accepted.message_id,
          attempt_id: accepted.attempt_id,
          status: accepted.status,
          fb_message_id: null,
          confirmation_source: null,
          error: null,
          updated_at: new Date().toISOString()
        });
      } catch (error) {
        socket.emit('SEND_ERROR', {
          error: error.message,
          code: error.code || 'RETRY_FAILED',
          message_id: payload.message_id
        });
      }
    });
  });
}

module.exports = { registerCrmSocketGateway };
