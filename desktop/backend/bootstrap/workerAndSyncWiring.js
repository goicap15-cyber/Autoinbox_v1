const WebSocket = require('ws');
const HistorySyncManager = require('../services/HistorySyncManager');
const { syncDebug } = require('../runtime/runtimeContext');
const {
  resolveStartupChromeConcurrency,
  scheduleBackgroundHideAfterConnect,
  launchAccountsWithBoundedConcurrency,
} = require('../runtime/startupChromePool');

function extractUid(url) {
  if (!url) return null;
  const m1 = String(url).match(/[?&]id=(\d+)/);
  if (m1) return m1[1];
  const m2 = String(url).match(/facebook\.com\/(?:profile\.php\?id=)?(\d+)/);
  if (m2 && !['1000', 'pages'].includes(m2[1])) return m2[1];
  return null;
}

function startBackgroundWorkers(ctx) {
  const {
    db,
    io,
    KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE,
    processManager,
    pageApiService,
    queueWorker,
    campaignRunner,
    CampaignService,
    CampaignEventService,
    CampaignRecoveryService,
    CommentLeadsService,
    OutboundAttemptRepository,
    state,
    messageDeliveryHelpers,
  } = ctx;

  const {
    extensionConnections,
    backgroundAfterConnectRequests,
  } = state;
  const { enqueueCampaignMessage } = messageDeliveryHelpers;

  // Bật poller đọc sự kiện webhook từ cầu nối hosting (webhook.php) cho Page API
  pageApiService.startBridgePolling(io, db, 2000);
  // Tự động đồng bộ hội thoại page dự phòng mỗi 5s/lần (giảm tải CPU & mạng nhưng vẫn bắt tức thì qua webhook + watcher)
  pageApiService.startPageConversationWatcher(io, db, 5000);
  // Re-subscribe webhook fields mọi page có token
  pageApiService.resubscribeAllPages(db).catch(() => {});

  // Theo dõi % CPU + RAM trống + số Chrome thực tế mỗi 10s để tự hạ/nâng tải trong chế độ Tự động
  try {
    const systemLoadMonitor = require('../runtime/systemLoadMonitor');
    systemLoadMonitor.start({
      db,
      processManager,
      InboxSyncScheduler: require('../services/InboxSyncScheduler'),
      io,
    });
  } catch (_) {}

  const { reloginInFlight } = require('../runtime/accountAutoRelogin');
  const chromeMemoryRelief = require('../runtime/chromeMemoryRelief');
  const inboxSyncScheduler = require('../services/InboxSyncScheduler');

  // Tự xả RAM nhẹ luân phiên từng tab Chrome đang rảnh để chống phình DOM/GPU sau 10-30 phút
  try {
    chromeMemoryRelief.start({
      db,
      processManager,
      extensionConnections,
      autoReloginInFlight: reloginInFlight,
    });
  } catch (_) {}

  // Vòng xoay tài khoản Chrome thông minh (tự bật khi máy <=16GB cầm >=8 acc chưa cấu hình tay)
  const accountRotationPool = require('../runtime/accountRotationPool');
  try {
    accountRotationPool.start({
      db,
      processManager,
      extensionConnections,
      backgroundAfterConnectRequests,
      KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE,
      io,
      autoReloginInFlight: reloginInFlight,
      InboxSyncScheduler: inboxSyncScheduler,
      chromeMemoryRelief,
    });
  } catch (_) {}

  // Gom định kỳ SQLite WAL mỗi 5 phút (PASSIVE, không khóa đọc/ghi) để DB luôn nhẹ khi chạy 50+ Page cả ngày
  const walCheckpointTimer = setInterval(() => {
    try {
      db.pragma('wal_checkpoint(PASSIVE)');
    } catch (_) {}
  }, 5 * 60 * 1000);
  if (typeof walCheckpointTimer.unref === 'function') walCheckpointTimer.unref();
  // Kiểm tra sức khỏe Token Fanpage thực tế (tự hồi phục trang còn sống & bắn cảnh báo trang hết hạn thật)
  setTimeout(() => {
    pageApiService.verifyAllPageTokensHealth(io, db).catch((err) => {
      console.warn('[PageApi] Kiểm tra token khởi động lỗi:', err?.message || err);
    });
  }, 2200);
  const tokenHealthTimer = setInterval(() => {
    pageApiService.verifyAllPageTokensHealth(io, db).catch(() => {});
  }, 15 * 60 * 1000);
  if (typeof tokenHealthTimer.unref === 'function') tokenHealthTimer.unref();

  // Quét bù SĐT/email cho dữ liệu hiện có trong DB và ưu tiên SĐT mới nhất lên đầu
  setTimeout(() => {
    try {
      const PhoneCaptureService = require('../services/PhoneCaptureService');
      const promoted = PhoneCaptureService.reconcileNewestSelectedPhones(db);
      if (promoted > 0 && io) {
        io.emit('THREAD_LIST_UPDATED', { reason: 'phone_priority_reconciled' });
      }
    } catch (_) {}
    pageApiService.backfillHistoricalContactLeads(io, db).catch((err) => {
      console.error('[PageLeads] Quét bù lịch sử lỗi:', err.message);
    });
  }, 5000);

  // Kéo sâu lịch sử nền êm ái (1 Page mỗi 1.5s, không bắn bão socket giữa chừng) cho các Page mới chưa quét sâu
  setTimeout(() => {
    (async () => {
      let anySynced = false;
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
        const activePages = db.prepare(`
          SELECT id, external_id FROM inbox_sources
          WHERE source_type = 'page_messenger'
            AND status = 'ACTIVE'
            AND access_token_encrypted IS NOT NULL
            AND owner_account_id IN (SELECT id FROM accounts)
        `).all();
        const os = require('os');
        const perPageDelayMs = activePages.length > 20 ? 3000 : 1500;
        let lowRamSkips = 0;
        for (const p of activePages) {
          const doneKey = `deep_page_lead_backfill_v1:${p.id}`;
          const alreadyDone = db.prepare('SELECT value FROM system_settings WHERE key = ?').get(doneKey);
          if (alreadyDone?.value === '1') continue;
          // Bảo vệ RAM cho máy cầm 50+ Page: nếu RAM trống < 1.2 GB thì tạm hoãn kéo sâu
          if (os.freemem() < 1.2 * 1024 * 1024 * 1024) {
            lowRamSkips++;
            if (lowRamSkips >= 3) {
              console.warn('[PageLeads] Tạm hoãn deep page backfill do RAM trống thấp (< 1.2 GB).');
              break;
            }
            await new Promise((r) => setTimeout(r, 8000));
            continue;
          }
          const res = await pageApiService.backfillConversations(p.id, null, { convLimit: 120, deepHistory: true }, db);
          if (res?.ok) {
            anySynced = true;
            db.prepare(`
              INSERT INTO system_settings (key, value, updated_at) VALUES (?, '1', CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = CURRENT_TIMESTAMP
            `).run(doneKey);
          }
          await new Promise((r) => setTimeout(r, perPageDelayMs));
        }
      } catch (deepErr) {
        console.warn('[PageLeads] Deep page backfill lỗi:', deepErr?.message || deepErr);
      }
      if (anySynced) {
        try {
          await pageApiService.backfillHistoricalContactLeads(io, db);
          if (io) io.emit('THREAD_LIST_UPDATED', { reason: 'deep_page_lead_backfill_done' });
        } catch (_) {}
      }
    })();
  }, 25000);

  queueWorker.configure({
    database: db,
    getConnection: (accountId) => {
      const conn = extensionConnections.get(accountId);
      if (!conn && accountId && accountRotationPool.isEnabled(db)) {
        accountRotationPool.pinTemporarily(accountId);
      }
      return conn;
    },
    campaignEnabled: () => CampaignService.getConfig().enabled,
    pageGraphSend: async (message, { attachment = null, attachmentManifest = null, isRich = false } = {}) => {
      const OutboundAttachmentRepository = require('../repositories/OutboundAttachmentRepository');
      const threadRow = db.prepare(`
        SELECT t.id, t.account_id, t.thread_url, t.contact_name, s.id AS source_id,
               s.external_id AS page_id, s.owner_account_id AS owner_account_id, s.source_type
        FROM threads t LEFT JOIN inbox_sources s ON s.id = t.source_id WHERE t.id = ?
      `).get(message.thread_id);
      if (!threadRow || threadRow.source_type !== 'page_messenger' || !threadRow.source_id) {
        return { success: false, error: 'Thread Page không hợp lệ.', errorCode: 'PAGE_ROUTE_INVALID' };
      }
      const psid = String(message.thread_id).includes(':') ? String(message.thread_id).split(':').pop() : String(message.thread_id);
      const attachmentList = Array.isArray(attachmentManifest) && attachmentManifest.length
        ? attachmentManifest
        : (attachment ? [attachment] : []);

      // Nhánh gửi ảnh/video/tệp tin Page qua Graph API (RichMessageService v2)
      if (isRich || attachmentList.length > 0) {
        const attempt = message.outbound_attempt_id
          ? OutboundAttemptRepository.getById(message.outbound_attempt_id, db)
          : null;
        const richMsgRow = attempt
          ? db.prepare('SELECT * FROM messages WHERE id = ?').get(attempt.message_id)
          : null;
        if (attempt) {
          OutboundAttemptRepository.transition(
            attempt.id,
            ['queued'],
            'dispatching',
            { dispatch_method: 'page-graph-api-v1', dispatched_at: new Date().toISOString() },
            db
          );
        }
        if (message.attachment_id) {
          OutboundAttachmentRepository.transition(message.attachment_id, ['queued'], 'sending', {}, db);
        }

        const dispatchRichViaDom = async () => {
          if (!threadRow.owner_account_id) {
            return { success: false, error: 'Page chưa gắn nick quản lý (owner_account_id).', errorCode: 'PAGE_OWNER_UNKNOWN' };
          }
          const adminWs = extensionConnections.get(threadRow.owner_account_id);
          if (!adminWs || adminWs.readyState !== 1) {
            return {
              success: false,
              error: 'Tin nhắn ngoài khung 24h cần Chrome nick quản lý Page đang bật.',
              errorCode: 'FAILED_ADMIN_OFFLINE'
            };
          }
          let resolvedCustomerUid = null;
          try {
            const contactRow = db.prepare('SELECT profile_url FROM contacts WHERE thread_id = ?').get(message.thread_id);
            resolvedCustomerUid = extractUid(contactRow?.profile_url);
          } catch (_) {}
          const envelope = {
            type: 'SEND_QUEUED_MESSAGE',
            data: {
              contract_version: 2,
              queue_id: message.id,
              outbound_attempt_id: message.outbound_attempt_id || null,
              thread_id: message.thread_id,
              recipient_thread_id: psid,
              thread_url: threadRow.thread_url || null,
              expected_contact_name: threadRow.contact_name || null,
              customer_uid: resolvedCustomerUid || null,
              account_id: threadRow.owner_account_id,
              content: message.content || '',
              attachment: attachment || null,
              attachment_manifest: attachmentManifest || null,
              source_type: 'page_messenger',
              page_id: threadRow.page_id,
              source_id: threadRow.source_id,
              campaign_id: message.campaign_id || null,
              campaign_recipient_id: message.campaign_recipient_id || null,
              campaign_attempt_id: message.campaign_attempt_id || null,
              idempotency_key: message.idempotency_key || null,
              dispatch_mode: 'business_suite_single_tab'
            }
          };
          try {
            adminWs.send(JSON.stringify(envelope));
          } catch (_) {
            return { success: false, error: 'Không gửi được lệnh cho Chrome admin.', errorCode: 'DOM_DISPATCH_FAILED' };
          }
          return { success: true, dispatchedViaDom: true };
        };

        const window = pageApiService.classifyReplyWindow(message.thread_id);
        if (window.status === 'outside') {
          return await dispatchRichViaDom();
        }

        let lastMessageId = null;
        for (const attItem of attachmentList) {
          const mediaResult = await pageApiService.sendPageAttachment(threadRow.source_id, psid, attItem, db);
          if (!mediaResult.success) {
            if (mediaResult.fallbackToDom) return await dispatchRichViaDom();
            return { success: false, error: mediaResult.error, errorCode: mediaResult.errorCode || 'PAGE_MEDIA_SEND_FAILED' };
          }
          if (mediaResult.messageId) lastMessageId = mediaResult.messageId;
        }

        const captionText = String(message.content || '').trim();
        if (captionText) {
          const textResult = await pageApiService.sendPageMessage(threadRow.source_id, psid, captionText, db);
          if (!textResult.success) {
            if (textResult.fallbackToDom && attachmentList.length === 0) return await dispatchRichViaDom();
            return {
              success: false,
              error: textResult.error || 'Đã gửi tệp nhưng gửi lời nhắn kèm theo thất bại.',
              errorCode: textResult.errorCode || 'PAGE_SEND_FAILED'
            };
          }
          if (textResult.messageId && !lastMessageId) lastMessageId = textResult.messageId;
        }

        const confirmedIso = new Date().toISOString();
        const confirmedFbId = lastMessageId || richMsgRow?.fb_message_id || `page_graph_${Date.now()}`;
        if (richMsgRow) {
          db.prepare("UPDATE messages SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL WHERE id = ?")
            .run(confirmedFbId, richMsgRow.id);
        }
        if (attempt) {
          OutboundAttemptRepository.transition(
            attempt.id,
            ['queued', 'dispatching', 'awaiting_confirmation'],
            'sent',
            {
              confirmed_at: confirmedIso,
              confirmation_message_id: confirmedFbId,
              confirmation_source: 'page_graph_api'
            },
            db
          );
        }
        if (message.attachment_id) {
          OutboundAttachmentRepository.transition(message.attachment_id, ['queued', 'sending'], 'sent', {}, db);
        }
        if (richMsgRow) {
          const updatedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(richMsgRow.id);
          io.emit('MESSAGE_SEND_STATUS', {
            thread_id: richMsgRow.thread_id,
            client_message_id: richMsgRow.client_message_id,
            message_id: richMsgRow.id,
            attempt_id: attempt?.id || null,
            status: 'sent',
            fb_message_id: confirmedFbId,
            confirmation_source: 'page_graph_api',
            error: null,
            updated_at: confirmedIso
          });
          if (updatedRow) {
            io.emit('NEW_MESSAGE', { ...updatedRow, thread_id: message.thread_id, account_id: threadRow.account_id });
          }
          io.emit('THREAD_LIST_UPDATED', { thread_id: message.thread_id, account_id: threadRow.account_id });
        }
        return { success: true };
      }

      const maxSeqRow = db.prepare('SELECT MAX(COALESCE(sequence_order, id)) AS max_seq FROM messages WHERE thread_id = ?').get(message.thread_id);
      const nextSeq = (Number.isFinite(Number(maxSeqRow?.max_seq)) && Number(maxSeqRow.max_seq) > 0) ? Number(maxSeqRow.max_seq) + 1 : 1;
      const clientMsgId = message.client_message_id || `queue_${message.id}`;
      const pendingFbId = `pending_${clientMsgId}`;
      const nowMs = Date.now();
      const existingRow = db.prepare(
        'SELECT id FROM messages WHERE client_message_id = ? OR fb_message_id = ?'
      ).get(clientMsgId, pendingFbId);
      let rowId;
      if (existingRow) {
        rowId = existingRow.id;
        db.prepare(`
          UPDATE messages
          SET content = ?, delivery_status = 'pending', delivery_error = NULL,
              sequence_order = ?, timestamp_ms = ?
          WHERE id = ?
        `).run(message.content, nextSeq, nowMs, rowId);
      } else {
        const insert = db.prepare(`
          INSERT INTO messages (thread_id, fb_message_id, client_message_id, sender_id, content, is_outgoing, sender_role, delivery_status, sequence_order, timestamp_ms, timestamp_source, created_at)
          VALUES (?, ?, ?, 'SYSTEM', ?, 1, 'operator', 'pending', ?, ?, 'client_submit', ?)
        `).run(message.thread_id, pendingFbId, clientMsgId, message.content, nextSeq, nowMs, new Date(nowMs).toISOString());
        rowId = insert.lastInsertRowid;
      }
      db.prepare('UPDATE threads SET last_message = ?, last_activity = CURRENT_TIMESTAMP WHERE id = ?').run(message.content, message.thread_id);

      const dispatchViaDom = async () => {
        db.prepare("UPDATE messages SET delivery_channel = 'dom' WHERE id = ?").run(rowId);
        if (!threadRow.owner_account_id) {
          return { success: false, error: 'Page chưa gắn nick quản lý (owner_account_id).', errorCode: 'PAGE_OWNER_UNKNOWN' };
        }
        const adminWs = extensionConnections.get(threadRow.owner_account_id);
        if (!adminWs || adminWs.readyState !== 1) {
          return {
            success: false,
            error: 'Chrome của nick quản lý Page chưa bật. Hãy mở Chrome, đăng nhập app rồi bấm "Thử lại".',
            errorCode: 'FAILED_ADMIN_OFFLINE'
          };
        }
        let resolvedCustomerUid = null;
        try {
          const contactRow = db.prepare('SELECT profile_url FROM contacts WHERE thread_id = ?').get(message.thread_id);
          resolvedCustomerUid = extractUid(contactRow?.profile_url);
          if (!resolvedCustomerUid && threadRow.contact_name) {
            const matchByName = db.prepare('SELECT profile_url FROM contacts WHERE name = ? AND profile_url IS NOT NULL LIMIT 1').get(threadRow.contact_name);
            resolvedCustomerUid = extractUid(matchByName?.profile_url);
          }
        } catch (_) {}

        const envelope = {
          type: 'SEND_QUEUED_MESSAGE',
          data: {
            contract_version: message.campaign_id ? 2 : 1,
            queue_id: message.id,
            outbound_attempt_id: message.outbound_attempt_id || null,
            thread_id: message.thread_id,
            recipient_thread_id: psid,
            thread_url: threadRow.thread_url || null,
            expected_contact_name: threadRow.contact_name || null,
            customer_uid: resolvedCustomerUid || null,
            account_id: threadRow.owner_account_id,
            content: message.content,
            source_type: 'page_messenger',
            page_id: threadRow.page_id,
            source_id: threadRow.source_id,
            campaign_id: message.campaign_id || null,
            campaign_recipient_id: message.campaign_recipient_id || null,
            campaign_attempt_id: message.campaign_attempt_id || null,
            idempotency_key: message.idempotency_key || null,
            dispatch_mode: 'business_suite_single_tab'
          }
        };
        try {
          adminWs.send(JSON.stringify(envelope));
        } catch (error) {
          return { success: false, error: 'Không gửi được lệnh cho Chrome admin.', errorCode: 'DOM_DISPATCH_FAILED' };
        }
        console.log(`[QueueWorker] Page DOM dispatch: queue=${message.id} page=${threadRow.page_id} psid=${psid} admin=${threadRow.owner_account_id}`);
        return { success: true, dispatchedViaDom: true };
      };

      const window = pageApiService.classifyReplyWindow(message.thread_id);
      if (window.status === 'outside') {
        return await dispatchViaDom();
      }

      const result = await pageApiService.sendPageMessage(threadRow.source_id, psid, message.content);
      if (result.success) {
        db.prepare('UPDATE messages SET fb_message_id = ?, delivery_status = \'sent\', delivery_error = NULL WHERE id = ?')
          .run(result.messageId || pendingFbId, rowId);
        const sentRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(rowId);
        io.emit('NEW_MESSAGE', { ...sentRow, thread_id: message.thread_id, account_id: threadRow.account_id });
        io.emit('THREAD_LIST_UPDATED', { thread_id: message.thread_id, account_id: threadRow.account_id });
        return { success: true };
      }
      if (result.fallbackToDom) {
        return await dispatchViaDom();
      }
      db.prepare("UPDATE messages SET delivery_status = 'failed', delivery_error = ? WHERE id = ?")
        .run(String(result.error || 'SEND_FAILED'), rowId);
      return { success: false, error: result.error, errorCode: result.errorCode };
    },
    onQueueFail: (message, reason) => {
      try { CommentLeadsService.markQueueFailed(message.id, reason); } catch (_) { /* lead tracking best-effort */ }
      if (message.outbound_attempt_id) {
        const attempt = OutboundAttemptRepository.getById(message.outbound_attempt_id, db);
        const richMessage = attempt
          ? db.prepare('SELECT * FROM messages WHERE id = ?').get(attempt.message_id)
          : null;
        if (richMessage) {
          db.prepare(
            "UPDATE messages SET delivery_status = 'failed', delivery_error = ? WHERE id = ?"
          ).run(reason, richMessage.id);
          io.emit('MESSAGE_SEND_STATUS', {
            thread_id: richMessage.thread_id,
            client_message_id: richMessage.client_message_id,
            message_id: richMessage.id,
            attempt_id: message.outbound_attempt_id,
            status: 'failed',
            fb_message_id: null,
            confirmation_source: null,
            error: { code: reason, message: reason },
            updated_at: new Date().toISOString()
          });
        }
        return;
      }
      const clientMessageId = `queue_${message.id}`;
      db.prepare(`
        UPDATE messages SET delivery_status = 'failed', delivery_error = ?
        WHERE client_message_id = ?
      `).run(reason, clientMessageId);
      io.emit('MESSAGE_SEND_FAILED', { thread_id: message.thread_id, client_message_id: clientMessageId, success: false, status: 'failed', error: reason });
    }
  });

  const staleRichRecovery = queueWorker.recoverStaleRichDispatches();
  if (staleRichRecovery.dispatching || staleRichRecovery.awaiting_confirmation) {
    console.warn('[QueueWorker] Recovered stale rich-message sends:', staleRichRecovery);
  }
  campaignRunner.configure({
    enqueueMessage: enqueueCampaignMessage,
    emit: (campaign, recipient) => CampaignEventService.emit(io, campaign, recipient)
  });
  const recoverySummary = CampaignRecoveryService.reconcile({ database: db });
  console.log('[CampaignRecovery]', recoverySummary);
  queueWorker.start();
  CommentLeadsService.startReplyWatcher(io);
  if (CampaignService.getConfig().enabled) {
    setTimeout(() => campaignRunner.recover(), 1500);
  }

  // Dọn sạch Chrome mồ côi thuộc data/profiles từ phiên trước (crash/End Task)
  // chạy độc lập 1 lần khi backend khởi động (không phụ thuộc FB_CRM_AUTO_RECONNECT_ON_START)
  // để 100% Chrome chạy đều được ProcessManager quản lý PID (tránh lỗi Hiện Chrome báo chưa kết nối)
  let startupOrphanCleanupPromise = null;
  if (typeof processManager.stopOrphanedManagedChromeProfilesAsync === 'function') {
    const runStartupOrphanCleanup = () => {
      if (startupOrphanCleanupPromise) return startupOrphanCleanupPromise;
      const activeProfileDirs = [];
      for (const [, procInfo] of processManager.processes.entries()) {
        if (procInfo?.profileDir) activeProfileDirs.push(procInfo.profileDir);
      }
      startupOrphanCleanupPromise = processManager.stopOrphanedManagedChromeProfilesAsync(activeProfileDirs)
        .catch((err) => {
          console.warn('[STARTUP] Lỗi dọn Chrome mồ côi khi khởi động:', err?.message || err);
          return 0;
        });
      return startupOrphanCleanupPromise;
    };
    const orphanCleanupTimer = setTimeout(() => {
      runStartupOrphanCleanup();
    }, 1500);
    if (typeof orphanCleanupTimer.unref === 'function') orphanCleanupTimer.unref();
  }

  if (process.env.FB_CRM_AUTO_RECONNECT_ON_START === '1') {
    const autoReconnectTimer = setTimeout(() => {
      (async () => {
        if (startupOrphanCleanupPromise) {
          await startupOrphanCleanupPromise.catch(() => 0);
        }
        const accounts = db.prepare(`
          SELECT id, profile_dir FROM accounts
          WHERE status = 'ACTIVE' AND owner_user_id IS NOT NULL AND profile_dir IS NOT NULL
        `).all();
        const validAccounts = accounts.filter((acc) => {
          const accountId = String(acc.id);
          const resolvedProfileDir = processManager.resolveAccountProfileDir(acc.profile_dir, accountId);
          if (!processManager.hasValidFacebookProfile(resolvedProfileDir)) {
            console.log(`[AUTO_RECONNECT] Bỏ qua account ${accountId} vì profile chưa có phiên đăng nhập hợp lệ.`);
            return false;
          }
          return true;
        });
        if (!validAccounts.length) return;

        const accountsToLaunch = accountRotationPool.filterInitialAccounts(validAccounts, db);
        if (!accountsToLaunch.length) return;

        const runningChromeSnapshot = typeof processManager.snapshotRunningChromeProfilesAsync === 'function'
          ? await processManager.snapshotRunningChromeProfilesAsync().catch(() => null)
          : null;
        const concurrency = resolveStartupChromeConcurrency();
        console.log(`[AUTO_RECONNECT] Khởi chạy ${accountsToLaunch.length}/${validAccounts.length} tài khoản (concurrency=${concurrency}, stagger=1500ms)...`);

        await launchAccountsWithBoundedConcurrency(accountsToLaunch, async (acc) => {
          const accountId = String(acc.id);
          if (extensionConnections.has(accountId) || processManager.getStatus(accountId) === 'RUNNING') return;
          const requestedAt = Date.now();
          try {
            backgroundAfterConnectRequests.set(accountId, requestedAt);
            const forceReload = !processManager.wasLaunchedByThisRun(accountId);
            const started = await processManager.startAccountProcess(accountId, null, {
              forceExtensionReload: forceReload,
              startHidden: true,
              skipNavigationWait: true,
              runningChromeSnapshot,
            });
            if (!started) {
              backgroundAfterConnectRequests.delete(accountId);
              return;
            }
            if (!KEEP_CONNECTED_FACEBOOK_CHROME_VISIBLE) {
              scheduleBackgroundHideAfterConnect({
                accountId,
                requestedAt,
                delays: [3000, 8000, 20000],
                backgroundAfterConnectRequests,
                extensionConnections,
                processManager,
                io,
              });
            }
            if (extensionConnections.has(accountId)) {
              console.log(`[AUTO_RECONNECT] Đã tự kết nối account ${accountId} khi khởi động.`);
            }
          } catch (err) {
            backgroundAfterConnectRequests.delete(accountId);
            console.warn(`[AUTO_RECONNECT] Lỗi tự kết nối account ${accountId}:`, err.message);
          }
        }, { concurrency, staggerMs: 1500 });
      })();
    }, 4000);
    if (typeof autoReconnectTimer.unref === 'function') autoReconnectTimer.unref();
  }
}

function configureSyncSchedulers(ctx) {
  const {
    db,
    io,
    processManager,
    dispatchStallWatchdog,
    ConversationRepository,
    HistorySyncRetryPolicy,
    InboxSyncScheduler,
    InitialMessageSweepService,
    isStaleThreadLastActivity,
    sidebarShouldSkipSweep,
    state,
  } = ctx;

  const { extensionConnections, pendingDispatchProbes } = state;

  InitialMessageSweepService.configure({
    listThreads: (accountId) => db.prepare(`
      SELECT t.id, t.external_thread_id, t.thread_url, t.contact_name,
             t.is_unread, t.last_activity, t.last_message,
             CASE WHEN s.source_type = 'page_messenger' THEN s.external_id ELSE NULL END AS page_id,
             (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) AS message_count,
             (SELECT MAX(m.timestamp_ms) FROM messages m WHERE m.thread_id = t.id) AS last_msg_ts
      FROM threads t
      LEFT JOIN inbox_sources s ON s.id = t.source_id
      WHERE t.account_id = ? AND t.archived_at IS NULL
        AND COALESCE(t.sync_status, 'LOCAL') <> 'SYNCED'
      ORDER BY
        CASE WHEN COALESCE(t.is_unread, 0) = 1 THEN 0 ELSE 1 END ASC,
        CASE
          WHEN (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) = 0
            AND t.last_message IS NOT NULL
            AND LOWER(TRIM(t.last_message)) NOT IN ('', 'chưa có tin nhắn', 'no messages yet')
            AND LOWER(t.last_message) NOT LIKE '%tin nhắn và cuộc gọi được bảo mật bằng tính năng mã hóa đầu cuối%'
            AND LOWER(t.last_message) NOT LIKE 'this is the official chat with meta business support%'
          THEN 0
          WHEN (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id) > 0 THEN 1
          ELSE 2
        END ASC,
        t.last_activity DESC
    `).all(String(accountId)),
    shouldSkipSweep: (thread) => {
      try {
        const preview = String(thread?.last_message || '');
        const trimmedPreview = preview.trim();
        if (!trimmedPreview) return false;
        if (/^(?:chưa có tin nhắn|no messages yet)$/i.test(trimmedPreview)
          || /tin nhắn và cuộc gọi được bảo mật bằng tính năng mã hóa đầu cuối/i.test(trimmedPreview)
          || /^this is the official chat with meta business support/i.test(trimmedPreview)) {
          return true;
        }
        if (Number(thread?.is_unread) === 1) return false;
        if (isStaleThreadLastActivity({
          lastMsgTs: thread?.last_msg_ts,
          staleDays: Number(process.env.FB_CRM_STALE_THREAD_DAYS || 30)
        })) {
          return true;
        }
        const last = db.prepare(`
          SELECT content FROM messages
          WHERE thread_id = ? AND content IS NOT NULL AND content <> ''
          ORDER BY timestamp_ms DESC, id DESC
          LIMIT 1`).get(String(thread?.id || ''));
        if (!last || !String(last.content || '').trim()) return false;
        return sidebarShouldSkipSweep({
          sidebarPreview: preview,
          storedContent: last.content,
          isUnread: thread.is_unread
        });
      } catch (_) { return false; }
    },
    enqueue: (job) => InboxSyncScheduler.enqueueThreadSync(job),
    isBusy: (laneKey) => InboxSyncScheduler.isLaneBusy(laneKey),
    isReady: (accountId) => {
      const connection = extensionConnections.get(String(accountId));
      return Boolean(connection && connection.readyState === WebSocket.OPEN);
    },
    emit: (progress) => io.emit('INITIAL_MESSAGE_SYNC_PROGRESS', progress)
  });

  HistorySyncRetryPolicy.configure({
    onNavigatedAwayRequeue: (accountId, threadId) => {
      try {
        const retryRow = db.prepare('SELECT thread_url, contact_name FROM threads WHERE id = ?').get(String(threadId));
        if (!retryRow) return;
        if (InboxSyncScheduler.isThreadHistoryCompleted(String(threadId), String(accountId))) return;
        const retrySource = ConversationRepository.getThreadSource(String(threadId));
        InboxSyncScheduler.enqueueThreadSync({
          account_id: String(accountId),
          thread_id: String(threadId),
          external_thread_id: String(threadId),
          thread_url: retryRow.thread_url || null,
          page_id: (retrySource && retrySource.sourceType === 'page_messenger') ? retrySource.pageId : null,
          contact_name: retryRow.contact_name || null,
          reason: 'history_retry',
          allow_navigation: true
        });
      } catch (requeueErr) {
        console.warn(`[HISTORY_SYNC_RETRY_REQUEUE_ERROR] thread=${threadId}:`, requeueErr.message);
      }
    }
  });

  function sendDispatchProbe(accountId, extWs) {
    const accId = String(accountId || '');
    if (!accId || !extWs || extWs.readyState !== WebSocket.OPEN) return;
    const probeId = `probe_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const probeTimer = setTimeout(() => {
      pendingDispatchProbes.delete(probeId);
      dispatchStallWatchdog.probeTimedOut(accId);
      const suspectWs = extensionConnections.get(accId);
      if (suspectWs && suspectWs.readyState === WebSocket.OPEN) {
        const recentHeartbeat = Date.now() - Number(suspectWs.lastHeartbeatAt || 0) < 35000;
        if (recentHeartbeat || processManager.getStatus(accId) === 'RUNNING') {
          dispatchStallWatchdog.noteProbeAck(accId);
          return;
        }
        console.warn(`[WS] Dispatch channel suspect account=${accId} probe=${probeId} no ACK in 15s - closing socket to force re-register`);
        try { suspectWs.close(4000, 'DISPATCH_CHANNEL_STALL'); } catch (_) {}
      }
    }, 15000);
    if (typeof probeTimer.unref === 'function') probeTimer.unref();
    pendingDispatchProbes.set(probeId, { account_id: accId, timer: probeTimer });
    console.warn(`[WS] Dispatch stall account=${accId} - ${dispatchStallWatchdog.stallLimit} dispatches without result, probing socket ${probeId}`);
    extWs.send(JSON.stringify({ type: 'COMMAND_PROBE', data: { probe_id: probeId } }));
  }

  try {
    const { getActivePerformanceProfile } = require('../runtime/performanceProfile');
    InboxSyncScheduler.applyPerformanceProfile(getActivePerformanceProfile(db));
  } catch (_) {}

  InboxSyncScheduler.configure({
    getConnection: (accountId) => extensionConnections.get(String(accountId)),
    dispatchThreadMessagesSync: ({ account_id, thread_id, external_thread_id, thread_url, page_id, contact_name, reason, allow_navigation, sync_mode, scroll_delta }) => {
      if (page_id) {
        syncDebug('SYNC_DISPATCH_SKIP_PAGE', { thread: String(thread_id || '').substring(0, 20), reason: reason || null });
        return false;
      }
      const { isAccountSyncPausedForPin } = require('../utils/accountPinGate');
      if (isAccountSyncPausedForPin(account_id)) {
        syncDebug('SYNC_DISPATCH_PAUSED_PIN_REQUIRED', { account: String(account_id || '').substring(0, 20), thread: String(thread_id || '').substring(0, 20), reason: reason || null });
        return false;
      }
      const extWs = extensionConnections.get(String(account_id));
      if (!extWs || extWs.readyState !== WebSocket.OPEN) {
        syncDebug('SYNC_DISPATCH_FAIL', { thread: String(thread_id || '').substring(0, 20), reason: reason || null, why: 'no_extension_ws' });
        return false;
      }
      const syncState = HistorySyncManager.getSyncState(thread_id);
      const pageSource = ConversationRepository.getThreadSource(thread_id);
      const persisted = db.prepare('SELECT COUNT(*) AS count FROM messages WHERE thread_id = ?').get(thread_id);
      let mode = sync_mode || 'incremental';
      if (!sync_mode && (!syncState?.sync_cursor || Number(persisted?.count || 0) === 0)) mode = 'initial';
      else if (!sync_mode && (syncState.sync_status === 'PARTIAL' || syncState.sync_status === 'FAILED')) mode = 'deep_backfill';
      const threadUrlPageId = String(thread_url || '').match(/[?&](?:asset_id|mailbox_id)=(\d+)/)?.[1] || null;
      const resolvedPageId = pageSource?.sourceType === 'personal_messenger'
        ? null
        : (page_id || pageSource?.pageId || threadUrlPageId || null);
      const threadRow = db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(thread_id);
      extWs.send(JSON.stringify({
        type: 'SYNC_THREAD_MESSAGES',
        data: {
          account_id,
          thread_id,
          external_thread_id: external_thread_id || thread_id,
          thread_url,
          page_id: resolvedPageId,
          mode,
          cursor: syncState?.sync_cursor || null,
          contact_name: contact_name || threadRow?.contact_name || null,
          reason,
          allow_navigation: allow_navigation === true,
          scroll_delta: Number(scroll_delta) || 0
        }
      }));
      syncDebug('SYNC_DISPATCH', { thread: String(thread_id || '').substring(0, 20), reason: reason || null, mode });
      dispatchStallWatchdog.noteDispatch(String(account_id));
      if (dispatchStallWatchdog.shouldProbe(String(account_id)) && extensionConnections.get(String(account_id)) === extWs) {
        sendDispatchProbe(String(account_id), extWs);
      }
      return true;
    }
  });
}

module.exports = {
  startBackgroundWorkers,
  configureSyncSchedulers,
};
