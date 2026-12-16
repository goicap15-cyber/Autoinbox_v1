const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const { sanitizeLog, syncDebug } = require('../../../runtime/runtimeContext');
const {
  isSidebarMediaAttachmentSummary,
  sidebarMediaSummaryLabel,
} = require('../../../utils/textFilter');
const {
  estimateSidebarRowTimestampMs,
} = require('../../../utils/sidebarIncomingDetection');

function createSyncThreadsResultWsHandler(ctx) {
  const {
    db,
    io,
    APP_DATA_ROOT,
    aiMediator,
    autoReplyEngine,
    followupService,
    dispatchStallWatchdog,
    CampaignEventService,
    CampaignPhoneCaptureService,
    CampaignRepository,
    CampaignResponseStatsService,
    ConversationRepository,
    GlobalPhoneAutomationService,
    HistorySyncRetryPolicy,
    InboxSourceService,
    InboxSyncScheduler,
    InitialMessageSweepService,
    OutboundConfirmationService,
    OutboundDomCorrelationService,
    PhoneCaptureService,
    extractLeadInfo,
    saveAvatarFromBase64OrUrl,
    resolveInternalThreadId,
    cleanContactName,
    isInvalidContactName,
    cleanMessageText,
    isSystemConversationNotice,
    isSystemOrMetadataText,
    isKnownPageSystemNotice,
    isCallCardChromeText,
    isStrongCallCardChromeText,
    normalizeCallRowContent,
    isSidebarActivityNotification,
    isSidebarActivitySummary,
    isFreshRowTimeText,
    isStaleRowTimeText,
    isChangedIncomingSidebarPreview,
    normalizePreviewText,
    shouldBumpUnreadFromSidebar,
    shouldFlipUnreadFromPreview,
    state,
    accountProfileHelpers,
    messageDeliveryHelpers,
  } = ctx;
  const {
    extensionConnections,
    bulkHistoryJobs,
    historyBackfillJobs,
    messageRequestActionOwners,
    domReplaySuppressUntil,
    hintUnreadTracker,
    lastRealtimeHintSig,
    mediaHintLastSeen,
    rowTimePrevSeen,
  } = state;
  const { completeNewAccountBootstrapSync } = accountProfileHelpers;
  const {
    getRichMessageCapabilityOptions,
    withAttachmentAccessUrl,
    hasMessageMediaPayload,
    isRenderableStoredMessage,
    upsertMemberAvatar,
    storeReplyTargetForRow,
    prepareMessagesForClient,
    isRecentOutgoingTextEcho,
    inboundMediaHydration,
    deleteOutboundMessageRows,
    sendViaExtension,
    ensureThreadRecord,
  } = messageDeliveryHelpers;
  let lastUnchangedHintLogAt = 0;
  const lastRawSidebarMediaSig = new Map();
  return async function handle(msg, ws) {
    switch (msg.type) {
        case 'SYNC_THREADS_RESULT': {
          let { account_id, threads, partial, sync_status, checkpoint } = msg.data;
          if (!account_id && msg.data?.page_id) {
            const pageSrc = db.prepare('SELECT owner_account_id FROM inbox_sources WHERE source_type = "page_messenger" AND external_id = ?').get(String(msg.data.page_id));
            if (pageSrc?.owner_account_id) account_id = pageSrc.owner_account_id;
          }
          if (!account_id && ws.accountId) {
            account_id = ws.accountId;
          }
          const isRealtimeSidebarHint = sync_status === 'realtime_hint' || sync_status === 'realtime_requests';
          console.log(`[WS] Nhận ${threads?.length || 0} threads từ extension tài khoản: ${account_id}`);
          // 2026-10-09: hint thuần (partial=true, realtime_hint) trùng payload
          // trong 60s thì bỏ qua toàn bộ case — txn upsert ~30 threads mỗi lần
          // với nội dung y hệt chỉ đốt CPU + WAL. Frame final/scan (partial khác
          // true) và realtime_requests vẫn xử lý bình thường.
          const isPureRealtimeHint = isRealtimeSidebarHint && partial === true && sync_status === 'realtime_hint';
          if (isPureRealtimeHint && Array.isArray(threads)) {
            const hintSig = `${account_id}|${threads.map((t) => `${t.thread_id || t.id}|${t.is_unread ? 1 : 0}|${t.last_message || ''}|${t.row_time_text || ''}`).join('\n')}`;
            const prevHint = lastRealtimeHintSig.get(account_id);
            if (prevHint && prevHint.sig === hintSig && Date.now() - prevHint.at < 60 * 1000) {
              if (Date.now() - lastUnchangedHintLogAt > 30000) {
                lastUnchangedHintLogAt = Date.now();
                syncDebug('REALTIME_HINT_UNCHANGED', { account: account_id, threads: threads.length });
              }
              break;
            }
            lastRealtimeHintSig.set(account_id, { sig: hintSig, at: Date.now() });
          }
          if (isRealtimeSidebarHint) {
            const observedAtMs = Number(msg.data?.observed_at || 0);
            syncDebug('REALTIME_HINT', {
              account: account_id,
              origin: msg.data?.origin || null,
              threads: threads?.length || 0,
              age_ms: observedAtMs ? Date.now() - observedAtMs : null
            });
          }
          // Progressive UI batches are not the end of the combined Inbox +
          // Requests scan. Only its final aggregate frame releases inFlight.
          if (partial !== true) {
            InboxSyncScheduler.markSidebarResult(account_id, threads?.length || 0);
            if (threads?.length) completeNewAccountBootstrapSync(account_id);
          }
          if (partial === true && (sync_status === 'paused' || sync_status === 'cancelled')) {
            InboxSyncScheduler.markSidebarResult(account_id, threads?.length || 0);
          }
          if (!isRealtimeSidebarHint) {
            io.emit('FACEBOOK_SYNC_STATUS', { account_id, status: sync_status || (partial ? 'running' : 'completed'), checkpoint: checkpoint || [], count: threads?.length || 0 });
            domReplaySuppressUntil.set(account_id, Date.now() + 5000);
          } else if (partial === true && InboxSyncScheduler.accounts?.get?.(String(account_id))?.activeScanMode === 'full') {
            io.emit('FACEBOOK_SYNC_STATUS', { account_id, status: 'running', count: threads?.length || 0 });
          }
          if (threads?.length) {
            // Keep a small list of already-known conversations whose unread
            // sidebar preview actually changed.  The existing sidebar sync is
            // intentionally left untouched; this only fills the realtime gap
            // for conversations which are not currently open in the history
            // tab (Facebook does not mount their message DOM).
            const changedUnreadThreads = [];
            const startOfTodayMs = new Date().setHours(0, 0, 0, 0);
            const txn = db.transaction((account_id, threads) => {
              for (const t of threads) {
                const threadId = t.thread_id || t.id;
                const { isBlacklistedThreadId } = require('../../../utils/threadGuard');
                if (!threadId || isBlacklistedThreadId(threadId)) continue;
                const threadPageId = t.page_id || msg.data?.page_id || null;
                const existingInternalThreadId = resolveInternalThreadId(db, account_id, threadId, threadPageId) || threadId;
                const previousThread = db.prepare(`
                  SELECT last_message, is_unread, thread_url, contact_name, inbox_folder
                  FROM threads WHERE id = ?
                `).get(existingInternalThreadId);
                let name = cleanContactName(t.name || t.contact_name, null, t.last_message);
                const existing = db.prepare('SELECT contact_name, source_id, last_message FROM threads WHERE id = ?').get(existingInternalThreadId);
                let existingName = existing?.contact_name
                  ? cleanContactName(existing.contact_name, null, existing.last_message || t.last_message)
                  : null;
                if (isInvalidContactName(existingName)) existingName = null;

                // Chống tráo đổi tên: chỉ kiểm tra trùng trong CÙNG nguồn inbox (source_id)
                // để khách nhắn đồng thời Fanpage + Messenger cá nhân không bị khóa tên cũ lỗi.
                if (existingName && existingName !== 'Khách hàng' && name && name !== existingName) {
                  const isDuplicated = db.prepare(`
                    SELECT id FROM threads
                    WHERE account_id = ? AND id != ?
                      AND COALESCE(source_id, '') = COALESCE(?, '')
                      AND contact_name = ?
                  `).get(account_id, existingInternalThreadId, existing?.source_id || null, name);
                  if (isDuplicated) {
                    name = existingName;
                  }
                }

                if (!name || isInvalidContactName(name)) {
                  name = existingName || 'Khách hàng';
                } else if (
                  existingName
                  && existingName !== 'Khách hàng'
                  && existingName.length >= 3
                  && name.length > existingName.length + 4
                  && name.startsWith(existingName)
                ) {
                  // Chặn trường hợp text nguyên khối trên sidebar dán thêm preview/thời gian vào sau tên thật đã biết
                  name = existingName;
                }
                // Preview RAW từ sidebar trước khi bị thay bằng tin cũ trong DB:
                // tin ảnh/video thuần cho preview rỗng, cleanLastMsg dưới đây sẽ
                // lấy lại text cũ trong DB nên KHÔNG dùng được cho phát hiện media.
                const rawUntrimmedLastMsg = String(t.last_message || '').replace(/\s+/g, ' ').trim();
                const rawSidebarPreview = cleanMessageText(t.last_message);
                const liveMediaSummaryLabel = sidebarMediaSummaryLabel(rawUntrimmedLastMsg);
                let cleanLastMsg = rawSidebarPreview;
                if (!cleanLastMsg || isSystemOrMetadataText(cleanLastMsg) || cleanLastMsg === 'Đang tải...') {
                  if (liveMediaSummaryLabel && (isFreshRowTimeText(t.row_time_text) || Number(t.is_unread) === 1)) {
                    cleanLastMsg = liveMediaSummaryLabel;
                  } else {
                    const dbMsgs = db.prepare(`
                      SELECT content, media_url, media_type, attachment_id FROM messages
                      WHERE thread_id = ?
                      ORDER BY timestamp_ms DESC, created_at DESC, id DESC
                      LIMIT 10
                    `).all(existingInternalThreadId);

                    // A media message with no caption is a valid "last message" too -
                    // preview it as [Ảnh]/[Video] instead of falling through to an older text
                    // message or "Chưa có tin nhắn".
                    const validInDb = dbMsgs.find(m => {
                      if (m.media_url || m.attachment_id || (m.media_type && m.media_type !== 'text')) return true;
                      const c = cleanMessageText(m.content);
                      return c && !isSystemOrMetadataText(c) && c !== 'Đang tải...';
                    });

                    const dbMediaLabel = validInDb
                      ? (String(validInDb.media_type || '').toLowerCase() === 'video'
                        ? '[Video]'
                        : ((validInDb.media_url || validInDb.attachment_id || validInDb.media_type === 'image') ? '[Ảnh]' : ''))
                      : '';
                    cleanLastMsg = validInDb
                      ? (cleanMessageText(validInDb.content) || dbMediaLabel)
                      : (liveMediaSummaryLabel || 'Chưa có tin nhắn');
                  }
                }

                // Phải tính TRƯỚC isChangedIncomingSidebarPreview: bypass
                // same-preview chỉ được nổ ở nhịp CHUYỂN ĐỔI sang "Bây giờ"
                // (rowFreshNew), nếu dùng raw fresh thì MỖI nhịp quét 2s
                // trong ~60s row còn "Bây giờ" đều tính là tin mới -> ngập
                // hàng đợi sync 177 sidebar_incoming/9 phút -> app lag, bắt
                // chậm (reproduce 2026-10-02 14:27-14:36).
                const rowFresh = isFreshRowTimeText(t.row_time_text);
                const rowTimeNow = String(t.row_time_text || '');
                const rowBumpKey = account_id + ':' + existingInternalThreadId;
                const rowTimePrev = rowTimePrevSeen.get(rowBumpKey) || '';
                rowTimePrevSeen.set(rowBumpKey, rowTimeNow);
                if (rowTimePrevSeen.size > 800) rowTimePrevSeen.clear();
                const rowFreshNew = rowFresh && !isFreshRowTimeText(rowTimePrev);
                const normalizedPreviousThread = previousThread
                  ? { ...previousThread, last_message: cleanMessageText(previousThread.last_message) }
                  : null;
                const isActivitySummary = isSidebarActivitySummary(t.last_message);
                const hasStrongIncomingSignal = Number(t.is_unread) === 1 || t.is_like === true;
                const needsOutboundEchoLookup = Boolean(
                  normalizedPreviousThread
                  && cleanLastMsg
                  && normalizedPreviousThread.last_message !== cleanLastMsg
                  && !isActivitySummary
                  && t.preview_is_outgoing !== true
                  && !hasStrongIncomingSignal
                );
                const hasRecentMatchingOutbound = needsOutboundEchoLookup
                  ? ConversationRepository.hasRecentMatchingOutgoing(existingInternalThreadId, cleanLastMsg, db, {
                      // Sidebar timestamps are synthetic. A hidden Messenger tab
                      // can expose an older self-preview many minutes later; hold
                      // that provisional echo until native history confirms it.
                      windowMs: 60 * 60 * 1000
                    })
                  : false;
                const incomingPreviewChanged = isChangedIncomingSidebarPreview({
                  previousThread: normalizedPreviousThread,
                  incomingThread: t,
                  cleanLastMessage: rawSidebarPreview,
                  isActivitySummary,
                  hasRecentMatchingOutbound,
                  rowFresh,
                  rowFreshNew
                });
                if (!incomingPreviewChanged && rowFreshNew && t.preview_is_outgoing !== true && !isActivitySummary && !hasRecentMatchingOutbound) {
                  const boundRepeatPage = ConversationRepository.getThreadSource(existingInternalThreadId, db);
                  InboxSyncScheduler.enqueueThreadSync({
                    account_id,
                    thread_id: existingInternalThreadId,
                    external_thread_id: t.external_thread_id || threadId,
                    thread_url: t.thread_url || previousThread?.thread_url || null,
                    contact_name: name || previousThread?.contact_name || null,
                    page_id: threadPageId || (boundRepeatPage?.pageId ?? null),
                    reason: 'sidebar_fresh_repeat',
                    allow_navigation: true,
                    priority: 'normal',
                    sync_mode: 'incremental',
                  });
                }
                const pageSourceId = (threadPageId || t.source_type === 'page_messenger') ? ('src_page_' + (threadPageId || '')) : null;
                // Cờ đánh tay phải sống qua mọi lần sync, CẢ HAI CHIỀU:
                //  1  = user đánh chưa đọc -> FB báo đã đọc cũng giữ chưa đọc
                // -1  = user đánh đã đọc   -> FB vẫn treo chấm xanh cũng giữ đã đọc
                let syncUnread = t.is_unread;
                // Chấm xanh FB không tự tắt khi CRM trả lời bằng API (chỉ tắt
                // khi người thật mở tin trong Messenger), nên báo cáo sidebar
                // vẫn "chưa đọc" trên hội thoại ĐÃ TRẢ LỜI hoặc có tin cuối từ
                // trước hôm nay — không được hâm cờ mỗi lần sync
                // (2026-10-21: hội thoại 14/10 sync xong vẫn hiện chưa đọc).
                // Cờ manual do user đánh tay ở dưới vẫn ưu tiên sau cùng.
                const newestRealMessage = db.prepare(`
                  SELECT is_outgoing, timestamp_ms FROM messages
                  WHERE thread_id = ?
                    AND (fb_message_id IS NULL OR fb_message_id NOT LIKE 'sidebar_preview_%')
                  ORDER BY timestamp_ms DESC, id DESC LIMIT 1
                `).get(existingInternalThreadId);
                const hasTodayRealIncoming = Boolean(newestRealMessage)
                  && Number(newestRealMessage.timestamp_ms) >= startOfTodayMs
                  && Number(newestRealMessage.is_outgoing) !== 1;
                const hintKey = account_id + ':' + threadId;
                const prevHintWasUnread = hintUnreadTracker.wasUnread(hintKey);
                const unreadFlippedToIncoming = hintUnreadTracker.flip(
                  hintKey,
                  t.is_unread,
                  hasTodayRealIncoming
                );
                const recentBgMediaHintAt = Math.max(
                  mediaHintLastSeen.get(`${account_id}:${existingInternalThreadId}`) || 0,
                  mediaHintLastSeen.get(`${account_id}:${threadId}`) || 0
                );
                const unreadClearedByBackgroundSync = recentBgMediaHintAt > 0 && (Date.now() - recentBgMediaHintAt) < 90 * 1000;
                const unreadFlippedToRead = prevHintWasUnread && Number(t.is_unread) === 0 && !unreadClearedByBackgroundSync;
                const userReadOnFb = (t.user_read_on_fb === true && !unreadClearedByBackgroundSync) || unreadFlippedToRead;

                if (Number(syncUnread) === 1) {
                  if (newestRealMessage && !rowFresh && !unreadFlippedToIncoming) {
                    const newestIsToday = Number(newestRealMessage.timestamp_ms) >= startOfTodayMs;
                    if (newestRealMessage.is_outgoing === 1 || !newestIsToday) syncUnread = 0;
                  }
                }
                if (previousThread) {
                  const manualRow = db.prepare('SELECT unread_manual FROM threads WHERE id = ?').get(existingInternalThreadId);
                  const manual = Number(manualRow?.unread_manual || 0);
                  if (manual === 1) syncUnread = 1;
                  else if (manual === -1) syncUnread = 0;
                  else if (Number(previousThread.is_unread) === 1) syncUnread = 1;
                }
                // 2026-10-03: hội thoại hệ thống (kết nối/bạn bè/cuộc gọi) FB
                // tự treo chấm xanh -> bộ dò chấm xanh mới bắt cả chấm này và
                // PREVIEW_BUBBLE gắn unread cho thread rác, CRM ngập "chưa
                // đọc" sai. Thread hệ thống CHƯA có tin khách thật: bỏ unread
                // + reset cờ manual để tự heal các cờ rác ghi từ build trước.
                const systemNotice = isSystemConversationNotice(rawUntrimmedLastMsg)
                  || isSystemConversationNotice(rawSidebarPreview);
                if (systemNotice) {
                  const hasRealIncoming = db.prepare(`
                    SELECT 1 FROM messages
                    WHERE thread_id = ? AND is_outgoing = 0
                      AND fb_message_id NOT LIKE 'sidebar_preview_%'
                    LIMIT 1
                  `).get(existingInternalThreadId);
                  if (!hasRealIncoming) {
                    syncUnread = 0;
                    db.prepare('UPDATE threads SET unread_manual = 0 WHERE id = ? AND unread_manual != 0').run(existingInternalThreadId);
                  }
                }
                // Thông báo hoạt động (cuộc gọi nhỡ, thêm/rời nhóm, chrome UI
                // "Trả lời?"...) và preview outgoing KHÔNG bao giờ là tin khách —
                // FB treo chấm xanh thật nhưng nếu để qua đường preview thì
                // bubble provisional gắn unread_manual=1 dính VĨNH VIỄN -> badge
                // "1" ảo mãi không tắt (reproduce 2026-10-16: 6+ row như thế).
                // Gỡ luôn cờ manual rác để heal các badge ảo đang dính từ trước;
                // tin khách thật về bằng đường riêng sẽ tự đánh unread lại.
                const nameEchoPreview = (() => {
                  const pv = String(rawSidebarPreview || '').toLowerCase().replace(/\s+/g, ' ').trim();
                  const nm = String(name || '').toLowerCase().replace(/\s+/g, ' ').trim();
                  return !!pv && !!nm && pv === nm;
                })();
                const activityNotification = isSidebarActivityNotification(rawUntrimmedLastMsg)
                  || isSidebarActivityNotification(rawSidebarPreview)
                  || t.preview_is_outgoing === true
                  || nameEchoPreview;
                if (activityNotification && Number(t.is_unread) === 1) {
                  syncUnread = 0;
                  db.prepare('UPDATE threads SET unread_manual = 0 WHERE id = ? AND unread_manual != 0').run(existingInternalThreadId);
                }
                const estimatedSidebarTs = estimateSidebarRowTimestampMs(
                  t.row_time_text,
                  Number.isFinite(Number(t.sidebar_rank)) ? Number(t.sidebar_rank) : 0
                );
                const storedThread = ConversationRepository.upsertThread({
                  id: threadId,
                  external_thread_id: t.external_thread_id || threadId,
                  account_id: account_id,
                  source_id: pageSourceId,
                  thread_url: t.thread_url || null,
                  contact_name: name,
                  // Placeholder -> null để COALESCE giữ preview thật trong DB.
                  last_message: (!cleanLastMsg || cleanLastMsg === 'Chưa có tin nhắn') ? null : cleanLastMsg,
                  is_unread: syncUnread,
                  inbox_folder: t.inbox_folder || null,
                  inbox_folder_verified: t.inbox_folder_verified === true,
                  last_activity_ms: (!previousThread && estimatedSidebarTs > 0) ? estimatedSidebarTs : undefined,
                }, db);
                if (!storedThread) continue;
                const canonicalThreadId = String(storedThread.id || existingInternalThreadId);

                // Với hội thoại chưa từng mở lịch sử (0 tin trong messages), căn lại
                // last_activity theo đúng nhãn thời gian & thứ hạng dòng trên sidebar
                // Messenger để danh sách khớp 100% thứ tự Messenger.
                if (!newestRealMessage && estimatedSidebarTs > 0 && !rowFresh) {
                  ConversationRepository.alignThreadActivity(canonicalThreadId, null, estimatedSidebarTs, db);
                }

                // Bắt tin nhắn MÌNH VỪA GỬI từ điện thoại / Messenger Web ("You: ...", "Bạn đã gửi..."):
                // cập nhật ngay last_activity lên đầu #1 giống Messenger và kéo ngầm tin nhắn về CRM.
                const stripSelfPrefix = (s) => String(s || '').replace(/^(?:Bạn|Tôi|You)\s*:\s*/iu, '').trim();
                const strippedCurOutgoing = stripSelfPrefix(cleanLastMsg);
                const strippedPrevOutgoing = stripSelfPrefix(normalizedPreviousThread?.last_message || '');
                const changedExternalOutgoing = Boolean(
                  t.preview_is_outgoing === true
                  && rowFresh
                  && !systemNotice
                  && !isSidebarActivityNotification(rawUntrimmedLastMsg)
                  && (
                    rowFreshNew
                    || (normalizedPreviousThread && strippedCurOutgoing && strippedPrevOutgoing !== strippedCurOutgoing)
                  )
                );
                if (changedExternalOutgoing) {
                  const recentCrmOut = strippedCurOutgoing
                    ? ConversationRepository.hasRecentMatchingOutgoing(canonicalThreadId, strippedCurOutgoing, db, { windowMs: 25000 })
                    : false;
                  db.prepare('UPDATE threads SET last_activity = CURRENT_TIMESTAMP, is_unread = 0, unread_manual = -1 WHERE id = ?')
                    .run(String(canonicalThreadId));
                  const outSigKey = `${account_id}:${canonicalThreadId}`;
                  if (!globalThis.__CRM_SIDEBAR_OUTGOING_SIG__) globalThis.__CRM_SIDEBAR_OUTGOING_SIG__ = new Map();
                  if (!recentCrmOut && globalThis.__CRM_SIDEBAR_OUTGOING_SIG__.get(outSigKey) !== strippedCurOutgoing) {
                    globalThis.__CRM_SIDEBAR_OUTGOING_SIG__.set(outSigKey, strippedCurOutgoing);
                    if (globalThis.__CRM_SIDEBAR_OUTGOING_SIG__.size > 1000) globalThis.__CRM_SIDEBAR_OUTGOING_SIG__.clear();
                    const boundOutPage = ConversationRepository.getThreadSource(canonicalThreadId, db);
                    InboxSyncScheduler.enqueueThreadSync({
                      account_id,
                      thread_id: canonicalThreadId,
                      external_thread_id: t.external_thread_id || threadId,
                      thread_url: t.thread_url || previousThread?.thread_url || null,
                      contact_name: name || previousThread?.contact_name || null,
                      page_id: threadPageId || (boundOutPage?.pageId ?? null),
                      reason: 'sidebar_outgoing',
                      allow_navigation: true,
                      priority: 'normal',
                      sync_mode: 'incremental',
                    });
                  }
                }
                if (previousThread
                  && ['MESSAGE_REQUEST_POSSIBLE', 'MESSAGE_REQUEST_SPAM'].includes(String(previousThread.inbox_folder || ''))
                  && String(storedThread.inbox_folder || 'INBOX') === 'INBOX') {
                  io.emit('THREAD_INBOX_FOLDER_CHANGED', { thread_id: String(canonicalThreadId), inbox_folder: 'INBOX' });
                  io.emit('MESSAGE_REQUEST_REMOVED', { thread_id: String(canonicalThreadId) });
                }
                if (previousThread && Number(previousThread.is_unread) === 1 && Number(syncUnread) === 0) {
                  io.emit('THREAD_UNREAD_CHANGED', {
                    thread_id: String(canonicalThreadId),
                    is_unread: 0,
                    unread_manual: 0
                  });
                }

                // Page thread bắt buộc phải mang page_id vào job, nếu không
                // scheduler route nhầm sang lane cá nhân (tab Messenger cá
                // nhân không mở được hội thoại Page -> thread_route_mismatch
                // / page_locked_by_user_action lặp vô hạn, khách Page không
                // bao giờ sync - reproduce 2026-09-30).
                const boundPageSource = ConversationRepository.getThreadSource(canonicalThreadId, db);
                if (incomingPreviewChanged) {
                  changedUnreadThreads.push({
                    account_id,
                    thread_id: canonicalThreadId,
                    external_thread_id: t.external_thread_id || threadId,
                    thread_url: t.thread_url || previousThread?.thread_url || null,
                    contact_name: name || previousThread?.contact_name || null,
                    page_id: threadPageId || (boundPageSource?.pageId ?? null),
                    preview_content: cleanLastMsg,
                    preview_is_outgoing: t.preview_is_outgoing === true,
                    preview_is_like: t.is_like === true,
                    row_time_text: t.row_time_text || null,
                    row_fresh: rowFresh,
                    row_fresh_new: rowFreshNew,
                    unread_flipped: unreadFlippedToIncoming,
                    system_notice: systemNotice
                  });
                }

                // Ảnh/video thuần: sidebar chỉ hiện thumbnail (0 text preview)
                // nên isChangedIncomingSidebarPreview luôn false - nếu chỉ chạy
                // theo bubble thì history sync không bao giờ được enqueue và
                // media của khách chỉ vào CRM khi ai đó bấm vào hội thoại.
                // Unread flip + preview rỗng = khách vừa gửi media: vẫn đẩy vào
                // hàng sync (không tạo bubble text giả). Guard tin thật 90s chặn
                // re-enqueue sau khi media đã về DB; flip tự tắt khi is_unread=1
                // được ghi lại nên sweep không bắn lặp.
                // Thread đã unread sẵn thì không còn flip để bắt - dòng thời
                // gian "Bây giờ" trên row là bằng chứng tin vừa đến.
                const mediaHintKey = `${account_id}:${canonicalThreadId}`;
                const mediaHintLastAt = mediaHintLastSeen.get(mediaHintKey) || 0;
                if (mediaHintLastSeen.size > 600) mediaHintLastSeen.clear();
                if (lastRawSidebarMediaSig.size > 1200) lastRawSidebarMediaSig.clear();
                const isMediaActivitySummary = isSidebarMediaAttachmentSummary(rawUntrimmedLastMsg)
                  && !isSidebarActivityNotification(rawUntrimmedLastMsg);
                // KHÔNG đưa row_time_text (1m -> 2m -> 3m) vào rawMediaSig: nhãn giờ
                // già đi theo thời gian sẽ làm sig đổi mỗi phút và đánh thức lại
                // MEDIA_HINT/unread sau khi người dùng đã bấm đọc hội thoại.
                const rawMediaSig = `${rawUntrimmedLastMsg}\u0001${String(t.row_media_thumb || '')}`;
                const prevRawMediaSig = lastRawSidebarMediaSig.get(mediaHintKey);
                const rawMediaSigChanged = prevRawMediaSig !== undefined && prevRawMediaSig !== rawMediaSig;
                const prevMediaThumb = prevRawMediaSig !== undefined ? (prevRawMediaSig.split('\u0001')[1] || '') : '';
                const thumbChangedToNew = Boolean(
                  prevRawMediaSig !== undefined
                  && t.row_media_thumb
                  && String(t.row_media_thumb) !== prevMediaThumb
                );
                lastRawSidebarMediaSig.set(mediaHintKey, rawMediaSig);
                const rowIsStaleForMedia = isStaleRowTimeText(t.row_time_text);
                const currentManualState = Number(
                  db.prepare('SELECT unread_manual FROM threads WHERE id = ?').get(existingInternalThreadId)?.unread_manual || 0
                );
                const operatorReadAt = Number(
                  globalThis.__CRM_OPERATOR_READ_AT__?.get(String(canonicalThreadId))
                  || globalThis.__CRM_OPERATOR_READ_AT__?.get(String(existingInternalThreadId))
                  || globalThis.__CRM_OPERATOR_READ_AT__?.get(String(threadId))
                  || 0
                );
                const recentlyClickedReadByOperator = operatorReadAt > 0 && (Date.now() - operatorReadAt) < 15 * 1000;
                const genuineIncomingFlipAfterRead = unreadFlippedToIncoming
                  || thumbChangedToNew
                  || (rowFreshNew && !recentlyClickedReadByOperator);
                const hasFreshMediaTrigger = currentManualState === -1
                  ? genuineIncomingFlipAfterRead
                  : (
                    unreadFlippedToIncoming
                    || rowFreshNew
                    || (rawMediaSigChanged && (Number(t.is_unread) === 1 || rowFresh || isMediaActivitySummary))
                    || (rowFresh && Number(t.is_unread) === 1 && Date.now() - mediaHintLastAt > 15 * 1000)
                  );
                if (!incomingPreviewChanged
                  && !recentlyClickedReadByOperator
                  && (!rawSidebarPreview || isMediaActivitySummary || (isSystemOrMetadataText(rawSidebarPreview) && !systemNotice && !isSidebarActivityNotification(rawSidebarPreview)))
                  && t.preview_is_outgoing !== true
                  && !rowIsStaleForMedia
                  && (Number(t.is_unread) === 1 || (isMediaActivitySummary && (rowFresh || rawMediaSigChanged)))
                  && hasFreshMediaTrigger
                  && Date.now() - mediaHintLastAt > 3500) {
                  const skipBecauseAlreadyStored = !unreadFlippedToIncoming && !rowFreshNew && !thumbChangedToNew && Boolean(db.prepare(`
                    SELECT 1 FROM messages
                    WHERE thread_id = ? AND is_outgoing = 0
                      AND media_type IN ('image', 'video')
                      AND fb_message_id NOT LIKE 'sidebar_preview_%'
                      AND timestamp_ms >= ?
                    LIMIT 1
                  `).get(existingInternalThreadId, Date.now() - 90 * 1000));
                  if (!skipBecauseAlreadyStored) {
                    mediaHintLastSeen.set(mediaHintKey, Date.now());
                    changedUnreadThreads.push({
                      account_id,
                      thread_id: canonicalThreadId,
                      external_thread_id: t.external_thread_id || threadId,
                      thread_url: t.thread_url || previousThread?.thread_url || null,
                      contact_name: name || previousThread?.contact_name || null,
                      page_id: threadPageId || (boundPageSource?.pageId ?? null),
                      preview_content: '',
                      preview_is_like: t.is_like === true,
                      media_only_hint: true,
                      row_time_text: t.row_time_text || null,
                      row_fresh: rowFresh,
                      unread_flipped: genuineIncomingFlipAfterRead
                    });
                  }
                }

                // Auto-bind Page source nếu thread đến từ Business Suite
                if (threadPageId || t.source_type === 'page_messenger') {
                  try {
                    InboxSourceService.ensurePageSource({
                      pageId: String(threadPageId || ''),
                      accountId: account_id,
                      threadId: canonicalThreadId,
                      canonicalThreadId,
                      pageName: t.page_name || null
                    }, db);
                    // Owner vừa được gắn/binding xác nhận -> mở gate READY cho
                    // lane Page (không phải chờ tab reload để bắn READY lại).
                    if (threadPageId) InboxSyncScheduler.markPageReady(String(threadPageId), account_id);
                  } catch (psErr) {
                    console.warn('[PAGE_SOURCE] Lỗi bind thread từ sync:', psErr.message);
                  }
                }
                
                const currentContact = db.prepare('SELECT avatar_url FROM contacts WHERE thread_id = ?').get(canonicalThreadId);
                let initialAvatar = currentContact?.avatar_url || null;
                if (t.avatar_url && typeof t.avatar_url === 'string' && t.avatar_url.startsWith('http')) {
                  initialAvatar = t.avatar_url;
                }
                db.prepare(`
                  INSERT INTO contacts (thread_id, name, avatar_url)
                  VALUES (?, ?, ?)
                  ON CONFLICT(thread_id) DO UPDATE SET
                    name = excluded.name,
                    avatar_url = COALESCE(excluded.avatar_url, contacts.avatar_url)
                `).run(canonicalThreadId, name, initialAvatar);
              }
            });
            txn(account_id, threads);
            syncDebug('PREVIEW_CHANGED', { status: sync_status || null, changed: changedUnreadThreads.length });

const { getActivePerformanceProfile } = require('../../../runtime/performanceProfile');

            // Render the trusted unread/sidebar-Like preview immediately.
            // The repository later promotes this sidebar_preview_* row to
            // Facebook's native id when history sync confirms the same text.
            if (changedUnreadThreads.length > 0 && typeof InboxSyncScheduler.markAccountActive === 'function') {
              InboxSyncScheduler.markAccountActive(account_id);
            }
            const allowBgMediaPrefetch = getActivePerformanceProfile(db).backgroundMediaPrefetch !== false;
            for (const changed of changedUnreadThreads) {
              const canonicalThreadId = resolveInternalThreadId(db, changed.account_id, changed.thread_id, changed.page_id || null) || changed.thread_id;
              let previewContent = cleanMessageText(changed.preview_content);

              if (!previewContent && changed.media_only_hint) {
                const mediaGuardRow = db.prepare('SELECT unread_manual FROM threads WHERE id = ?').get(String(canonicalThreadId));
                const allowMediaBump = shouldBumpUnreadFromSidebar({
                  manual: mediaGuardRow?.unread_manual,
                  unreadFlipped: changed.unread_flipped,
                  isSystemNotice: changed.system_notice
                });
                const bumpedAtIso = new Date().toISOString();
                if (allowMediaBump) {
                  db.prepare('UPDATE threads SET last_activity = CURRENT_TIMESTAMP, is_unread = 1, unread_manual = 1 WHERE id = ?').run(String(canonicalThreadId));
                  io.emit('THREAD_UNREAD_CHANGED', { thread_id: String(canonicalThreadId), is_unread: 1, unread_manual: 1, last_activity: bumpedAtIso });
                  syncDebug('MEDIA_HINT', { thread: String(canonicalThreadId).substring(0, 24), status: sync_status || null });
                } else {
                  if (changed.row_fresh || changed.unread_flipped) {
                    db.prepare('UPDATE threads SET last_activity = CURRENT_TIMESTAMP WHERE id = ?').run(String(canonicalThreadId));
                  }
                  syncDebug('UNREAD_GUARD_SKIP', { stage: 'MEDIA_HINT', thread: String(canonicalThreadId).substring(0, 24), manual: mediaGuardRow?.unread_manual });
                }
                if (allowBgMediaPrefetch) {
                  InboxSyncScheduler.enqueueThreadSync({
                    ...changed,
                    thread_id: canonicalThreadId,
                    reason: 'sidebar_incoming',
                    allow_navigation: true,
                    priority: 'high',
                    sync_mode: 'incremental'
                  });
                }
                continue;
              }

              let previewContentNoGroupPrefix = null;
              let previewSenderName = null;
              const groupPrefixMatch = previewContent.match(/^([^:\n]{1,80}):\s+(.+)$/s);
              if (groupPrefixMatch) {
                previewContentNoGroupPrefix = groupPrefixMatch[2].trim();
                const prefixName = groupPrefixMatch[1].trim();
                const looksLikePersonName = prefixName.length >= 2 && prefixName.length <= 40
                  && /^[\p{L}\p{M}][\p{L}\p{M}\s.'\-]*$/u.test(prefixName)
                  && prefixName.split(/\s+/).length <= 5;
                if (looksLikePersonName && !/^[^:\n]{1,80}:\s+/.test(previewContentNoGroupPrefix)
                  && Number(db.prepare("SELECT COUNT(DISTINCT sender_name) AS n FROM messages WHERE thread_id = ? AND is_outgoing = 0 AND sender_name IS NOT NULL AND TRIM(sender_name) != ''").get(canonicalThreadId).n) >= 2) {
                  previewSenderName = prefixName;
                  previewContent = previewContentNoGroupPrefix;
                }
              }
              // Bộ dò sidebar thi thoảng nhặt nhầm span UI của Messenger làm
              // snippet ("Trả lời?" trên row) hoặc chính TÊN thread (khi
              // snippet thật trống) — không bao giờ là tin của khách, chặn ở
              // đây để không sinh bong bóng ma; tin thật vẫn về qua history/
              // realtime sync với mid thật (reproduce 2026-10-15: bubble
              // "Trả lời?" ở 3 thread + bubble tên chính nó ở Đoàn Toản).
              // UI Business Suite/Messenger trên tài khoản tiếng Anh cùng họ
              // nhãn chrome ("Reply?", "Typing...", "Seen"...) — không thêm thì
              // lọt qua gate và thành bubble ma không có tin thật phía sau
              // (reproduce 2026-11-04: bubble "Reply?" thread 1411372724455599).
              const SIDEBAR_CHROME_RE = /^(?:trả\s*lời\s*\??|đang gõ(?: tin nhắn)?|đã xem(?: tin nhắn)?|đã nhìn(?: tin nhắn)?|xem tin nhắn|tin nhắn mới|gửi tin nhắn|hủy bỏ|đang gọi\W*|không gửi được tin nhắn|reply\s*\??|typing(?:\s*(?:…|\.{3}))*\s*|seen(?:\s+messages?)?|new\s+messages?|send\s+(?:a\s+)?message|message\s+failed\s+to\s+send|cancel|calling\W*|call\s+back|active\s+now|view\s+message)$/i;
              const previewNameKey = String(changed.contact_name || '').toLowerCase().replace(/\s+/g, ' ').trim();
              const previewContentKey = previewContent.toLowerCase().replace(/\s+/g, ' ').trim();
              const looksLikeGroupLeakIntoDm = Boolean(
                groupPrefixMatch
                && !previewSenderName
                && previewNameKey
                && !previewNameKey.startsWith('nhóm')
                && !previewNameKey.includes(',')
                && (() => {
                  const pLow = String(groupPrefixMatch[1] || '').toLowerCase().replace(/\s+/g, ' ').trim();
                  return Boolean(pLow) && (previewNameKey === pLow || previewNameKey.endsWith(' ' + pLow));
                })()
              );
              if (!previewContent || /^[^:\n]{1,80}:\s*$/.test(previewContent) || SIDEBAR_CHROME_RE.test(previewContent)
                || (previewNameKey && previewContentKey === previewNameKey)
                || isSidebarActivityNotification(previewContent)
                || changed.preview_is_outgoing === true) continue;

              const recentRealMessages = db.prepare(`
                SELECT content, timestamp_ms FROM messages
                WHERE thread_id = ? AND fb_message_id NOT LIKE 'sidebar_preview_%'
                ORDER BY COALESCE(timestamp_ms, 0) DESC
                LIMIT 100
              `).all(canonicalThreadId);
              const normalizedPreview = normalizePreviewText(previewContent);
              const rowIsNotStale = !isStaleRowTimeText(changed.row_time_text);
              const normalizedDupe = normalizedPreview
                ? (changed.row_fresh_new
                  ? Boolean(
                      recentRealMessages[0]
                      && normalizePreviewText(recentRealMessages[0].content) === normalizedPreview
                      && (Date.now() - Number(recentRealMessages[0].timestamp_ms || 0)) < 45000
                    )
                  : recentRealMessages.some((m) => normalizePreviewText(m.content) === normalizedPreview))
                : false;

              if (rowIsNotStale && !/^[\s\u00b7\u2022.\-|•·]+$/.test(previewContent) && (changed.row_fresh || changed.unread_flipped || !normalizedDupe)) {
                const previewTimestamp = Date.now();
                const previewHash = crypto.createHash('sha1')
                  .update(String(changed.account_id) + '|' + String(canonicalThreadId) + '|' + previewContent)
                  .digest('hex').slice(0, 16);
                const previewId = 'sidebar_preview_' + previewHash;
                if (!normalizedDupe && !looksLikeGroupLeakIntoDm) {
                  const previewPersistence = ConversationRepository.saveMessagesTransaction(canonicalThreadId, [{
                    fb_message_id: previewId,
                    content: previewContent,
                    member_name: previewSenderName || undefined,
                    media_type: 'text',
                    timestamp_ms: previewTimestamp,
                    timestamp_source: 'realtime_fallback',
                    created_at: new Date(previewTimestamp).toISOString(),
                    is_outgoing: false,
                    sender_role: 'customer',
                    direction_status: 'confirmed',
                    source: 'sidebar_preview'
                  }], db);
                  if (previewPersistence.insertedIds.includes(previewId)) {
                    const flipGuardManual = db.prepare('SELECT unread_manual FROM threads WHERE id = ?').get(String(canonicalThreadId));
                    const allowFlip = shouldFlipUnreadFromPreview({
                      manual: flipGuardManual?.unread_manual,
                      previewContent,
                      recentRealContents: recentRealMessages.map((m) => m.content),
                      unreadFlipped: changed.unread_flipped,
                      isSystemNotice: changed.system_notice
                    });
                    if (allowFlip) {
                      db.prepare('UPDATE threads SET last_activity = CURRENT_TIMESTAMP, is_unread = 1, unread_manual = 1 WHERE id = ?').run(String(canonicalThreadId));
                      io.emit('THREAD_UNREAD_CHANGED', { thread_id: String(canonicalThreadId), is_unread: 1, unread_manual: 1, last_activity: new Date().toISOString() });
                    } else {
                      if (changed.row_fresh || changed.unread_flipped) {
                        db.prepare('UPDATE threads SET last_activity = CURRENT_TIMESTAMP WHERE id = ?').run(String(canonicalThreadId));
                      }
                      syncDebug('UNREAD_GUARD_SKIP', { stage: 'PREVIEW_FLIP', thread: String(canonicalThreadId).substring(0, 24), content: sanitizeLog(previewContent, 40), manual: flipGuardManual?.unread_manual });
                    }
                    const previewRow = db.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(previewId);
                    if (previewRow) {
                      io.emit('NEW_MESSAGE', { ...previewRow, account_id: changed.account_id, provisional: true });
                      io.emit('THREAD_MESSAGES_UPDATED', { thread_id: canonicalThreadId, account_id: changed.account_id });
                      syncDebug('PREVIEW_BUBBLE', {
                        thread: String(canonicalThreadId).substring(0, 24),
                        content: sanitizeLog(previewContent, 60),
                        status: sync_status || null,
                        latency_ms: msg.data?.observed_at ? Date.now() - Number(msg.data.observed_at) : null
                      });
                      const { captureContactEmailIfEmpty } = require('../../../utils/leadExtractor');
                      const emailCapture = captureContactEmailIfEmpty(db, {
                        threadId: canonicalThreadId,
                        contactName: changed.contact_name,
                        content: previewContent
                      });
                      const { threadId: capturedThreadId, createdCaptures } = PhoneCaptureService.processIncomingMessage({
                        threadId: canonicalThreadId,
                        accountId: changed.account_id,
                        messageId: previewId,
                        content: previewContent,
                        messageTimestampMs: previewTimestamp
                      }, { database: db });
                      if (createdCaptures.length > 0) {
                        const globalPhoneAutomation = GlobalPhoneAutomationService.applyCaptures(capturedThreadId, createdCaptures, db);
                        if (globalPhoneAutomation.applied) {
                          console.log(`[PhoneCapture] Preview global automation applied status ${globalPhoneAutomation.settings.status_id} for ${capturedThreadId}`);
                        }
                        const phoneView = PhoneCaptureService.getContactPhoneView(capturedThreadId, db);
                        io.emit('PHONE_CAPTURED', {
                          thread_id: capturedThreadId,
                          captures: createdCaptures,
                          phone: phoneView.phone,
                          phone_source: phoneView.phone_source,
                          phone_captured_at: phoneView.phone_captured_at,
                          phone_capture: phoneView.phone_capture,
                          phone_candidates: phoneView.phone_candidates
                        });
                        const previewContactPatch = GlobalPhoneAutomationService.getContactStatusPatch(capturedThreadId, db);
                        io.emit('CONTACT_UPDATED', {
                          thread_id: capturedThreadId,
                          ...(previewContactPatch || {}),
                          ...(emailCapture.changed ? { email: emailCapture.savedEmail } : {})
                        });
                      } else if (emailCapture.changed) {
                        io.emit('CONTACT_UPDATED', {
                          thread_id: canonicalThreadId,
                          email: emailCapture.savedEmail
                        });
                      }
                      const campaignResponse = CampaignResponseStatsService.recordIncomingResponse({
                        messageId: previewRow.id,
                        threadId: canonicalThreadId,
                        accountId: changed.account_id,
                        observedAtMs: previewTimestamp
                      }, db);
                      if (campaignResponse) io.emit('CAMPAIGN_RESPONSE_UPDATED', {
                        ...campaignResponse,
                        thread_id: canonicalThreadId,
                        provisional: true,
                        phone_captured: createdCaptures.length > 0
                      });
                    }
                  }
                } else if (changed.row_fresh_new || changed.unread_flipped) {
                  const readState = db.prepare('SELECT is_unread, last_message, unread_manual FROM threads WHERE id = ?').get(String(canonicalThreadId));
                  const isUnreadNow = Number(readState?.is_unread) === 1;
                  const lastMsgMatches = cleanMessageText(readState?.last_message) === previewContent;
                  const allowBump = shouldBumpUnreadFromSidebar({
                    manual: readState?.unread_manual,
                    unreadFlipped: changed.unread_flipped,
                    isSystemNotice: changed.system_notice
                  });
                  if (allowBump && (isUnreadNow || !lastMsgMatches || changed.unread_flipped)) {
                    const bumpedAtIso = new Date().toISOString();
                    db.prepare('UPDATE threads SET last_activity = CURRENT_TIMESTAMP, is_unread = 1, unread_manual = 1 WHERE id = ?').run(String(canonicalThreadId));
                    io.emit('THREAD_UNREAD_CHANGED', { thread_id: String(canonicalThreadId), is_unread: 1, unread_manual: 1, last_activity: bumpedAtIso });
                    syncDebug('PREVIEW_BUMP_REPEAT', { thread: String(canonicalThreadId).substring(0, 24), content: sanitizeLog(previewContent, 40), status: sync_status || null });
                  } else if (!allowBump) {
                    syncDebug('UNREAD_GUARD_SKIP', { stage: 'PREVIEW_BUMP', thread: String(canonicalThreadId).substring(0, 24), content: sanitizeLog(previewContent, 40), manual: readState?.unread_manual });
                  }
                }

                if (rowIsNotStale) {
                  InboxSyncScheduler.enqueueThreadSync({
                    ...changed,
                    thread_id: canonicalThreadId,
                    reason: 'sidebar_incoming',
                    allow_navigation: true,
                    priority: 'high',
                    sync_mode: 'incremental'
                  });
                }
              } else if (!normalizedDupe && !/^[\s\u00b7\u2022.\-|•·]+$/.test(previewContent)) {
                // Tin mới đến khi app tắt hoặc >4 phút trước: chỉ xếp hàng 1 lần mỗi preview mới
                // để không tạo vòng lặp giật tab Messenger khi user đang nhắn tin.
                const catchupKey = `${changed.account_id}:${canonicalThreadId}`;
                const catchupSig = normalizedPreview || previewContent;
                if (!globalThis.__CRM_SIDEBAR_CATCHUP_SIG__) globalThis.__CRM_SIDEBAR_CATCHUP_SIG__ = new Map();
                if (globalThis.__CRM_SIDEBAR_CATCHUP_SIG__.get(catchupKey) !== catchupSig) {
                  globalThis.__CRM_SIDEBAR_CATCHUP_SIG__.set(catchupKey, catchupSig);
                  if (globalThis.__CRM_SIDEBAR_CATCHUP_SIG__.size > 1000) globalThis.__CRM_SIDEBAR_CATCHUP_SIG__.clear();
                  InboxSyncScheduler.enqueueThreadSync({
                    ...changed,
                    thread_id: canonicalThreadId,
                    reason: 'sidebar_catchup',
                    allow_navigation: true,
                    priority: 'normal',
                    sync_mode: 'incremental'
                  });
                }
              }
            }

            for (const t of threads) {
              const threadId = String(t.id || t.thread_id || '');
              if (!threadId) continue;
              const canonicalThreadId = resolveInternalThreadId(db, account_id, threadId, t.page_id || msg.data?.page_id || null);
              if (!canonicalThreadId) continue;
              const avatarData = t.avatar_base64 || t.avatar_url;
              if (avatarData) {
                saveAvatarFromBase64OrUrl(avatarData, canonicalThreadId).then(localFilename => {
                  if (localFilename) {
                    db.prepare('UPDATE contacts SET avatar_url = ? WHERE thread_id = ?').run(localFilename, canonicalThreadId);
                    io.emit('CONTACT_UPDATED', { thread_id: canonicalThreadId, avatar_url: localFilename });
                  }
                }).catch(() => {});
              }
            }
          }
          const allThreads = db.prepare(`
            SELECT t.*, c.phone, c.email, c.address, c.tags, c.lead_captured, c.avatar_url,
              c.status_id, ls.name AS status_name, ls.color AS status_color,
              r.due_at AS reminder_due_at, r.note AS reminder_note, r.status AS reminder_status,
              s.source_type, s.display_name AS source_name, s.status AS source_status,
              s.external_id AS source_external_id,
              CASE WHEN s.source_type = 'page_messenger' THEN s.external_id ELSE NULL END AS page_id,
              lm.max_ts AS last_msg_ts
            FROM threads t
            LEFT JOIN contacts c ON c.thread_id = t.id
            LEFT JOIN lead_statuses ls ON ls.id = c.status_id
            LEFT JOIN conversation_reminders r ON r.thread_id = t.id AND r.status = 'active'
            LEFT JOIN inbox_sources s ON s.id = t.source_id
            LEFT JOIN (
              SELECT thread_id, MAX(timestamp_ms) AS max_ts
              FROM messages WHERE timestamp_ms > 0 GROUP BY thread_id
            ) lm ON lm.thread_id = t.id
            WHERE t.account_id = ?
            ORDER BY CASE
              WHEN COALESCE(t.is_unread, 0) = 0 AND COALESCE(t.unread_manual, 0) != 1 AND COALESCE(lm.max_ts, 0) > 0 AND (COALESCE(CAST(strftime('%s', t.last_activity) AS INTEGER) * 1000, 0) - COALESCE(lm.max_ts, 0)) > 300000 THEN COALESCE(lm.max_ts, 0)
              ELSE MAX(COALESCE(lm.max_ts, 0), COALESCE(CAST(strftime('%s', t.last_activity) AS INTEGER) * 1000, 0))
            END DESC, t.id DESC
          `).all(account_id);
          ConversationRepository.attachRealActivity(allThreads, db);
          // Realtime jobs used to emit every stored conversation every 350ms.
          // That forced the entire chat view (including videos) to rerender
          // and visibly blink. Full/manual sync keeps the legacy full payload;
          // lightweight jobs emit only rows involved in this result.
          const syncedExternalIds = new Set((threads || []).map((thread) =>
            String(thread.external_thread_id || thread.thread_id || thread.id || '')
          ).filter(Boolean));
          const emittedThreads = isRealtimeSidebarHint
            ? allThreads.filter((thread) =>
                syncedExternalIds.has(String(thread.external_thread_id || thread.id || ''))
                || syncedExternalIds.has(String(thread.id || ''))
              )
            : allThreads;
          // Nhịp realtime_hint rỗng (0 hàng thay đổi) bỏ emit hoàn toàn -
          // tránh loadWaitingCount + setState cả danh sách mỗi 2s bên client.
          if (emittedThreads.length > 0 || !isRealtimeSidebarHint) {
            io.emit('THREADS_SYNCED', { account_id, threads: emittedThreads });
            console.log(`[WS] Đã emit THREADS_SYNCED lên frontend: ${emittedThreads.length} threads (full=${allThreads.length})`);
          }
          if (!isRealtimeSidebarHint && !msg.data?.page_id && ((Array.isArray(threads) && threads.length > 0) || sync_status === 'completed' || partial === false)) {
            const AccountService = ctx.AccountService || require('../../../services/AccountService');
            AccountService.markInitialPersonalSyncCompleted(account_id, db);
          }
          if (process.env.FB_CRM_DISABLE_INITIAL_SWEEP !== '1' && (partial !== true || Boolean(msg.data?.page_id))) {
            const { isAccountSyncPausedForPin } = require('../../../utils/accountPinGate');
            if (Boolean(msg.data?.page_id) || !isAccountSyncPausedForPin(account_id)) {
              InitialMessageSweepService.start(account_id);
            }
          }
          break;
        }
      default:
        return false;
    }
    return true;
  };
}

module.exports = { createSyncThreadsResultWsHandler };
