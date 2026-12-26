const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const mediaDownloader = require('../../../services/RobustMediaDownloader');
const { sanitizeLog, syncDebug } = require('../../../runtime/runtimeContext');

function createNewMessageReceivedWsHandler(ctx) {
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
  return async function handle(msg, ws) {
    switch (msg.type) {
        case 'NEW_MESSAGE_RECEIVED': {
          const m = msg.data;
          const threadId = String(m.thread_id || '');
          let realtimeMessageEmittedEarly = false;

          const t_server = Date.now();
          if (m?.telemetry?.t_dom) {
            m.telemetry.t_server = t_server;
            const dDomToSw = m.telemetry.t_sw ? (m.telemetry.t_sw - m.telemetry.t_dom) : 0;
            const dSwToSrv = m.telemetry.t_sw ? (t_server - m.telemetry.t_sw) : (t_server - m.telemetry.t_dom);
            console.log(`[TELEMETRY] ⚡ Latency for ${m.fb_message_id || 'msg'}: dom->sw=${dDomToSw}ms, sw->server=${dSwToSrv}ms, total=${t_server - m.telemetry.t_dom}ms`);
          }

          console.log(`[WS] 📩 Nhận NEW_MESSAGE_RECEIVED | Source: ${m.source || 'unknown'} | Thread: ${threadId} | FB Message ID: ${m.fb_message_id} | Content: "${sanitizeLog(m.content, 80)}"`);
          const { isBlacklistedThreadId } = require('../../../utils/threadGuard');
          if (!threadId || threadId === 'unknown_dom' || threadId.trim() === '' || isBlacklistedThreadId(threadId)) {
            console.warn(`[WS] ⚠️ Bỏ qua tin nhắn từ Thread ID không hợp lệ hoặc blacklist: "${threadId}"`);
            break;
          }
          const _rawSenderHeader = String(m.member_name || m.sender_name || '').trim();
          const _senderIsCallCard = /^(?:(?:missed|incoming|outgoing|unanswered|declined)\s+)?(?:audio|video|voice)\s+call\b|^(?:missed\s+call|call\s+ended|no\s+answer)$|^(?:đã\s+(?:nhỡ|bỏ\s*lỡ)\s+|bỏ\s*lỡ\s*)?cuộc\s*gọi/iu.test(_rawSenderHeader);
          if (_senderIsCallCard) {
            m.member_name = null;
            m.sender_name = null;
            m.media_type = 'call';
            m.content = normalizeCallRowContent(_rawSenderHeader);
          }
          const _rawContentLower = (m.content || '').toLowerCase();
          const isCallLog = _rawContentLower.includes('cuộc gọi') || _rawContentLower.includes('bỏ lỡ') || _rawContentLower.includes('đã nhỡ') || _rawContentLower.includes('nhỡ cuộc') || _rawContentLower.includes('chat video')
            || _rawContentLower.includes('audio call') || _rawContentLower.includes('video call') || _rawContentLower.includes('missed call')
            || _rawContentLower.includes('missed audio') || _rawContentLower.includes('missed video') || _rawContentLower.includes('call ended')
            || (m.media_type === 'call');
          if (isCallLog) {
            console.log(`[CALL_DEBUG] 📞 Backend nhận CALL LOG từ Extension: content="${sanitizeLog(m.content)}", thread=${threadId}, fb_id=${m.fb_message_id}, isCallLog=true`);
          }
          if (!threadId || threadId === 'unknown_dom') {
            console.warn(`[WS] ⚠️ Bỏ qua tin nhắn từ Thread ID không hợp lệ: "${threadId}"`);
            break;
          }
          const targetAccountId = m.account_id || ws.accountId || null;
          const canonicalThreadId = resolveInternalThreadId(db, targetAccountId, threadId, m.page_id || null);
          if (!canonicalThreadId) {
            console.warn(`[WS] Bỏ qua tin nhắn chưa ánh xạ được thread: raw=${threadId} account=${targetAccountId || 'unknown'}`);
          }
          // Preserve Facebook's raw id for diagnostics, but use the CRM's
          // canonical id throughout the existing persistence/UI pipeline.
          m.external_thread_id = m.external_thread_id || threadId;
          m.thread_id = canonicalThreadId || threadId;
          if (typeof m.media_url === 'string' && /^data:(?:image|video|audio)\//i.test(m.media_url)) {
            const savedDataPath = mediaDownloader.saveDataUrlMedia(m.thread_id, m.media_url, m.media_type || (m.media_url.startsWith('data:video/') ? 'video' : 'image'));
            if (savedDataPath) {
              m.local_media_path = savedDataPath;
              m.media_url = savedDataPath;
            }
          }

          // Mid rút gọn: DOM observer thỉnh thoảng chỉ lấy được PHẦN SỐ của
          // mid (7513512...925) thay vì dạng đầy đủ 100066...@msgr.7513...925.
          // Không ghép lại thì CÙNG một tin bị lưu 2 row với 2 "mid" khác
          // nhau: pending_client + echo, 1 bản còn bị lưu nhầm chiều incoming
          // (reproduce 2026-10-07 15:14-15:16). Map về mid đầy đủ đã có.
          if (canonicalThreadId && m.fb_message_id && /^[0-9]{10,25}$/.test(String(m.fb_message_id))) {
            const prefixedTwin = db.prepare(
              "SELECT fb_message_id FROM messages WHERE thread_id = ? AND fb_message_id LIKE '%.' || ? LIMIT 1"
            ).get(String(canonicalThreadId), String(m.fb_message_id));
            if (prefixedTwin?.fb_message_id) {
              console.log(`[WS] 🔗 Ghép mid rút gọn ${m.fb_message_id} về dạng đầy đủ đã có trong thread ${canonicalThreadId}`);
              m.fb_message_id = prefixedTwin.fb_message_id;
            }
          }

          if (isCallLog && m.content && m.fb_message_id) {
            const callThreadId = canonicalThreadId || m.thread_id;
            const threadAccRow = db.prepare('SELECT account_id FROM threads WHERE id = ?').get(callThreadId);
            const targetAccountIdForCall = m.account_id || ws.accountId || threadAccRow?.account_id || null;
            const normalizedCallContent = String(m.content || '').toLocaleLowerCase('vi-VN');
            const isExplicitMissedIncoming = /(?:nhỡ|bỏ lỡ|missed)/i.test(normalizedCallContent);
            const hasRawAvatarEvidence = m.direction_evidence === 'call_article_avatar'
              && (m.has_row_avatar === true || m.has_row_avatar === false);
            const callIsOutgoing = isExplicitMissedIncoming
              ? 0
              : hasRawAvatarEvidence
                ? (m.has_row_avatar ? 0 : 1)
                : ((m.is_outgoing === true || m.is_outgoing === 1) ? 1 : 0);
            ConversationRepository.upsertThread({
              id: callThreadId,
              account_id: targetAccountIdForCall,
              contact_name: m.contact_name || 'Khách hàng',
              last_message: m.content,
              is_unread: !callIsOutgoing
            });
            const stableCallId = m.fb_message_id;
            const callTimestamp = Number(m.timestamp_ms) || Date.parse(m.created_at || '') || Date.now();
            // History sync thường đã lưu đúng dòng cuộc gọi dưới mid thật
            // (media_type='text'). Fallback này cũng khớp dòng text cùng nội
            // dung (có thể kèm hậu tố " • N giây") để gộp thay vì tạo bong
            // bóng thứ hai; ưu tiên dòng mang mid thật.
            const existingCall = db.prepare('SELECT id FROM messages WHERE fb_message_id = ?').get(stableCallId)
              || db.prepare(`
                SELECT id FROM messages
                WHERE thread_id = ? AND media_type IN ('call', 'text')
                  AND (content = ? OR content LIKE ? || ' • %' OR ? LIKE content || ' • %')
                  AND ABS(COALESCE(NULLIF(timestamp_ms, 0), ?) - ?) <= 60000
                ORDER BY CASE WHEN fb_message_id LIKE 'mid.%' THEN 0 ELSE 1 END, id DESC LIMIT 1
              `).get(callThreadId, m.content, m.content, m.content, callTimestamp, callTimestamp);
            const callSenderId = m.sender_id || (callIsOutgoing ? String(targetAccountIdForCall || 'STAFF') : 'CONTACT');
            console.log(`[CALL_DEBUG] 🧵 callThreadId=${callThreadId} | m.thread_id=${m.thread_id} | canonicalThreadId=${canonicalThreadId} | callIsOutgoing=${callIsOutgoing}`);
            if (!existingCall) {
              const insertCall = db.prepare(`
                INSERT OR IGNORE INTO messages
                  (thread_id, fb_message_id, sender_id, content, media_type, is_outgoing, direction_status, timestamp_ms, timestamp_source, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(
                callThreadId, stableCallId,
                callSenderId,
                m.content, 'call', callIsOutgoing, 'confirmed',
                m.timestamp_ms || Date.now(),
                m.timestamp_source || 'realtime_fallback',
                m.created_at || new Date().toISOString()
              );
              if (insertCall.changes > 0) {
                console.log(`[CALL_DEBUG] ✅ Đã lưu call log vào DB: "${sanitizeLog(m.content)}" (id: ${stableCallId}) | thread: ${callThreadId} | is_outgoing: ${callIsOutgoing}`);
                const newMsg = db.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(stableCallId);
                if (newMsg) {
                  io.emit('NEW_MESSAGE', { ...newMsg, thread_id: callThreadId, account_id: targetAccountIdForCall });
                  io.emit('THREAD_MESSAGES_UPDATED', { thread_id: callThreadId, account_id: targetAccountIdForCall });
                }
              } else {
                // INSERT OR IGNORE bị ignore (trùng fb_message_id): patch media_type và is_outgoing nếu cần
                db.prepare(`UPDATE messages SET media_type = 'call', is_outgoing = ? WHERE fb_message_id = ?`).run(callIsOutgoing, stableCallId);
                const existingMsg = db.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(stableCallId);
                if (existingMsg) {
                  console.log(`[CALL_DEBUG] 🔄 Patch media_type='call' cho tin đã tồn tại: ${stableCallId}`);
                  io.emit('NEW_MESSAGE', { ...existingMsg, thread_id: callThreadId, account_id: targetAccountIdForCall });
                  io.emit('THREAD_MESSAGES_UPDATED', { thread_id: callThreadId, account_id: targetAccountIdForCall });
                }
              }
            } else {
              // existingCall tồn tại: patch media_type & is_outgoing rồi re-emit
              db.prepare(`UPDATE messages SET media_type = 'call', is_outgoing = ? WHERE id = ?`).run(callIsOutgoing, existingCall.id);
              const existingMsg = db.prepare('SELECT * FROM messages WHERE id = ?').get(existingCall.id);
              if (existingMsg) {
                console.log(`[CALL_DEBUG] 🔄 existingCall: patch + re-emit thread=${callThreadId}: ${stableCallId}`);
                io.emit('NEW_MESSAGE', { ...existingMsg, thread_id: callThreadId, account_id: targetAccountIdForCall });
                io.emit('THREAD_MESSAGES_UPDATED', { thread_id: callThreadId, account_id: targetAccountIdForCall });
              }
            }
            break;
          }


          let cleanedContent = cleanMessageText(m.content);
          const isDomObserverRow = m.source === 'dom_observer' || m.source === 'page_dom_observer';
          // Network interception is a fast path only. Facebook also returns
          // unrelated payload fragments with a `body` field; when those frames
          // have no actor or durable message id they look like an incoming
          // message and create the left-side ghost text after an operator send.
          // Let the DOM/history source handle such ambiguous frames instead.
          const isNetworkObserverRow = ['network_interceptor', 'websocket', 'mercury', 'network_xhr'].includes(String(m.source || ''));
          const networkMessageId = String(m.fb_message_id || '');
          const hasStableNetworkMessageId = networkMessageId.startsWith('mid.') || /(?:^|_)mid_/.test(networkMessageId);
          if (isNetworkObserverRow && (!m.sender_id || !hasStableNetworkMessageId)) {
            console.log(`[WS] Backend Guard: skip ambiguous network frame: source=${m.source} thread=${canonicalThreadId}`);
            break;
          }
          // A type alone is only a Messenger DOM shell. Treat media as real
          // only after its URL/path/attachment identity is available.
          const hasMediaPayload = !!(m.media_url || m.local_media_path || m.attachment_id);
          const isBareDomMediaShell = isDomObserverRow
            && String(m.fb_message_id || '').startsWith('dom_')
            && !hasMediaPayload
            && m.media_type && m.media_type !== 'text' && m.media_type !== 'call';
          if (isBareDomMediaShell) {
            console.log(`[WS] Backend Guard: skip unhydrated DOM media shell: ${sanitizeLog(cleanedContent, 60)}`);
            break;
          }

          // Before the junk/system-text guards below get a chance to drop this
          // event, check whether its RAW (pre-cleaning) text matches something
          // we ourselves are actively waiting to confirm in this exact thread.
          // cleanMessageText's final junk-pattern pass can null out a real
          // outgoing-confirmation scrape entirely (see the guard right below),
          // which used to leave an already-delivered send stuck at 'pending'
          // forever with zero trace, since the correlation logic further down
          // in this handler never got a chance to run once cleanedContent was
          // ''. Scoped tightly to that one failure mode - text-only DOM
          // observer events whose cleaning collapsed to nothing - so every
          // other event (the overwhelming majority) is unaffected.
          if (!hasMediaPayload && !cleanedContent && (m.source === 'dom_observer' || m.source === 'page_dom_observer')) {
            const rawContent = String(m.content || '').trim();
            if (rawContent) {
              const earlyInternalThreadId = canonicalThreadId;
              const pendingMatch = OutboundDomCorrelationService.matchPendingOutboundByRawContent(db, earlyInternalThreadId, rawContent);
              if (pendingMatch) {
                const confirmed = OutboundDomCorrelationService.confirmPendingOutbound(db, io, pendingMatch, {
                  fbMessageId: m.fb_message_id,
                  tsMs: m.timestamp_ms || 0,
                  tsSource: m.timestamp_source || 'unknown',
                  rawMessage: m
                });
                if (confirmed) {
                  console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_DOM_CORRELATED_EARLY', thread_id: String(earlyInternalThreadId), client_message_id: pendingMatch.client_message_id, at: new Date().toISOString() }));
                }
                break;
              }
            }
          }

          // Composer confirmations for attachment sends carry only the real
          // Facebook message id with EMPTY content - the file itself never
          // appears in the composer text. The junk guard below used to discard
          // that event, and with the DOM echo also suppressed during sync
          // windows the send got no confirmation at all: after 3 minutes the
          // attachment watchdog marked it failed and DELETED the CRM's own
          // bubble (reproduced 2026-09-30 - image + video sent from the
          // composer vanished minutes later, attachments stuck at
          // CONFIRMATION_TIMEOUT).
          if (m.source === 'composer_confirmation' && m.fb_message_id && !hasMediaPayload && !cleanedContent) {
            const composerMediaKind = (m.media_type && m.media_type !== 'text')
              ? (String(m.media_type).startsWith('video') ? 'video' : (String(m.media_type) === 'file' ? 'file' : 'image'))
              : 'any';
            const richComposerConfirm = OutboundConfirmationService.confirmObservation({
              threadId: canonicalThreadId,
              fbMessageId: m.fb_message_id,
              isOutgoing: true,
              mediaType: composerMediaKind === 'any' ? 'image' : composerMediaKind,
              content: '',
              observedAt: Number(m.timestamp_ms) || Date.now(),
              confirmationSource: 'personal_dom'
            }, { database: db });
            if (richComposerConfirm.matched) {
              const updatedMessage = db.prepare('SELECT * FROM messages WHERE id = ?').get(richComposerConfirm.message_id);
              io.emit('MESSAGE_SENT', { thread_id: canonicalThreadId, client_message_id: richComposerConfirm.client_message_id, fb_message_id: richComposerConfirm.fb_message_id, status: 'sent' });
              if (updatedMessage) {
                io.emit('NEW_MESSAGE', withAttachmentAccessUrl({ ...updatedMessage, client_message_id: richComposerConfirm.client_message_id, status: 'sent' }));
              }
              console.log('[OUTBOUND_TRACE]', JSON.stringify({
                stage: 'BACKEND_COMPOSER_MEDIA_CONFIRMED',
                thread_id: String(canonicalThreadId),
                client_message_id: richComposerConfirm.client_message_id,
                fb_message_id: String(m.fb_message_id),
                at: new Date().toISOString()
              }));
              break;
            }
            const pendingMedia = OutboundDomCorrelationService.matchPendingImageOutbound(
              db,
              canonicalThreadId,
              composerMediaKind,
              Number(m.timestamp_ms) || 0,
              m.fb_message_id
            );
            if (pendingMedia) {
              const confirmed = OutboundDomCorrelationService.confirmPendingOutbound(db, io, pendingMedia, {
                fbMessageId: m.fb_message_id,
                tsMs: m.timestamp_ms || 0,
                tsSource: m.timestamp_source || 'composer',
                rawMessage: m
              });
              console.log('[OUTBOUND_TRACE]', JSON.stringify({
                stage: confirmed ? 'BACKEND_COMPOSER_MEDIA_CONFIRMED' : 'BACKEND_COMPOSER_MEDIA_CONFIRM_CONFLICT',
                thread_id: String(canonicalThreadId),
                client_message_id: pendingMedia.client_message_id,
                fb_message_id: String(m.fb_message_id),
                at: new Date().toISOString()
              }));
            }
            break;
          }

          // Meta Page can inject this lead-activity notice repeatedly while a
          // thread reloads. It is never customer content, even when it arrives
          // without an FB message id, so reject it before persistence/capture.
// DOM rows often expose the sender heading as a standalone text node.
          // It is metadata, not a customer message; reject it before persistence.
          const knownContactName = db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(canonicalThreadId)?.contact_name || '';
          const observedPersonLabels = [m.sender_name, m.contact_name, knownContactName]
            .map((value) => String(value || '').trim())
            .filter(Boolean);
          if (hasMediaPayload && cleanedContent) {
            const normCap = String(cleanedContent).trim().toLocaleLowerCase('vi-VN');
            const mediaLabels = [...observedPersonLabels, m.member_name, 'Tôi', 'Bạn', 'You', 'Bệnh viện'];
            if (mediaLabels.some((label) => normCap === String(label || '').trim().toLocaleLowerCase('vi-VN'))) {
              cleanedContent = '';
            }
          }
          const normalizedObservedContent = String(cleanedContent || '').trim().toLocaleLowerCase('vi-VN');
          const senderLabelOnly = !hasMediaPayload
            && isDomObserverRow
            && normalizedObservedContent
            && observedPersonLabels.some((label) => normalizedObservedContent === label.toLocaleLowerCase('vi-VN'));
          if (senderLabelOnly) {
            console.log(`[WS] Backend Guard: bỏ qua tên người gửi bị parse thành nội dung: "${sanitizeLog(cleanedContent, 60)}"`);
            break;
          }
          if (!hasMediaPayload && isKnownPageSystemNotice(cleanedContent)) {
            console.log(`[WS] ℹ️ Backend Guard: Bỏ qua thông báo hệ thống Meta lặp lại từ thread ${threadId}`);
            break;
          }
          if (!hasMediaPayload && (!cleanedContent || isSystemOrMetadataText(cleanedContent))) {
            console.log(`[WS] ℹ️ Backend Guard: Bỏ qua tin nhắn rác/hệ thống: "${sanitizeLog(m.content, 40)}" từ thread ${threadId}`);
            break;
          }

          // Chặn nhân đôi khi mở thread: MutationObserver đọc lại bubble CŨ
          // trong đợt hydrate đầu trước khi React gắn data-message-id -> id rơi
          // về dom_ (hash nội dung), UNIQUE(fb_message_id) không khớp row mid
          // thật đã có -> text cũ thành "tin mới" (timestamp=giờ mở app + flip
          // unread - reproduce 2026-10-07 "Khi nào bạn muốn ăn" x2). Bubble
          // forward trong window 8s sau attach mang initial_burst=true (đường
          // reconcile đã chặn sẵn bằng native-id từ trước). Tin khách thật
          // đến ngoài window này, hoặc có mid thật/media, không bị đụng tới.
          // MIỄN TRỪ emoji-thuần: khách/operator nhắn lặp 👍 liên tục là chuyện
          // bình thường, không được drop (reproduce 2026-10-07 14:06 - mất 3
          // like vì trùng 👍 đã có); trùng lặp mid thật vẫn chặn ở UNIQUE.
          if (
            !hasMediaPayload
            && m.initial_burst === true
            && m.is_outgoing !== true && m.is_outgoing !== 1
            && String(m.fb_message_id || '').startsWith('dom_')
            && cleanedContent
            && !/^(?=[\s\S]*\p{Extended_Pictographic})[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(cleanedContent)
          ) {
            const nativeTwin = db.prepare(`
              SELECT id FROM messages
              WHERE thread_id = ? AND is_outgoing = 0
                AND COALESCE(content, '') = COALESCE(?, '')
                AND fb_message_id NOT LIKE 'dom_%'
                AND fb_message_id NOT LIKE 'sidebar_preview_%'
              LIMIT 1
            `).get(canonicalThreadId, cleanedContent);
            if (nativeTwin) {
              console.log(`[WS] 🛡️ Bỏ quan sát lại bubble cũ khi mở thread (id dom_ trùng text đã có mid thật #${nativeTwin.id}): thread=${canonicalThreadId} content="${sanitizeLog(cleanedContent, 60)}"`);
              break;
            }
          }

          // Nếu raw content chứa chuỗi quá lớn (scrap rộng), reject ở backend
          if ((m.content || '').split('\n').length > 8 && isSystemOrMetadataText(m.content)) {
            console.log(`[WS] ℹ️ Backend Guard: Bỏ qua cụm text scrap rộng từ thread ${threadId}`);
            break;
          }

          m.content = cleanedContent;

          // 3. Fix backend fallback is_outgoing
          let finalIsOutgoing = 0;
          let threadAccountId = targetAccountId;

          // Lấy account_id của thread nếu có
          const existingThreadForAcct = db.prepare('SELECT account_id FROM threads WHERE id=?').get(threadId);
          if (existingThreadForAcct && existingThreadForAcct.account_id) {
            threadAccountId = existingThreadForAcct.account_id;
          }

          if (m.is_outgoing === true || m.is_outgoing === 1) {
            finalIsOutgoing = 1;
          } else if (m.sender_name === 'Bạn' || m.sender_name === 'BÃ¡ÂºÂ¡n') {
            finalIsOutgoing = 1;
          } else if (m.sender_id && targetAccountId && String(m.sender_id) === String(targetAccountId)) {
            finalIsOutgoing = 1;
          } else if (m.sender_id && threadAccountId && String(m.sender_id) === String(threadAccountId)) {
            finalIsOutgoing = 1;
          }
          // 2. Bổ sung log backend
          console.log(`[WS] 🔍 Debug Outgoing | Thread: ${threadId} | Source: ${m.source} | account_id: ${targetAccountId} | thread_account_id: ${threadAccountId} | sender_id: ${m.sender_id} | sender_name: ${m.sender_name} | raw is_outgoing: ${m.is_outgoing} | final is_outgoing: ${finalIsOutgoing}`);

          const isPageDomObservation = m.source === 'page_dom_observer';
          // Composer confirmations are the authoritative Facebook echo for a
          // CRM attachment send. Correlate them just like existing DOM echoes
          // instead of persisting a second image/video bubble.
          const isTrustedOutgoingObservation = m.source === 'dom_observer'
            || m.source === 'page_dom_observer'
            || m.source === 'composer_confirmation'
            || m.source === 'dom_video_hydration';
          const hasBooleanDirection = m.is_outgoing === true || m.is_outgoing === false
            || m.is_outgoing === 1 || m.is_outgoing === 0;
          // New Page events must carry an explicit high-confidence direction.
          // Older payloads and unknown geometry remain pending for safety.
          let directionStatus = isPageDomObservation
            && !(m.direction_status === 'confirmed' && m.direction_confidence === 'high' && hasBooleanDirection)
            ? 'pending'
            : 'confirmed';
          if (directionStatus === 'pending') finalIsOutgoing = 0;

          // Outgoing "yếu chứng" từ dom_observer realtime: không phải tin CRM
          // tự gửi (không có client_message_id) và chưa có giờ tin cậy (label
          // chưa hydrate / realtime_fallback). FB đổi format nhãn (2026-11-03)
          // khiến claim outgoing này có thể là tin KHÁCH. Giữ finalIsOutgoing=1
          // (UX như cũ) nhưng đánh dấu pending để reconcile 2-strike tự sửa
          // khi scan sau đọc đúng nhãn, thay vì khoá chiều confirmed vĩnh viễn.
          const weakOutgoingDomClaim = finalIsOutgoing === 1
            && m.source === 'dom_observer'
            && !m.client_message_id
            && (!(Number(m.timestamp_ms) > 0) || String(m.timestamp_source || '') === 'realtime_fallback');
          if (weakOutgoingDomClaim) directionStatus = 'pending';

          // Outbound media echo correlation guard:
          // During video/image upload/transcode, Facebook renders the media before
          // attaching the "Bạn đã gửi" label, causing DOM observers to report it as incoming.
          const isMediaObservation = !!(m.media_url || (m.media_type && m.media_type !== 'text') || hasMessageMediaPayload(m));
          const hasDecisiveIncomingEvidence = m.direction_evidence === 'label_name' || m.direction_evidence === 'avatar';
          const ambiguousDirectionEcho = (!m.sender_id
            || String(m.sender_id) === String(threadAccountId || targetAccountId || ''))
            && !hasDecisiveIncomingEvidence;

          if (finalIsOutgoing === 0 && isMediaObservation && ambiguousDirectionEcho && (m.source === 'dom_observer' || m.source === 'dom_history_sync' || m.source === 'page_dom_observer' || m.source === 'network_observer')) {
            const observedMediaKind = (m.media_type && m.media_type !== 'text')
              ? (String(m.media_type).startsWith('video') ? 'video' : 'image')
              : (m.media_url ? 'image' : 'any');

            // NEW: Check if the same media_url is already stored as outgoing in this thread.
            // A wide video's geometry often reads as incoming, but if we already own that
            // exact CDN URL as a sent item, this is our own echo — never create a duplicate.
            if (m.media_url) {
              const obsBareSfForUrl = OutboundDomCorrelationService.bareSnowflakePart(m.fb_message_id);
              const sameUrlOutgoing = db.prepare(`
                SELECT id, fb_message_id FROM messages
                WHERE thread_id = ? AND is_outgoing = 1
                  AND (media_url = ? OR (? IS NOT NULL AND local_media_path = ?))
                  AND (media_type IS NOT NULL AND media_type != 'text')
                ORDER BY id DESC
                LIMIT 1
              `).get(canonicalThreadId, m.media_url, m.local_media_path || null, m.local_media_path || null);
              if (sameUrlOutgoing) {
                const storedBareSf = OutboundDomCorrelationService.bareSnowflakePart(sameUrlOutgoing.fb_message_id);
                const isDifferentConfirmedMid = Boolean(
                  m.fb_message_id
                  && sameUrlOutgoing.fb_message_id
                  && !String(sameUrlOutgoing.fb_message_id).startsWith('pending_')
                  && !String(sameUrlOutgoing.fb_message_id).startsWith('dom_')
                  && ((obsBareSfForUrl && storedBareSf && obsBareSfForUrl !== storedBareSf)
                    || (!obsBareSfForUrl && String(m.fb_message_id) !== String(sameUrlOutgoing.fb_message_id)))
                );
                if (!isDifferentConfirmedMid) {
                  console.log(`[WS] 🛡️ Blocked duplicate incoming media: same media_url already stored as outgoing #${sameUrlOutgoing.id} in thread ${canonicalThreadId}`);
                  finalIsOutgoing = 1;
                  directionStatus = 'confirmed';
                }
              }
            }

            if (finalIsOutgoing === 0) {
              const matchingPendingMedia = OutboundDomCorrelationService.matchPendingImageOutbound(
                db, canonicalThreadId, observedMediaKind, Number(m.timestamp_ms) || 0, m.fb_message_id
              );
              if (matchingPendingMedia) {
                console.log(`[WS] 🎯 Correlating ambiguous incoming media observation with pending outbound media #${matchingPendingMedia.id} (${matchingPendingMedia.client_message_id}) in thread ${canonicalThreadId}`);
                finalIsOutgoing = 1;
                directionStatus = 'confirmed';
              } else {
                const obsSfTs = ConversationRepository.extractSnowflakeTimestampMs(m.fb_message_id);
                const obsBareSf = OutboundDomCorrelationService.bareSnowflakePart(m.fb_message_id);
                const mediaTypeClause = observedMediaKind === 'any'
                  ? ''
                  : "AND LOWER(COALESCE(media_type, '')) = ?";
                const params = observedMediaKind === 'any'
                  ? [canonicalThreadId]
                  : [canonicalThreadId, observedMediaKind];
                const recentSentMedia = db.prepare(`
                  SELECT id, fb_message_id, client_message_id, created_at, timestamp_ms
                  FROM messages
                  WHERE thread_id = ? AND is_outgoing = 1
                    AND (attachment_id IS NOT NULL OR (media_type IS NOT NULL AND media_type != 'text'))
                    AND datetime(created_at) >= datetime('now', '-60 seconds')
                    ${mediaTypeClause}
                  ORDER BY id DESC LIMIT 1
                `).get(...params);
                if (recentSentMedia) {
                  const recentFbId = String(recentSentMedia.fb_message_id || '');
                  const recentBareSf = OutboundDomCorrelationService.bareSnowflakePart(recentFbId);
                  const recentHasConfirmedNativeId = Boolean(
                    recentFbId
                    && !recentFbId.startsWith('pending_')
                    && !recentFbId.startsWith('dom_')
                  );
                  const matchesSameMessage = obsBareSf && recentBareSf
                    ? obsBareSf === recentBareSf
                    : (!recentHasConfirmedNativeId);
                  const recentCreatedMs = OutboundDomCorrelationService.parseUtcTimestampMs(recentSentMedia.created_at)
                    || Number(recentSentMedia.timestamp_ms)
                    || 0;
                  const passesCausalTime = !(obsSfTs > 0 && recentCreatedMs > 0 && obsSfTs < recentCreatedMs - 5000);
                  if (matchesSameMessage && passesCausalTime) {
                    console.log(`[WS] 🎯 Correlating ambiguous incoming media observation with recently sent outbound media #${recentSentMedia.id} in thread ${canonicalThreadId}`);
                    finalIsOutgoing = 1;
                    directionStatus = 'confirmed';
                  }
                }
              }
            }
          }

          const isOutgoing = finalIsOutgoing;
          const isConfirmedIncoming = directionStatus === 'confirmed' && !isOutgoing;

          // Echo của tin CRM gửi qua composer thỉnh thoảng quay về SAI CHIỀU
          // (incoming) với mid dạng trần hoặc nội dung là nhãn trợ năng
          // ("Enter, Message sent 15:15 by Khang: ảo vậy"). Nếu khớp một row
          // pending CHƯA được promote trong 2 phút (FIFO) thì gắn mid vào row
          // gốc - đúng vị trí gửi, đúng chiều - thay vì tạo bubble thứ hai
          // sai chiều/sai vị trí (reproduce 2026-10-07 15:14-15:15).
          if ((isDomObserverRow || isNetworkObserverRow) && isConfirmedIncoming
            && m.fb_message_id && !String(m.fb_message_id).startsWith('pending_')) {
            let echoContent = String(m.content || '').trim();
            const echoLabelMatch = echoContent.match(/^Enter,\s*Message sent \d{1,2}:\d{2}\s+by\s+[^:]*:\s*(.*)$/i);
            if (echoLabelMatch) echoContent = echoLabelMatch[1].trim();
            if (echoContent) {
              const pendingRow = db.prepare(`
                SELECT id FROM messages
                WHERE thread_id = ? AND is_outgoing = 1
                  AND fb_message_id LIKE 'pending_client_%'
                  AND created_at >= datetime('now', '-2 minutes')
                  AND COALESCE(content, '') = ?
                ORDER BY id ASC LIMIT 1
              `).get(String(canonicalThreadId), echoContent);
              if (pendingRow) {
                db.prepare('UPDATE messages SET fb_message_id = ? WHERE id = ?')
                  .run(String(m.fb_message_id), pendingRow.id);
                console.log(`[WS] 🔗 Ghép echo ${m.fb_message_id} vào row pending #${pendingRow.id} (đúng vị trí gửi) - thread ${canonicalThreadId}`);
                io.emit('MESSAGE_UPDATED', { thread_id: String(canonicalThreadId), id: String(pendingRow.id) }).catch?.(() => {});
                break;
              }
            }
          }

          // A network/DOM observation with a conflicting incoming direction is
          // not authoritative for an operator send. The stored CRM outbound
          // row is authoritative, so discard the echo before it can become a
          // second left-side text bubble.
          if ((isDomObserverRow || isNetworkObserverRow) && isConfirmedIncoming
            && ambiguousDirectionEcho
            && isRecentOutgoingTextEcho(canonicalThreadId, m, db)) {
            console.log(`[WS] Backend Guard: skip CRM outbound text echo parsed as incoming: source=${m.source} thread=${canonicalThreadId} content="${sanitizeLog(m.content, 60)}"`);
            break;
          }

          // Startup/sync replay suppression only applies to the personal-messenger
          // dom_observer, which replays confirmations of messages the CRM itself
          // just sent. page_dom_observer passively scrapes Business Suite's
          // existing history and never has a corresponding pending row to match
          // against, so this gate would (and did) drop every real outgoing Page
          // message discovered during the ~8s window right after any reconnect.
          if (m.source === 'dom_observer' && isOutgoing) {
            const hasRecentPending = db.prepare(`
              SELECT id FROM messages
              WHERE thread_id = ? AND is_outgoing = 1 AND delivery_status = 'pending'
                AND datetime(created_at) >= datetime('now', '-10 seconds')
              LIMIT 1
            `).get(canonicalThreadId);
            const suppressUntil = domReplaySuppressUntil.get(targetAccountId) || 0;
            if (!hasRecentPending && Date.now() < suppressUntil) {
              console.log(`[WS] ℹ️ Suppress outgoing DOM replay during startup/sync window: thread=${threadId} content="${sanitizeLog(m.content, 40)}"`);
              console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_DOM_REPLAY_SUPPRESSED', thread_id: String(threadId), at: new Date().toISOString() }));
              break;
            }
          }

          // Tải media về local nếu tin mới có đính kèm
          // Persist/emit remote media immediately. Local hydration is queued
          // after the row exists so a slow video cannot block later messages.

          // FIX FOREIGN KEY: Đảm bảo thread tồn tại/được upsert TRƯỚC KHI insert message.
          // FIX FOREIGN KEY: Đảm bảo thread tồn tại TRƯỚC KHI insert message.
          // Không cập nhật last_message hay is_unread ở đây vì m có thể là tin cũ
          // được quét lại từ đầu viewport hoặc phantom __bubble_1 sẽ bị chặn ở dưới.
          ConversationRepository.upsertThread({
            id: m.thread_id,
            account_id: targetAccountId,
            contact_name: m.contact_name || 'Khách hàng',
            last_message: null,
            is_unread: undefined
          });

          // Auto-register Page source & rebind thread khi đến từ Business Suite
          if (m.source === 'page_dom_observer' && m.page_id) {
            try {
              const updatedSource = InboxSourceService.ensurePageSource({
                pageId: String(m.page_id),
                accountId: targetAccountId,
                threadId: m.thread_id,
                pageName: m.page_name || null
              }, db);
              if (updatedSource && m.page_name && updatedSource.display_name === m.page_name) {
                io.emit('INBOX_SOURCE_UPDATED', updatedSource);
                io.emit('THREAD_LIST_UPDATED');
              }
            } catch (pageSourceErr) {
              console.warn('[PAGE_SOURCE] Lỗi auto-register page source:', pageSourceErr.message);
            }
          }

          let tsMs = Number(m.timestamp_ms) || 0;
          let tsSource = m.timestamp_source || 'unknown';
          const sfTs = ConversationRepository.extractSnowflakeTimestampMs(m.fb_message_id);
          if (sfTs > 0 && (tsMs <= 0 || ['realtime_fallback', 'facebook_label', 'dom_clock_order', 'dom_order', 'unknown', 'sync'].includes(tsSource))) {
            tsMs = sfTs;
            tsSource = 'facebook_payload';
            m.timestamp_ms = sfTs;
            m.timestamp_source = 'facebook_payload';
            m.created_at = new Date(sfTs).toISOString();
          }
          // Giữ đúng THỨ TỰ ĐẾN cho tin realtime: timestamp parse từ nhãn phút
          // ('14:20' -> 14:20:00) luôn lùi về đầu phút, nên tin khách đến SAU
          // tin operator 25 giây lại mang ts SỚM HƠN và bị sort nhầm lên trước
          // (reproduce 2026-10-07 14:20: like operator 14:20:20 bị chìm dưới
          // các like khách đến sau). Nếu ts nhỏ hơn max ts hiện có của thread
          // và lệch với hiện tại dưới 15 phút -> đẩy lên maxTs + 1. Không đụng
          // replay lịch sử cũ (tin legacy > 15 phút giữ nguyên ts thật).
          if (tsMs > 0) {
            const newestRow = db.prepare('SELECT MAX(timestamp_ms) AS maxTs FROM messages WHERE thread_id = ?').get(canonicalThreadId);
            const newestTs = Number(newestRow?.maxTs || 0);
            // Chỉ đẩy khi tin nằm CÙNG PHÚT với ts mới nhất: bump toàn cục cũ
            // nuốt cả tin catch-up đến trễ (nhãn '09:26' thật nhưng vào DB sau
            // tin '09:31'), phá phút thật khiến normalizeMessageSequence sort
            // theo thứ tự ingest của đợt burst -> sai vị trí (reproduce
            // 2026-10-15 09:30 thread Hai Anh: lộn/1 năm/Nói chung chen giữa
            // ukii a và bubble reply). Khác phút = tin cũ hơn thật, giữ nguyên
            // nhãn phút để minute-sort xếp đúng chỗ.
            const sameMinute = newestTs > 0
              && Math.floor(newestTs / 60000) === Math.floor(tsMs / 60000);
            if (newestTs > tsMs && sameMinute && (Date.now() - tsMs) < 15 * 60 * 1000) {
              tsMs = newestTs + 1;
              m.created_at = new Date(tsMs).toISOString();
            }
          }
          const createdAt = (m.created_at && !isNaN(Date.parse(m.created_at))) ? m.created_at : new Date().toISOString();

          // H1 (2026-11-09): hội thoại NHÓM — nhãn tên thành viên phía trên
          // bong bóng bị parser DOM nhặt thành tin riêng (content trùng tên,
          // member_name rỗng). Chặn trước mọi guard phía dưới để row rác không
          // tham gia pending-correlation lẫn INSERT. Tin thật của thành viên
          // luôn mang member_name nên không dính gate.
          const gateMemberNames = ConversationRepository.getGroupMemberNameSet(m.thread_id, db);
          if (gateMemberNames
            && ConversationRepository.isGroupSenderNameLabelRow({
              content: m.content,
              memberName: m.member_name,
              isOutgoing,
              mediaType: m.media_type,
              mediaUrl: m.media_url,
              clientMessageId: m.client_message_id,
              sentByAgent: m.sent_by_agent,
              memberNames: gateMemberNames
            })) {
            syncDebug('WS_SKIP_GROUP_NAME_LABEL', {
              thread: m.thread_id,
              content: sanitizeLog(m.content, 40),
              outgoing: isOutgoing ? 1 : 0
            });
            break;
          }

          const safeSenderId = m.sender_id || (isOutgoing ? String(targetAccountId) : 'CONTACT');
          // Messenger exposes a caption/base id and an `id_media` companion
          // for one logical image. Fold the media record into the base row.
          const mergedMediaCompanion = OutboundDomCorrelationService.mergeMediaCompanion(
            db, canonicalThreadId, m, isOutgoing
          );
          if (mergedMediaCompanion) {
            io.emit('NEW_MESSAGE', withAttachmentAccessUrl({
              ...mergedMediaCompanion,
              thread_id: canonicalThreadId,
              account_id: targetAccountId,
              status: mergedMediaCompanion.delivery_status || 'sent'
            }));
            break;
          }
          // Composer fallback không có official GraphQL ID; ghép confirmation DOM
          // vào bản pending gần nhất cùng thread/nội dung thay vì tạo bubble thứ hai.
          if (isOutgoing && isTrustedOutgoingObservation && (m.content || m.media_url || (m.media_type && m.media_type !== 'text'))) {
            console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_DOM_OUTGOING_RECEIVED', thread_id: String(threadId), fb_message_id: m.fb_message_id || null, at: new Date().toISOString() }));
            let skipPendingCorrelation = false;
            // Fix: Tránh crash UNIQUE constraint khi DOM observer gửi lại tin nhắn cũ có trùng content
            if (m.fb_message_id) {
               const existingFbId = db.prepare('SELECT id, is_outgoing, delivery_status FROM messages WHERE fb_message_id = ?').get(m.fb_message_id);
               if (existingFbId && existingFbId.is_outgoing === 1 && existingFbId.delivery_status === 'sent') {
                   console.log(`[WS] DOM observer sent an already known confirmed fb_message_id (${m.fb_message_id}). Bỏ qua event để tránh ghi đè pending.`);
                   // Do not skip yet: a replay of an already-persisted media
                   // id may still be the confirmation for a pending CRM upload.
               }
            }

            if (!skipPendingCorrelation) {
              // Rich-message sends (image/file, tracked via outbound_attempts)
              // are invisible to the legacy pending lookup below - it only
              // knows the messages table. Try the dedicated confirmation
              // service first; it's a safe no-op (NO_CANDIDATE) for every
              // plain-text send, since those never create an outbound_attempts
              // row, so this can never double-fire against the legacy path.
              const internalThreadId = canonicalThreadId;
              const richConfirmation = OutboundConfirmationService.confirmObservation({
                threadId: internalThreadId,
                fbMessageId: m.fb_message_id,
                isOutgoing: true,
                mediaType: m.media_type || 'text',
                content: m.content,
                observedAt: tsMs || Number(m.timestamp_ms) || Date.parse(m.created_at || '') || Date.now(),
                confirmationSource: m.source === 'page_dom_observer' ? 'page_dom' : 'personal_dom'
              }, { database: db });

              if (richConfirmation.matched) {
                const updatedMessage = db.prepare('SELECT * FROM messages WHERE id = ?').get(richConfirmation.message_id);
                io.emit('MESSAGE_SENT', { thread_id: internalThreadId, client_message_id: richConfirmation.client_message_id, fb_message_id: richConfirmation.fb_message_id, status: 'sent' });
                io.emit('NEW_MESSAGE', withAttachmentAccessUrl({ ...updatedMessage, client_message_id: richConfirmation.client_message_id, status: 'sent' }));
                console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_RICH_CONFIRMED', thread_id: String(internalThreadId), client_message_id: richConfirmation.client_message_id, fb_message_id: richConfirmation.fb_message_id, at: new Date().toISOString() }));
                break;
              }

              // Rich recovery had first chance above. If this official id is
              // still already present (exact or same bare Snowflake ID in thread),
              // it is now a true duplicate and must not fall through to another insert.
              if (m.fb_message_id) {
                const bareSf = OutboundDomCorrelationService.bareSnowflakePart(m.fb_message_id);
                const existingFbId = db.prepare(`
                  SELECT id, fb_message_id, client_message_id, attachment_id, media_url, local_media_path, is_outgoing, delivery_status, direction_status
                  FROM messages
                  WHERE fb_message_id = ?
                     OR (? IS NOT NULL AND thread_id = ? AND is_outgoing = 1 AND (fb_message_id = ? OR fb_message_id LIKE '%@msgr.' || ?))
                  ORDER BY id DESC LIMIT 1
                `).get(m.fb_message_id, bareSf, canonicalThreadId, bareSf, bareSf);
                const needsBlobHydrationPassThrough = Boolean(
                  existingFbId
                  && m.source === 'dom_video_hydration'
                  && m.media_url
                  && !existingFbId.attachment_id
                  && !existingFbId.media_url
                  && !existingFbId.local_media_path
                );
                if (existingFbId && existingFbId.is_outgoing === 1 && existingFbId.delivery_status === 'sent' && !needsBlobHydrationPassThrough) {
                  const shouldUpgradeId = String(m.fb_message_id).includes('@msgr.') && !String(existingFbId.fb_message_id || '').includes('@msgr.');
                  if (shouldUpgradeId) {
                    db.prepare('UPDATE OR IGNORE messages SET fb_message_id = ?, direction_status = ? WHERE id = ?')
                      .run(m.fb_message_id, 'confirmed', existingFbId.id);
                  } else if (existingFbId.direction_status === 'pending') {
                    db.prepare("UPDATE messages SET direction_status = 'confirmed' WHERE id = ? AND direction_status = 'pending'").run(existingFbId.id);
                  }
                  if (shouldUpgradeId || existingFbId.direction_status === 'pending') {
                    const confirmedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(existingFbId.id);
                    if (confirmedRow) {
                      OutboundDomCorrelationService.markAttemptAndQueueSent(
                        db,
                        confirmedRow,
                        confirmedRow.fb_message_id || m.fb_message_id,
                        m.source,
                        tsMs
                      );
                    }
                    if (confirmedRow?.client_message_id) {
                      io.emit('MESSAGE_SENT', {
                        thread_id: canonicalThreadId,
                        client_message_id: confirmedRow.client_message_id,
                        fb_message_id: confirmedRow.fb_message_id,
                        status: 'sent'
                      });
                    }
                    io.emit('NEW_MESSAGE', withAttachmentAccessUrl({
                      ...confirmedRow,
                      thread_id: canonicalThreadId,
                      account_id: targetAccountId,
                      is_outgoing: true,
                      direction_status: 'confirmed',
                      status: confirmedRow.delivery_status || 'sent'
                    }));
                    console.log(`[WS] ✅ Đồng bộ/nâng cấp row outgoing ${existingFbId.id} (${existingFbId.fb_message_id} -> ${m.fb_message_id}).`);
                  } else {
                    console.log(`[WS] Known confirmed fb_message_id (${m.fb_message_id}); pending recovery found no candidate.`);
                  }
                  break;
                }
              }

              const isMediaConfirmation = OutboundDomCorrelationService.isMediaConfirmationEvent(m);
              const observedMediaKind = (m.media_type && m.media_type !== 'text')
                ? (String(m.media_type).startsWith('video') ? 'video' : 'image')
                : (m.media_url ? 'image' : 'any');

              let pending = isMediaConfirmation
                ? OutboundDomCorrelationService.matchPendingImageOutbound(db, internalThreadId, observedMediaKind, tsMs, m.fb_message_id)
                : db.prepare(`
                    SELECT outbound.id, outbound.client_message_id, outbound.thread_id, outbound.attachment_id, outbound.media_type FROM messages outbound
                    LEFT JOIN outbound_attempts attempt ON outbound.latest_attempt_id = attempt.id
                    LEFT JOIN message_queue queued ON (
                      outbound.client_message_id = 'queue_' || queued.id
                      OR attempt.id = queued.outbound_attempt_id
                    )
                    WHERE outbound.thread_id = ? AND outbound.content = ? AND outbound.is_outgoing = 1
                      AND (
                        outbound.delivery_status = 'pending'
                        OR outbound.fb_message_id LIKE 'pending_%'
                        OR (outbound.fb_message_id GLOB '[0-9]*' AND outbound.fb_message_id NOT LIKE '%@msgr.%')
                      )
                      AND datetime(outbound.created_at) >= datetime('now', '-120 seconds')
                      AND outbound.attachment_id IS NULL AND (outbound.media_type IS NULL OR outbound.media_type = 'text')
                      AND (queued.id IS NULL OR (queued.attachment_id IS NULL AND queued.manifest_id IS NULL))
                    ORDER BY outbound.id ASC LIMIT 1
                  `).get(internalThreadId, m.content);

              if (pending) {
                const confirmed = OutboundDomCorrelationService.confirmPendingOutbound(db, io, pending, {
                  fbMessageId: m.fb_message_id,
                  tsMs,
                  tsSource,
                  rawMessage: { ...m, created_at: createdAt }
                });
                if (confirmed) {
                  console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_DOM_CORRELATED', thread_id: String(internalThreadId), client_message_id: pending.client_message_id, fb_message_id: m.fb_message_id || `dom_${pending.client_message_id}`, at: new Date().toISOString() }));
                  break;
                }
              }

              const observedAsMedia = !!(m.media_url || (m.media_type && m.media_type !== 'text'));
              if (m.fb_message_id) {
                const recentSent = OutboundDomCorrelationService.findTemporaryIdUpgrade(
                  db, canonicalThreadId, { ...m, timestamp_ms: tsMs, created_at: createdAt }, observedAsMedia
                );
                if (recentSent) {
                  const upgradeSfTs = ConversationRepository.extractSnowflakeTimestampMs(m.fb_message_id);
                  db.prepare(`
                    UPDATE OR IGNORE messages
                    SET fb_message_id = ?,
                        delivery_status = 'sent',
                        timestamp_ms = CASE WHEN ? > 0 THEN ? ELSE timestamp_ms END,
                        timestamp_source = CASE WHEN ? > 0 THEN 'facebook_payload' ELSE timestamp_source END
                    WHERE id = ?
                  `).run(m.fb_message_id, upgradeSfTs, upgradeSfTs, upgradeSfTs, recentSent.id);
                  const upgradedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(recentSent.id);
                  if (upgradedRow) {
                    OutboundDomCorrelationService.markAttemptAndQueueSent(
                      db,
                      upgradedRow,
                      upgradedRow.fb_message_id || m.fb_message_id,
                      m.source,
                      upgradeSfTs || tsMs
                    );
                    if (upgradedRow.client_message_id) {
                      io.emit('MESSAGE_SENT', {
                        thread_id: canonicalThreadId,
                        client_message_id: upgradedRow.client_message_id,
                        fb_message_id: upgradedRow.fb_message_id,
                        status: 'sent'
                      });
                    }
                    io.emit('NEW_MESSAGE', withAttachmentAccessUrl({
                      ...upgradedRow,
                      thread_id: canonicalThreadId,
                      account_id: targetAccountId,
                      is_outgoing: true,
                      status: upgradedRow.delivery_status || 'sent'
                    }));
                  }
                  console.log(`[WS] Nâng cấp fb_message_id tạm ${recentSent.fb_message_id} -> ${m.fb_message_id} (id ${recentSent.id}), cùng 1 tin gửi đi`);
                  console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_DOM_ID_UPGRADED', thread_id: String(canonicalThreadId), from_fb_message_id: recentSent.fb_message_id, to_fb_message_id: m.fb_message_id, at: new Date().toISOString() }));
                  break;
                }
              }


              // Mismatch guard: exactly 1 plain-text pending in same thread within 10s, AND content genuinely differs
              // (e.g. Messenger composer duplicated "alo" -> "aloalo"). Never run this on media/attachment rows
              // (whose caption arrives as a separate text bubble) and never trigger when domContent === pendingContent!
              if (!observedAsMedia) {
                const recentPendings = db.prepare(`
                  SELECT id, client_message_id, content FROM messages
                  WHERE thread_id = ? AND is_outgoing = 1 AND delivery_status = 'pending'
                    AND attachment_id IS NULL
                    AND (media_type IS NULL OR media_type = 'text')
                    AND datetime(created_at) >= datetime('now', '-10 seconds')
                  ORDER BY id DESC
                `).all(canonicalThreadId);
                if (recentPendings.length === 1) {
                  const mismatchPending = recentPendings[0];
                  const pendingContent = String(mismatchPending.content || '').trim();
                  const domContent = String(m.content || '').trim();
                  // Only mark mismatch if DOM content genuinely differs AND looks like a corrupted duplicate of the pending attempt
                  // (e.g. "what" -> "whatwhat", "alo 123" -> "aloalo 123")
                  const looksLikeSameAttempt = pendingContent && domContent &&
                    pendingContent !== domContent &&
                    (domContent.includes(pendingContent) || pendingContent.includes(domContent));
                  if (looksLikeSameAttempt) {
                    console.warn(`[WS] ⚠️ COMPOSER_CONTENT_MISMATCH: pending content="${pendingContent.substring(0, 40)}" vs DOM content="${domContent.substring(0, 40)}" | thread=${canonicalThreadId}`);
                    console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_DOM_CONTENT_MISMATCH', thread_id: String(canonicalThreadId), client_message_id: mismatchPending.client_message_id, pending_len: pendingContent.length, dom_len: domContent.length, at: new Date().toISOString() }));
                    deleteOutboundMessageRows({ messageId: mismatchPending.id });
                    io.emit('MESSAGE_SEND_FAILED', { thread_id: canonicalThreadId, client_message_id: mismatchPending.client_message_id, success: false, status: 'failed', error: 'COMPOSER_CONTENT_MISMATCH', error_code: 'COMPOSER_CONTENT_MISMATCH' });
                    // Discard the mismatched DOM bubble entirely — do not insert it
                    break;
                  }
                }
              }
            }
          }
          // ===== ANTI-GHOST GUARD (chỉ áp dụng cho tin được xác nhận outgoing) =====
          // DOM observer đôi khi bắt lại tin nhắn do CRM gửi (đã có is_outgoing=1 trong DB).
          // Nếu để chạy tiếp sẽ tạo bubble ghost bên trái với is_outgoing=0.
          // Không được dùng một media outgoing bất kỳ trong 5 phút để loại một
          // media customer mới. Điều kiện cũ làm ảnh/video khách gửi biến mất
          // chỉ vì CRM vừa gửi ảnh/video trong cùng hội thoại.
          // Anti-ghost guard: (m.source === 'page_dom_observer') && isOutgoing)
          if (isTrustedOutgoingObservation && isOutgoing) {
            const isMedia = !!(m.media_url || (m.media_type && m.media_type !== 'text'));
            let outgoingMatch = null;

            if (isMedia && m.source !== 'dom_video_hydration') {
              const obsEchoMid = String(m.fb_message_id || '');
              const obsEchoBareSf = OutboundDomCorrelationService.bareSnowflakePart(obsEchoMid);
              const obsEchoMediaKind = (m.media_type && m.media_type !== 'text')
                ? (String(m.media_type).startsWith('video') ? 'video' : (String(m.media_type) === 'file' ? 'file' : 'image'))
                : '';
              const exactOutgoingMatch = obsEchoMid
                ? db.prepare(`
                    SELECT id, fb_message_id, is_outgoing, delivery_status, direction_status, client_message_id, thread_id FROM messages
                    WHERE thread_id = ? AND is_outgoing = 1
                      AND (attachment_id IS NOT NULL OR (media_type IS NOT NULL AND media_type != 'text'))
                      AND (fb_message_id = ? OR (? IS NOT NULL AND (fb_message_id = ? OR fb_message_id LIKE '%@msgr.' || ?)))
                      AND (media_url IS NOT NULL OR local_media_path IS NOT NULL OR attachment_id IS NOT NULL)
                    ORDER BY id DESC LIMIT 1
                  `).get(canonicalThreadId, obsEchoMid, obsEchoBareSf, obsEchoBareSf, obsEchoBareSf)
                : null;
              outgoingMatch = exactOutgoingMatch || OutboundDomCorrelationService.matchPendingImageOutbound(
                db,
                canonicalThreadId,
                obsEchoMediaKind || 'any',
                tsMs,
                m.fb_message_id
              );
            } else if (m.content && !isMedia) {
              // Echo dom_observer mang mid thật thì khớp theo mid thay vì theo
              // nội dung: khớp nội dung nuốt tin nhắn tay LẶP NỘI DUNG trong
              // 5 phút (reproduce 2026-10-09: 5 tin "alo" nhắn tay trong
              // Messenger, anti-ghost chỉ giữ lại 1). Mid thật distinct theo
              // tin; mid đã có row chính là echo của tin đó -> discard an toàn.
              // page_dom_observer/composer_confirmation giữ khớp nội dung vì
              // DOM Business Suite dùng id khác Graph API, không so được.
              const obsEchoMid = String(m.fb_message_id || '');
              const obsEchoBareSf = OutboundDomCorrelationService.bareSnowflakePart(obsEchoMid);
              const obsEchoHasRealMid = m.source === 'dom_observer' && obsEchoMid
                && !/^(?:dom_|pending_|history_)/.test(obsEchoMid)
                && !/__bubble_\d+$/.test(obsEchoMid);
              outgoingMatch = obsEchoHasRealMid
                ? db.prepare(`
                    SELECT id, fb_message_id, is_outgoing, delivery_status, direction_status, client_message_id, thread_id, attachment_id, media_type FROM messages
                    WHERE thread_id = ? AND is_outgoing = 1
                      AND (
                        fb_message_id = ?
                        OR (? IS NOT NULL AND (fb_message_id = ? OR fb_message_id LIKE '%@msgr.' || ?))
                        OR (
                          content = ?
                          AND (
                            fb_message_id LIKE 'pending_%'
                            OR delivery_status = 'pending'
                            OR (fb_message_id GLOB '[0-9]*' AND fb_message_id NOT LIKE '%@msgr.%')
                            OR attachment_id IS NOT NULL
                            OR (media_type IS NOT NULL AND media_type != 'text')
                          )
                          AND datetime(created_at) >= datetime('now', '-120 seconds')
                        )
                      )
                    ORDER BY id DESC LIMIT 1
                  `).get(canonicalThreadId, obsEchoMid, obsEchoBareSf, obsEchoBareSf, obsEchoBareSf, m.content)
                : db.prepare(`
                    SELECT id, fb_message_id, is_outgoing, delivery_status, direction_status, client_message_id, thread_id, attachment_id, media_type FROM messages
                    WHERE thread_id = ? AND content = ? AND is_outgoing = 1
                      AND datetime(created_at) >= datetime('now', '-300 seconds')
                    ORDER BY id DESC LIMIT 1
                  `).get(canonicalThreadId, m.content);
            }

            if (outgoingMatch) {
              console.log(`[WS] 🚫 Anti-ghost FINAL: DOM observer bắt lại tin outgoing (id=${outgoingMatch.id}, status=${outgoingMatch.delivery_status}). Discard hoàn toàn.`);
              const matchFbId = String(outgoingMatch.fb_message_id || '');
              const outgoingHasMedia = Boolean(
                outgoingMatch.attachment_id || (outgoingMatch.media_type && outgoingMatch.media_type !== 'text')
              );
              const needsIdUpgrade = m.fb_message_id && (!outgoingHasMedia || isMedia) && (
                outgoingMatch.delivery_status === 'pending'
                || matchFbId.startsWith('pending_')
                || matchFbId.includes('__bubble_')
                || (/^\d+$/.test(matchFbId) && String(m.fb_message_id).includes('@msgr.'))
              );
              if (needsIdUpgrade) {
                OutboundDomCorrelationService.confirmPendingOutbound(db, io, outgoingMatch, {
                  fbMessageId: m.fb_message_id,
                  tsMs,
                  tsSource,
                  rawMessage: { ...m, created_at: createdAt }
                });
              }
              // Echo bị chặn vẫn là bằng chứng chiều: row đích đang pending
              // (Fix B) mà cứ discard thì pending kẹt vĩnh viễn vì không còn
              // observation nào tới được reconcile - confirm luôn tại đây.
              if (outgoingMatch.is_outgoing === 1 && outgoingMatch.direction_status === 'pending') {
                db.prepare("UPDATE messages SET direction_status = 'confirmed' WHERE id = ? AND direction_status = 'pending'").run(outgoingMatch.id);
                const confirmedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(outgoingMatch.id);
                io.emit('NEW_MESSAGE', withAttachmentAccessUrl({
                  ...confirmedRow,
                  thread_id: canonicalThreadId,
                  account_id: targetAccountId,
                  is_outgoing: true,
                  direction_status: 'confirmed',
                  status: confirmedRow.delivery_status || 'sent'
                }));
                console.log(`[WS] ✅ Confirm chiều outgoing cho row pending ${outgoingMatch.id} qua anti-ghost echo.`);
              }
              break;
            }
          }


          // Lưu tin nhắn vào bảng messages
          let stableMessageId = m.fb_message_id || m.client_message_id || ConversationRepository.fingerprint(m.thread_id, m);
          // Heal chiều bị bóp sai bởi history crawler: hydrate sớm (nhãn
          // lỗi thời "do Bạn gửi" + geometry degenerate + default-to-us) lưu
          // tin KHÁCH thành is_outgoing=1 (reproduce 2026-11-03). Quan sát
          // realtime sau này đọc đúng hướng vào theo avatar/vị trí - lật row
          // cùng họ id/cùng text trong cửa sổ 3 phút về phía khách.
          // member_name (tên giải từ nhãn) là bằng chứng mạnh nhất nhưng
          // thread 1-1 cá nhân KHÔNG có tên trong nhãn nên luôn rỗng
          // (reproduce 04:46:49: observed out:0 bị gate member_name khước
          // từ rồi guard phantom nuốt) -> chấp nhận quan sát không tên, CHỈ
          // cho row không mang dấu vết tin gửi từ CRM (client_message_id
          // null, không sent_by_agent, không pending): tin đi thật luôn nằm
          // bên phải nên không bao giờ được đọc là vào. Phải đứng TRƯỚC guard
          // phantom family vì guard đó nuốt đúng quan sát out:0 mà heal cần.
          const healIsIncoming = m.is_outgoing === 0 || m.is_outgoing === false;
          const healSource = String(m.source || '');
          if (healIsIncoming
            && (!m.media_type || m.media_type === 'text') && !m.media_url
            && /^(?:dom_observer|dom_history_sync|page_dom_observer)$/.test(healSource)) {
            const healThread = db.prepare('SELECT contact_name, external_thread_id, account_id, last_message, sync_cursor FROM threads WHERE id = ?').get(m.thread_id);
            if (healThread && String(healThread.external_thread_id || '') !== String(healThread.account_id || '')) {
              const healPreview = String(healThread.last_message || '').trim();
              const healPreviewOutgoingBody = /^(?:bạn|tôi|you)\s*:\s*/i.test(healPreview)
                ? healPreview.replace(/^(?:bạn|tôi|you)\s*:\s*/i, '').replace(/(?:\u2026|\.{3})$/, '').trim().toLowerCase()
                : '';
              const healMsgText = String(m.content || '').trim().toLowerCase();
              const blockedByOutgoingPreview = Boolean(
                healPreviewOutgoingBody.length >= 4
                && healMsgText
                && (healMsgText === healPreviewOutgoingBody || healMsgText.startsWith(healPreviewOutgoingBody))
              );
              const healContactClean = String(healThread.contact_name || '').replace(/\s·\s[^·]*$/, '').trim();
              const healContact = healContactClean.toLowerCase();
              const healSenderName = String(m.member_name || '').trim();
              const healLabel = healSenderName.toLowerCase();
              let healNameMatches = !blockedByOutgoingPreview
                && m.direction_evidence !== 'avatar'
                && healSenderName.length > 0 && healContact.length >= 3 && healLabel.length >= 3
                && (healContact.includes(healLabel) || healLabel.includes(healContact));
              // Hai acc TRÙNG TÊN (1-1): nhãn "Tin nhắn do X gửi lúc" với X
              // khớp CẢ tên contact LẪN tên account đăng nhập là mơ hồ tuyệt
              // đối — heal theo tên đã lật tin vừa gõ thành tin khách ngay
              // trước mắt user (reproduce 2026-11-04 10:47: "ccxxcxc" heal
              // lật IN rồi geometry đọc phải lật ngược, UI nhấp nháy 2 đầu).
              // Thread trùng tên chỉ tin geometry quyết đoán.
              if (healNameMatches) {
                const healAccountRow = db.prepare('SELECT name FROM accounts WHERE id = ?').get(healThread.account_id);
                const healAccountName = String(healAccountRow?.name || '').trim().toLowerCase();
                if (healAccountName.length >= 3
                  && (healLabel.includes(healAccountName) || healAccountName.includes(healLabel))) {
                  syncDebug('WS_HEAL_SKIP_SAME_NAME', {
                    thread: String(m.thread_id),
                    fb_message_id: String(stableMessageId).substring(0, 70),
                    sender_label: healSenderName.slice(0, 40)
                  });
                  healNameMatches = false;
                }
              }
              // Không tên: chỉ heal khi thread 1-1 (2 phía, không tự nhắn mình)
              // và row đích không phải tin CRM gửi. ĐÒI geometry quyết đoán:
              // nhãn "Tin nhắn do X gửi lúc" với X trùng tên account là mơ hồ
              // — heal theo nhãn đã lật sai tin operator gõ tay trong Messenger
              // thành tin khách (reproduce 2026-11-03 12:09: Dkkskkss/alo).
              if (!blockedByOutgoingPreview && (healNameMatches || (healContact.length >= 3 && !healSenderName && m.direction_evidence === 'geometry'))) {
                const healFamilyId = String(stableMessageId).replace(/__bubble_\d+$/, '');
                const healLikeEscaped = healFamilyId.replace(/[_%\\]/g, (c) => `\\${c}`);
                const healRow = db.prepare(`
                  SELECT id, fb_message_id FROM messages
                  WHERE thread_id = ? AND is_outgoing = 1 AND client_message_id IS NULL
                    AND COALESCE(sent_by_agent, 0) = 0
                    AND (delivery_status IS NULL OR delivery_status NOT IN ('pending', 'sending'))
                    AND COALESCE(media_type, 'text') = 'text'
                    AND (fb_message_id = ? OR fb_message_id LIKE ? ESCAPE '\\')
                    AND TRIM(COALESCE(content, '')) = TRIM(?)
                    AND (? <= 0 OR ABS(timestamp_ms - ?) <= 180000)
                  ORDER BY id DESC LIMIT 1
                `).get(m.thread_id, healFamilyId, `${healLikeEscaped}__bubble_%`, String(m.content || ''), Number(tsMs) || 0, Number(tsMs) || 0);
                if (healRow) {
                  // Không đổ contact_name bẩn (dính nội dung tin từ sidebar)
                  // vào sender_name — để rỗng, UI hiện tên thread.
                  db.prepare(`UPDATE messages SET is_outgoing = 0, sender_role = 'customer', direction_status = 'confirmed', sender_id = 'CONTACT', sender_name = ? WHERE id = ?`).run(healSenderName || null, healRow.id);
                  syncDebug('WS_HEAL_MISLABELED_INCOMING', {
                    thread: String(m.thread_id),
                    fb_message_id: String(healRow.fb_message_id || '').slice(0, 70),
                    sender_label: (healSenderName || healContactClean || '').slice(0, 40),
                    evidence: healNameMatches ? 'member_name' : 'geometry'
                  });
                  const healedRows = db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sequence_order, id) ASC, id ASC').all(m.thread_id);
                  io.emit('THREAD_MESSAGES_UPDATED', {
                    thread_id: m.thread_id,
                    account_id: healThread.account_id || m.account_id || ws.accountId || null,
                    messages: prepareMessagesForClient(healedRows),
                    authoritative: true
                  });
                  break;
                }
              }
            }
          }
          // F2 (2026-11-09): lá chrome thẻ cuộc gọi ("Call back", chip thời
          // lượng, "Missed audio call ...") do observer DOM nhặt nhầm thành
          // bubble text. Chỉ bỏ qua khi CÓ bằng chứng call row - cùng family
          // mid (base đã lưu) HOẶC call row lân cận ±10 phút trong thread.
          // 'Gọi lại' trần không có family thì sống (khách thật có thể gõ).
          if (!m.media_url && (!m.media_type || m.media_type === 'text')
            && isCallCardChromeText(String(m.content || ''))) {
            const callLeafFamilyId = String(stableMessageId).replace(/__bubble_\d+$/, '');
            const callLeafBase = callLeafFamilyId.length >= 12
              ? db.prepare(`
                  SELECT id, content, is_outgoing FROM messages
                  WHERE thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE '%.' || ?)
                    AND media_type = 'call'
                  ORDER BY id DESC LIMIT 1
                `).get(m.thread_id, callLeafFamilyId, callLeafFamilyId)
              : null;
            const callLeafNearby = !callLeafBase && Number(tsMs) > 0
              ? db.prepare(`
                  SELECT id, content, is_outgoing FROM messages
                  WHERE thread_id = ? AND media_type = 'call' AND timestamp_ms > 0
                    AND ABS(timestamp_ms - ?) <= 600000
                  LIMIT 1
                `).get(m.thread_id, Number(tsMs))
              : null;
            if (callLeafBase || (callLeafNearby && isStrongCallCardChromeText(String(m.content || '')))) {
              if (callLeafBase) {
                const mappedCallContent = normalizeCallRowContent(callLeafBase.content);
                if (mappedCallContent && mappedCallContent !== String(callLeafBase.content || '')) {
                  db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(mappedCallContent, callLeafBase.id);
                }
              }
              syncDebug('WS_SKIP_CALL_CARD_LEAF', {
                thread: m.thread_id,
                fb_message_id: String(stableMessageId).substring(0, 70),
                content: sanitizeLog(m.content, 40),
                evidence: callLeafBase ? 'family' : 'nearby_call'
              });
              break;
            }
          }
          // Phantom family __bubble_N: id tổng hợp mid.X__bubble_N nhưng row
          // base mid.X cùng thread tồn tại với nội dung giống nhau. Like-group
          // thật ở cùng article nên cùng người gửi (không bao giờ lật hướng),
          // còn pending thật luôn được xác nhận bằng mid riêng vài giây sau.
          // Base tồn tại + cùng nội dung = CÙNG một lá vật lý -> bỏ qua mọi
          // biến thể quan sát:
          //  - quan sát ĐẾN nhưng base là tin ĐI (hoặc ngược lại) -> phantom
          //    lật chiều (reproduce 2026-10-08: "nhắn gì đó"/"allo"/"alo" của
          //    operator hiện thêm bản sao bên trái khách);
          //  - cùng hướng nhưng base cũ hơn 60s -> pending bị gán nhầm anchor
          //    cũ (reproduce 18:33: alo tái dùng mid 10/06) - bản thật sẽ tự
          //    vào DB bằng mid riêng;
          //  - K1 (2026-11-04): cùng hướng + ts sát nhau cũng phải bỏ qua -
          //    trước đây nhánh này lọt xuống INSERT OR IGNORE với id __bubble_N
          //    và sinh row nhân đôi khi sweep lại hội thoại cũ (reproduce
          //    2026-11-04 01:59: 9 row mid.$X__bubble_1 nhân bản block tin
          //    thread 100004449999465; anti-ghost không chặn được vì base đã
          //    cũ 16h, quá cửa sổ khớp echo).
          if (/__bubble_\d+$/.test(String(stableMessageId))
            && (!m.media_type || m.media_type === 'text') && !m.media_url
            && !/^(?=[\s\S]*\p{Extended_Pictographic})[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(String(m.content || ''))) {
            const bubbleFamilyId = String(stableMessageId).replace(/__bubble_\d+$/, '');
            const bubbleBaseRow = bubbleFamilyId.length >= 12
              ? db.prepare(`
                  SELECT id, content, is_outgoing, timestamp_ms, client_message_id, sent_by_agent, delivery_status FROM messages
                  WHERE thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE '%.' || ?)
                  ORDER BY id DESC LIMIT 1
                `).get(m.thread_id, bubbleFamilyId, bubbleFamilyId)
              : null;
            if (bubbleBaseRow
              && String(bubbleBaseRow.content || '').trim() === String(m.content || '').trim()) {
              // K1 (2026-11-04): base tồn tại + cùng nội dung = CÙNG một lá
              // vật lý -> bỏ qua MỌI biến thể quan sát (lật chiều, anchor cũ
              // >60s, re-render cùng hướng ts sát). Trước đây cùng hướng + ts
              // sát lọt xuống INSERT OR IGNORE và sinh row nhân đôi khi sweep
              // lại hội thoại cũ (reproduce 2026-11-04 01:59: 9 row
              // mid.$X__bubble_1 nhân bản block tin thread 100004449999465).
              if (Number(bubbleBaseRow.is_outgoing) !== (isOutgoing ? 1 : 0)
                && m.direction_evidence === 'geometry'
                && /^mid\./.test(bubbleFamilyId)
                && (bubbleBaseRow.client_message_id === null || bubbleBaseRow.client_message_id === '')
                && Number(bubbleBaseRow.sent_by_agent || 0) === 0
                && (bubbleBaseRow.delivery_status === null || !['pending', 'sending'].includes(String(bubbleBaseRow.delivery_status)))) {
                // Quan sát geometry quyết đoán (bong bóng rõ một bên) sửa chiều
                // row gốc không dấu vết CRM — cả hai hướng. Không có lối này,
                // lần heal/đọc sai trước bị "khóa" vĩnh viễn: mọi reading đúng
                // sau đó bị guard này nuốt (reproduce 2026-11-03 12:09: heal lật
                // sai Dkkskkss/alo rồi reading out=1 đúng bị SKIP như phantom).
                db.prepare(`
                  UPDATE messages SET is_outgoing = ?, sender_role = ?,
                    direction_status = 'confirmed', sender_id = ?
                  WHERE id = ?
                `).run(isOutgoing ? 1 : 0, isOutgoing ? 'operator' : 'customer',
                  isOutgoing ? safeSenderId : 'CONTACT', bubbleBaseRow.id);
                syncDebug('WS_GEOMETRY_DIRECTION_FIX', {
                  thread: m.thread_id,
                  fb_message_id: String(stableMessageId).substring(0, 70),
                  base_outgoing: Number(bubbleBaseRow.is_outgoing),
                  observed_outgoing: isOutgoing ? 1 : 0
                });
                io.emit('THREAD_MESSAGES_UPDATED', {
                  thread_id: m.thread_id,
                  account_id: targetAccountId || threadAccountId || m.account_id || ws.accountId || null
                });
                break;
              }
              syncDebug('WS_SKIP_BUBBLE_FAMILY_PHANTOM', {
                thread: m.thread_id,
                fb_message_id: String(stableMessageId).substring(0, 70),
                base_outgoing: Number(bubbleBaseRow.is_outgoing),
                observed_outgoing: isOutgoing ? 1 : 0,
                ts_delta_ms: Math.abs(Number(tsMs || 0) - Number(bubbleBaseRow.timestamp_ms || 0))
              });
              break;
            }
          }
          // H3 (2026-11-09): lá text __bubble_N mà base họ mid CHƯA tồn tại
          // trong DB -> bỏ qua, đợi history sync đem row base mid thật về
          // (bộ đồng bộ luôn mang mid thật + giờ chuẩn). Lá mồ côi realtime
          // trước đây được insert với ts=0 rồi khi base đổ vào thành tin
          // nhân đôi mà collapse không dọn được (cùng chiều - reproduce
          // 2026-11-09: "chuển luôn nhe s" x2 thread "222. ORDER MEDIA").
          // Chỉ áp cho họ mid.$ của dom_observer: id anchor peer@msgr.N__bubble_N
          // của tin pending gửi đi là tin thật riêng, không có base.
          if (m.source !== 'page_dom_observer'
            && /__bubble_\d+$/.test(String(stableMessageId))) {
            const orphanFamilyId = String(stableMessageId).replace(/__bubble_\d+$/, '');
            if (/^mid\.\$/.test(orphanFamilyId)
              && (!m.media_type || m.media_type === 'text') && !m.media_url
              && !m.client_message_id
              && !/^(?=[\s\S]*\p{Extended_Pictographic})[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(String(m.content || ''))) {
              const orphanBase = ConversationRepository.findBubbleFamilyBaseRow(m.thread_id, orphanFamilyId, db);
              if (!orphanBase) {
                syncDebug('WS_SKIP_ORPHAN_BUBBLE_LEAF', {
                  thread: m.thread_id,
                  fb_message_id: String(stableMessageId).substring(0, 70),
                  content: sanitizeLog(m.content, 40)
                });
                break;
              }
            }
          }
          // Otid thuần số + out=0: otid do client MÌNH sinh khi gửi (top 41
          // bit = ms gửi thật - đo DB sống (id>>22) khớp giây gửi); tin khách
          // đến qua server luôn mang <uid>@msgr.N hoặc mid.$. Id số trần
          // tuyên bố incoming chỉ có thể là nhãn "Tin nhắn do X gửi lúc"
          // gán nhầm anchor cho lá tin mình (reproduce 2026-10-09: "sdsdsd"
          // nhắn tay hiện thêm bản sao bên trái khách; DB 5/5 row số+out=0
          // đều là tin user tự gõ). Mid rút gọn của khách đã được ghép về
          // dạng đầy đủ ở trên nên không dính guard này.
          const otidFamilyId = String(stableMessageId).replace(/__bubble_\d+$/, '');
          if (!isOutgoing && /^\d{15,19}$/.test(otidFamilyId)
            && (!m.media_type || m.media_type === 'text') && !m.media_url) {
            syncDebug('WS_SKIP_OTID_FLIPPED', {
              thread: m.thread_id,
              fb_message_id: String(stableMessageId).substring(0, 70)
            });
            break;
          }
          if (!isOutgoing && m.fb_message_id) {
            const promotedPreview = ConversationRepository.promoteSidebarPreview({
              threadId: m.thread_id,
              fbMessageId: m.fb_message_id,
              content: m.content,
              isOutgoing: false
            }, db);
            if (promotedPreview) stableMessageId = promotedPreview.fbMessageId;
          }
          // Cùng bong bóng vật lý quét lại với __bubble_N TRÔI (số bong bóng
          // hydrate đằng trước đổi giữa các pass -> bubble_idx đổi -> id đổi)
          // khiến UNIQUE(fb_message_id) mù và tin lặp 2 lần. Cùng family mid
          // gốc + cùng nội dung + cùng chiều trong thread = chính tin đã lưu
          // (reproduce 2026-10-15: "ý à là khách hàng..." đôi
          // jGrG__bubble_2 + __bubble_3 trong thread Hai Anh). Bỏ qua cả hai
          // chiều trôi (suffix->thuần và thuần->suffix); id khớp EXACT thì
          // để luồng INSERT IGNORE/squat-heal phía dưới xử lý như cũ.
          let existingStableMessage = db.prepare('SELECT id, thread_id, content, sender_name, media_type, media_url FROM messages WHERE fb_message_id = ?').get(stableMessageId);
          // Nếu stableMessageId đã tồn tại trong CÙNG thread nhưng mang nội dung
          // text thật KHÁC (2 bong bóng liên tiếp trong cùng article chia sẻ
          // data-message-id), cấp hậu tố __bubble_N để không bị INSERT OR IGNORE nuốt mất!
          if (existingStableMessage
            && String(existingStableMessage.thread_id) === String(m.thread_id)
            && !/^sidebar_preview_|^pending_/.test(String(stableMessageId))) {
            const isIncomingMediaRow = Boolean((m.media_type && m.media_type !== 'text') || m.media_url);
            const isExistingMediaRow = Boolean((existingStableMessage.media_type && existingStableMessage.media_type !== 'text') || existingStableMessage.media_url);
            if (!isIncomingMediaRow && String(m.content || '').trim()) {
              const existTxt = String(existingStableMessage.content || '').trim();
              const incomingTxt = String(m.content || '').trim();
              const existSender = String(existingStableMessage.sender_name || m.member_name || m.sender_name || '').trim();
              const isExistSenderHeader = existSender && existTxt.toLowerCase() === existSender.toLowerCase();
              if (existTxt && incomingTxt && existTxt !== incomingTxt && !isExistSenderHeader) {
                const baseFamId = String(stableMessageId).replace(/__bubble_\d+$/, '');
                const escFam = baseFamId.replace(/[_%]/g, (c) => `\\${c}`);
                const existingSameText = db.prepare(`
                  SELECT id, fb_message_id, thread_id, content, sender_name, media_type, media_url
                  FROM messages
                  WHERE thread_id = ?
                    AND (fb_message_id = ? OR fb_message_id LIKE ? ESCAPE '\\')
                    AND TRIM(COALESCE(content, '')) = ?
                  LIMIT 1
                `).get(m.thread_id, baseFamId, `${escFam}__bubble_%`, incomingTxt);
                if (existingSameText) {
                  stableMessageId = existingSameText.fb_message_id;
                  existingStableMessage = existingSameText;
                } else {
                  const isIncomingLinkCard = /\.(?:mp4|mov|avi|mkv|png|jpe?g|pdf|docx?|xlsx?|zip|rar)$/i.test(incomingTxt);
                  const isExistLinkCard = /\.(?:mp4|mov|avi|mkv|png|jpe?g|pdf|docx?|xlsx?|zip|rar)$/i.test(existTxt);
                  const familyRows = db.prepare(`
                    SELECT id, fb_message_id, thread_id, content, sender_name, media_type, media_url
                    FROM messages
                    WHERE thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE ? ESCAPE '\\')
                  `).all(m.thread_id, baseFamId, `${escFam}__bubble_%`);
                  const superRow = familyRows.find((r) => {
                    const rt = String(r.content || '').trim();
                    return (rt.length > incomingTxt.length && rt.includes(incomingTxt) && incomingTxt.length >= 6)
                      || (isIncomingLinkCard && /(?:https?:\/\/|drive\.google\.com|docs\.google\.com)/i.test(rt));
                  });
                  if (superRow) {
                    break;
                  }
                  const subRow = familyRows.find((r) => {
                    const rt = String(r.content || '').trim();
                    return (incomingTxt.length > rt.length && incomingTxt.includes(rt) && rt.length >= 6)
                      || (/\.(?:mp4|mov|avi|mkv|png|jpe?g|pdf|docx?|xlsx?|zip|rar)$/i.test(rt) && /(?:https?:\/\/|drive\.google\.com|docs\.google\.com)/i.test(incomingTxt));
                  });
                  if (subRow || isExistLinkCard) {
                    const targetRow = subRow || existingStableMessage;
                    db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(m.content, targetRow.id);
                    stableMessageId = targetRow.fb_message_id || stableMessageId;
                    existingStableMessage = { ...targetRow, content: m.content };
                  } else {
                    for (let bIdx = 1; bIdx <= 50; bIdx += 1) {
                      const candidateId = `${baseFamId}__bubble_${bIdx}`;
                      const taken = db.prepare('SELECT 1 FROM messages WHERE fb_message_id = ?').get(candidateId);
                      if (!taken) {
                        stableMessageId = candidateId;
                        existingStableMessage = null;
                        break;
                      }
                    }
                  }
                }
              }
            } else if (isIncomingMediaRow && isExistingMediaRow && m.media_url && existingStableMessage.media_url
              && String(m.media_url) !== String(existingStableMessage.media_url)
              && !(String(m.media_type) === 'video' && /^(?:data:video\/|\/data\/media\/.*\.(?:mp4|webm|mov)$)/i.test(String(m.media_url)) && !/^(?:data:video\/|\/data\/media\/.*\.(?:mp4|webm|mov)$)/i.test(String(existingStableMessage.media_url)))) {
              const baseFamId = String(stableMessageId).replace(/__bubble_\d+$/, '');
              const escFam = baseFamId.replace(/[_%]/g, (c) => `\\${c}`);
              const existingSameMedia = db.prepare(`
                SELECT id, fb_message_id, thread_id, content, sender_name, media_type, media_url
                FROM messages
                WHERE thread_id = ?
                  AND (fb_message_id = ? OR fb_message_id LIKE ? ESCAPE '\\')
                  AND media_url = ?
                LIMIT 1
              `).get(m.thread_id, baseFamId, `${escFam}__bubble_%`, m.media_url);
              if (existingSameMedia) {
                stableMessageId = existingSameMedia.fb_message_id;
                existingStableMessage = existingSameMedia;
              } else {
                for (let bIdx = 1; bIdx <= 50; bIdx += 1) {
                  const candidateId = `${baseFamId}__bubble_${bIdx}`;
                  const taken = db.prepare('SELECT 1 FROM messages WHERE fb_message_id = ?').get(candidateId);
                  if (!taken) {
                    stableMessageId = candidateId;
                    existingStableMessage = null;
                    break;
                  }
                }
              }
            }
          }
          if (!existingStableMessage && !m.client_message_id
            && (!m.media_type || m.media_type === 'text') && !m.media_url
            && String(m.content || '').trim() !== '') {
            const driftFamilyId = String(stableMessageId).replace(/__bubble_\d+$/, '');
            const likeEscaped = driftFamilyId.replace(/[_%]/g, (c) => `\\${c}`);
            const driftGhostRow = db.prepare(`
              SELECT id FROM messages
              WHERE thread_id = ?
                AND (fb_message_id = ? OR fb_message_id LIKE ? ESCAPE '\\')
                AND TRIM(content) = TRIM(?)
                AND is_outgoing = ?
              LIMIT 1
            `).get(m.thread_id, driftFamilyId, `${likeEscaped}__bubble_%`, m.content || '', isOutgoing ? 1 : 0);
            if (driftGhostRow) {
              // Quét lại với id TRÔI vẫn mang khối quote: bơm thẳng vào row
              // đã lưu thay vì bỏ lỡ backfill quote của tin reply cũ (luồng
              // exact-id hiếm khi lặp lại sau khi row đã tồn tại).
              const driftIncomingQuote = m.reply_quote_text ? String(m.reply_quote_text).trim().slice(0, 500) : '';
              if (driftIncomingQuote) {
                try {
                  db.prepare(
                    "UPDATE messages SET reply_to_text = COALESCE(NULLIF(TRIM(COALESCE(reply_to_text, '')), ''), ?) WHERE id = ?"
                  ).run(driftIncomingQuote, driftGhostRow.id);
                  storeReplyTargetForRow(driftGhostRow.id, m.thread_id, driftIncomingQuote, null);
                } catch (driftQuoteError) {
                  console.warn('[WS] Backfill quote qua drift guard thất bại:', driftQuoteError.message);
                }
              }
              syncDebug('WS_SKIP_BUBBLE_INDEX_DRIFT_GHOST', {
                thread: m.thread_id,
                fb_message_id: String(stableMessageId).substring(0, 70),
                family: driftFamilyId.substring(0, 70)
              });
              break;
            }
          }
          const sequenceRow = db.prepare(`
            SELECT MAX(COALESCE(sequence_order, id)) AS max_sequence
            FROM messages WHERE thread_id = ?
          `).get(m.thread_id);
          let realtimeSequence = Number(sequenceRow?.max_sequence || 0) + 1;
          // Mutation callbacks may arrive in a different order from the visual
          // Messenger rows. Reserve the confirmed DOM slot before inserting so
          // both the live UI and later database snapshots keep the same order.
          if (!existingStableMessage && m.dom_position_confirmed) {
            const previousRow = m.dom_previous_message_id
              ? db.prepare('SELECT COALESCE(sequence_order, id) AS sequence_order FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(m.thread_id, m.dom_previous_message_id)
              : null;
            const nextRow = m.dom_next_message_id
              ? db.prepare('SELECT COALESCE(sequence_order, id) AS sequence_order FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(m.thread_id, m.dom_next_message_id)
              : null;
            let targetSequence = null;
            if (nextRow && Number.isFinite(Number(nextRow.sequence_order))) {
              targetSequence = Number(nextRow.sequence_order);
            } else if (previousRow && Number.isFinite(Number(previousRow.sequence_order))) {
              const followingRow = db.prepare(`
                SELECT MIN(COALESCE(sequence_order, id)) AS sequence_order
                FROM messages WHERE thread_id = ? AND COALESCE(sequence_order, id) > ?
              `).get(m.thread_id, Number(previousRow.sequence_order));
              targetSequence = Number.isFinite(Number(followingRow?.sequence_order))
                ? Number(followingRow.sequence_order)
                : Number(previousRow.sequence_order) + 1;
            }
            if (Number.isFinite(targetSequence) && targetSequence > 0) {
              db.prepare(`
                UPDATE messages SET sequence_order = COALESCE(sequence_order, id) + 1
                WHERE thread_id = ? AND COALESCE(sequence_order, id) >= ?
              `).run(m.thread_id, targetSequence);
              realtimeSequence = targetSequence;
            }
          }
          // F2: row call content là nhãn card FB - chuẩn hóa trước khi lưu.
          const realtimeInsertContent = (m.media_type || '') === 'call'
            ? normalizeCallRowContent(m.content)
            : m.content;
          // Chặn __bubble_N trùng lặp với bản gốc trong cùng hội thoại
          const unscopedRealtimeId = String(stableMessageId || '').replace(/::[^:]+(?::[^:]+)?$/, '');
          if (/^mid\.\$/.test(unscopedRealtimeId) && /__bubble_\d+$/.test(unscopedRealtimeId)
            && (!m.media_type || m.media_type === 'text') && !m.media_url) {
            const rtBaseId = unscopedRealtimeId.replace(/__bubble_\d+$/, '');
            const rtBaseRow = db.prepare(`
              SELECT id, content FROM messages
              WHERE thread_id = ? AND fb_message_id IN (?, ?)
              LIMIT 1
            `).get(m.thread_id, rtBaseId, `${rtBaseId}::${m.thread_id}`);
            if (rtBaseRow && String(rtBaseRow.content || '').trim() === String(realtimeInsertContent || '').trim()) {
              return;
            }
          }
          let insertMsgResult = db.prepare(`
            INSERT OR IGNORE INTO messages
              (thread_id, fb_message_id, sender_id, sender_name, content, media_type, media_url, local_media_path, is_outgoing, direction_status, sequence_order, timestamp_ms, timestamp_source, created_at, reply_to_text)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(m.thread_id, stableMessageId, safeSenderId,
            !isOutgoing ? (String(m.member_name || '').trim() || null) : null,
            realtimeInsertContent,
            m.media_type || 'text', m.media_url, m.local_media_path, isOutgoing, directionStatus, realtimeSequence, tsMs, tsSource, createdAt,
            m.reply_quote_text ? String(m.reply_quote_text).slice(0, 500) : null);

          // Row ma lật chiều SINH TRƯỚC base có thể đã chiếm đứt id tổng hợp
          // mid.$X__bubble_N (guard b54 cần base tồn tại, sweep b58 chỉ chạy
          // khi base đổ vào - base chưa từng vào DB thì không gì dọn). Reading
          // THẬT sau này quay lại với CÙNG id nhưng chiều khác: reading sau
          // hydrate đủ label tin cậy hơn, sửa chiều row squat thay vì để
          // INSERT OR IGNORE nuốt câm tin thật (reproduce 2026-10-09 12:00:
          // bắn 4 "alo" chỉ 1 vào DB, row ma mid.$UE5vv__bubble_1 out=0 đứng
          // yên). Chỉ flip IN->OUT trên row squat sinh trong 15 phút; chiều
          // ngược lại bị reconcileExistingMessage chặn cứng như cũ.
          if (insertMsgResult.changes === 0 && /__bubble_\d+$/.test(String(stableMessageId))) {
            const squatterRow = db.prepare(`
              SELECT id, is_outgoing FROM messages
              WHERE fb_message_id = ? AND thread_id = ?
                AND datetime(created_at) >= datetime('now', '-900 seconds')
            `).get(stableMessageId, m.thread_id);
            if (squatterRow
              && Number(squatterRow.is_outgoing) === 0
              && isOutgoing && directionStatus === 'confirmed') {
              db.prepare(`
                UPDATE messages SET is_outgoing = 1, sender_role = 'operator',
                  direction_status = 'confirmed', sender_id = ?
                WHERE id = ?
              `).run(safeSenderId, squatterRow.id);
              syncDebug('WS_FIX_FLIPPED_SQUATTER', {
                thread: m.thread_id,
                fb_message_id: String(stableMessageId).substring(0, 70)
              });
              // Nhánh !wasNewMessage phía dưới sẽ break ở reconcile no_change
              // nên phải tự báo client vẽ lại thread ngay.
              io.emit('THREAD_MESSAGES_UPDATED', {
                thread_id: m.thread_id,
                account_id: targetAccountId || threadAccountId || m.account_id || ws.accountId || null
              });
            }
          }

          let wasNewMessage = insertMsgResult.changes > 0;
          // Fix A (2026-11-09): tin thật chiều vào vừa chèn -> preview sidebar
          // cùng nội dung (chuẩn hóa) là bản chiếu mồ côi sinh khi hint đến
          // trước tin thật, dọn ngay để không hiện x2 (reproduce: "Jjjjjj").
          if (wasNewMessage && !isOutgoing) {
            try {
              const absorbedPreviews = ConversationRepository.absorbMatchedSidebarPreviews(m.thread_id, [m.content], db);
              if (absorbedPreviews > 0) {
                syncDebug('WS_ABSORBED_SIDEBAR_PREVIEW', {
                  thread: m.thread_id,
                  fb_message_id: String(stableMessageId).substring(0, 70),
                  absorbed: absorbedPreviews
                });
              }
            } catch (absorbError) {
              console.warn('[WS] Sidebar preview absorb failed:', absorbError.message);
            }
          }
          // Tin reply mới: nối tới tin gốc (id + tên) để UI hiện tên người
          // được trả lời và click quote lướt tới tin gốc.
          if (wasNewMessage && m.reply_quote_text) {
            storeReplyTargetForRow(Number(insertMsgResult.lastInsertRowid), m.thread_id, m.reply_quote_text, tsMs);
          }
          if (wasNewMessage) {
            // Row ma lật chiều có thể đã chèn TRƯỚC base trong cùng đợt quét
            // (guard phía trên cần base đã tồn tại) - base vừa đổ vào thì dọn
            // ngay sibling __bubble_N cùng family khác hướng.
            try {
              const healedFlipCount = ConversationRepository.collapseFlippedBubbleSiblings(m.thread_id, stableMessageId, m.content, db);
              if (healedFlipCount > 0) {
                syncDebug('WS_HEAL_FLIPPED_BUBBLE_SIBLING', {
                  thread: m.thread_id,
                  fb_message_id: String(stableMessageId).substring(0, 70),
                  healed: healedFlipCount
                });
              }
            } catch (sweepError) {
              console.warn('[WS] Flipped bubble sibling sweep failed:', sweepError.message);
            }
          }
          if (wasNewMessage && !String(stableMessageId).endsWith('_media')) {
            try {
              // A media companion can be observed before the base native row.
              // Collapse it immediately once the parent exists.
              OutboundDomCorrelationService.collapseStoredMediaCompanions(db, m.thread_id);
            } catch (collapseError) {
              console.warn('[WS] Deferred media companion collapse:', collapseError.message);
            }
          }
          const incomingAt = tsMs > 0 ? tsMs : (Date.parse(m.created_at || '') || Date.now());
          const maxRow = db.prepare('SELECT MAX(COALESCE(timestamp_ms, 0)) AS maxTs FROM messages WHERE thread_id = ?').get(String(canonicalThreadId));
          // Publish a corrected snapshot for late history, preserving downstream enrichment.
          let publishedLateHistory = false;
          if (wasNewMessage && tsSource === 'facebook_payload' && incomingAt > 0
            && incomingAt < Number(maxRow?.maxTs) - 300000 && String(stableMessageId).startsWith('mid.$')) {
            const orderedRows = db.prepare(
              'SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sequence_order, id), id'
            ).all(m.thread_id);
            if (ConversationRepository.repairLatePersonalMessages(m.thread_id, orderedRows, db)) {
              io.emit('THREAD_MESSAGES_UPDATED', {
                thread_id: m.thread_id, account_id: m.account_id || ws.accountId || null,
                authoritative: true, messages: prepareMessagesForClient(orderedRows)
              });
              publishedLateHistory = true;
            }
          }
          if (!publishedLateHistory && wasNewMessage && maxRow?.maxTs && incomingAt > 0 && incomingAt < Number(maxRow.maxTs) - 3600000) {
            try {
              const hasNullSeq = db.prepare('SELECT 1 FROM messages WHERE thread_id = ? AND (sequence_order IS NULL OR sequence_order <= 0) LIMIT 1').get(String(canonicalThreadId));
              if (hasNullSeq) {
                ConversationRepository.normalizeMessageSequence(m.thread_id, db);
              } else {
                const afterRow = db.prepare(`
                  SELECT COALESCE(sequence_order, id) AS seq
                  FROM messages
                  WHERE thread_id = ? AND fb_message_id != ? AND timestamp_ms > ?
                  ORDER BY COALESCE(sequence_order, id) ASC, id ASC
                  LIMIT 1
                `).get(String(canonicalThreadId), stableMessageId, incomingAt);
                if (afterRow && Number.isFinite(Number(afterRow.seq))) {
                  const nextSeq = Number(afterRow.seq);
                  const prevRow = db.prepare(`
                    SELECT COALESCE(sequence_order, id) AS seq
                    FROM messages
                    WHERE thread_id = ? AND fb_message_id != ? AND COALESCE(sequence_order, id) < ?
                    ORDER BY COALESCE(sequence_order, id) DESC, id DESC
                    LIMIT 1
                  `).get(String(canonicalThreadId), stableMessageId, nextSeq);
                  const targetSeq = prevRow && Number.isFinite(Number(prevRow.seq))
                    ? (Number(prevRow.seq) + nextSeq) / 2
                    : Math.max(0.5, nextSeq - 0.5);
                  db.prepare('UPDATE messages SET sequence_order = ? WHERE thread_id = ? AND fb_message_id = ?')
                    .run(targetSeq, String(canonicalThreadId), stableMessageId);
                }
              }
            } catch (normalizeError) {
              console.warn('[WS] Slot sequence sau insert thất bại:', normalizeError.message);
            }
          }
          if (wasNewMessage) {
            const isNewestInThread = !maxRow?.maxTs || incomingAt >= Number(maxRow.maxTs) - 5000;
            if (!isOutgoing) {
              const prevSeen = db.prepare('SELECT last_seen_message_id FROM threads WHERE id = ?').get(String(canonicalThreadId));
              const lastOut = db.prepare(`
                SELECT id FROM messages
                WHERE thread_id = ? AND is_outgoing = 1
                  AND COALESCE(timestamp_ms, 0) <= ?
                ORDER BY COALESCE(sequence_order, id) DESC LIMIT 1
              `).get(String(canonicalThreadId), incomingAt);
              if (lastOut && String(prevSeen?.last_seen_message_id || '') !== String(lastOut.id)) {
                db.prepare('UPDATE threads SET last_seen_message_id = ? WHERE id = ?').run(String(lastOut.id), String(canonicalThreadId));
                io.emit('THREAD_SEEN', { thread_id: String(canonicalThreadId), last_seen_message_id: String(lastOut.id) });
              }
            }
            if (isOutgoing) {
              if (isNewestInThread && m.content) {
                db.prepare('UPDATE threads SET last_message = ?, is_unread = 0, unread_manual = -1 WHERE id = ?').run(m.content, String(canonicalThreadId));
              } else {
                db.prepare('UPDATE threads SET is_unread = 0, unread_manual = -1 WHERE id = ?').run(String(canonicalThreadId));
              }
              io.emit('THREAD_UNREAD_CHANGED', { thread_id: String(canonicalThreadId), is_unread: 0, unread_manual: -1 });
            } else {
              const isFreshIncoming = (Date.now() - incomingAt) <= 5 * 60 * 1000;
              const operatorReadAt = Number(db.prepare('SELECT last_read_ts FROM threads WHERE id = ?').get(String(canonicalThreadId))?.last_read_ts || 0);
              const justReadByOperator = operatorReadAt > 0 && incomingAt <= operatorReadAt;
              if (isNewestInThread && isFreshIncoming && !justReadByOperator) {
                const activityIso = new Date(incomingAt).toISOString();
                db.prepare('UPDATE threads SET last_message = COALESCE(?, last_message), last_activity = ?, is_unread = 1, unread_manual = 1 WHERE id = ?')
                  .run(m.content || null, activityIso, String(canonicalThreadId));
                io.emit('THREAD_UNREAD_CHANGED', { thread_id: String(canonicalThreadId), is_unread: 1, unread_manual: 1, incoming_ts: incomingAt, last_activity: activityIso });
              } else if (isNewestInThread && m.content) {
                db.prepare('UPDATE threads SET last_message = ? WHERE id = ?').run(m.content, String(canonicalThreadId));
              }
            }
          }
          let directionWasUpdated = false;

          let mediaWasUpdated = false;

          let replyWasUpdated = false;

          if (!wasNewMessage) {
            // Messenger often mounts a video row before its durable URL/poster
            // is hydrated. Enrich the same native id instead of discarding it.
            const existingMedia = db.prepare(
              'SELECT attachment_id, media_type, media_url, local_media_path, content FROM messages WHERE fb_message_id = ?'
            ).get(stableMessageId);
            const incomingMediaType = String(m.media_type || 'text');
            const hasIncomingMedia = incomingMediaType !== 'text';
            const hasRicherMedia = Boolean(existingMedia && !existingMedia.attachment_id && hasIncomingMedia && (
              !existingMedia.media_type || existingMedia.media_type === 'text' ||
              (!existingMedia.media_url && m.media_url) ||
              (!existingMedia.local_media_path && m.local_media_path) ||
              (incomingMediaType === 'video' && /^(?:data:video\/|\/data\/media\/.*\.(?:mp4|webm|mov)$)/i.test(String(m.media_url || '')) && !/^(?:data:video\/|\/data\/media\/.*\.(?:mp4|webm|mov)$)/i.test(String(existingMedia.media_url || ''))) ||
              existingMedia.content === '👍'
            ));
            if (hasRicherMedia) {
              const mediaUpdate = db.prepare(`
                UPDATE messages SET
                  media_type = ?,
                  media_url = COALESCE(NULLIF(?, ''), media_url),
                  local_media_path = COALESCE(NULLIF(?, ''), local_media_path),
                  content = CASE
                    WHEN content = '👍' THEN COALESCE(NULLIF(?, ''), '')
                    WHEN COALESCE(content, '') = '' AND COALESCE(?, '') != '' THEN ?
                    ELSE content
                  END
                WHERE fb_message_id = ? AND attachment_id IS NULL
              `).run(incomingMediaType, m.media_url || null, m.local_media_path || null,
                m.content || null, m.content || null, m.content || null, stableMessageId);
              mediaWasUpdated = mediaUpdate.changes > 0;
            }
            // Row đã lưu trước khi có tính năng đồng bộ trả lời: backfill quote
            // khi lần quan sát sau mang kèm khối trích dẫn (giữ quote cũ nếu
            // đã có - COALESCE tránh ghi đè bằng rỗng).
            const incomingQuote = m.reply_quote_text ? String(m.reply_quote_text).trim().slice(0, 500) : '';
            if (incomingQuote) {
              try {
                const quoteUpdate = db.prepare(
                  'UPDATE messages SET reply_to_text = ? WHERE fb_message_id = ? AND (reply_to_text IS NULL OR TRIM(reply_to_text) = \'\')'
                ).run(incomingQuote, stableMessageId);
                replyWasUpdated = quoteUpdate.changes > 0;
                if (replyWasUpdated) {
                  const quoteTargetRow = db.prepare('SELECT id, timestamp_ms FROM messages WHERE fb_message_id = ?').get(stableMessageId);
                  if (quoteTargetRow) storeReplyTargetForRow(quoteTargetRow.id, m.thread_id, incomingQuote, quoteTargetRow.timestamp_ms);
                }
              } catch (quoteError) {
                console.warn('[WS] Backfill reply quote thất bại:', quoteError.message);
              }
            }
            // Tin đã tồn tại: nhờ ConversationRepository quyết định có cần nâng cấp
            // timestamp/is_outgoing không (logic dùng chung, có test riêng).
            const reconcile = ConversationRepository.reconcileExistingMessage(
              stableMessageId,
              {
                source: m.source,
                isOutgoing: directionStatus === 'pending' ? null : isOutgoing,
                direction_status: directionStatus,
                direction_confidence: m.direction_confidence,
                directionEvidence: m.direction_evidence || null,
                senderName: m.sender_name || null,
                tsMs,
                tsSource,
                createdAt
              },
              db
            );
            if (reconcile.reason === 'not_found') {
              break; // Duplicate vì client_message_id hoặc lý do khác
            }
            if (!reconcile.updated && !mediaWasUpdated && !replyWasUpdated) {
              console.log(`[WS] Bỏ qua tin nhắn đã tồn tại (fb_message_id: ${m.fb_message_id})`);
              break;
            }
            if (reconcile.timestampUpdated) {
              console.log(`[WS] ⏳ Nâng cấp Timestamp Rank cho fb_message_id ${m.fb_message_id}: ${reconcile.previousTimestampSource} -> ${tsSource}`);
            }
            if (reconcile.directionUpdated) {
              directionWasUpdated = true;
              syncDebug('WS_DIRECTION_UPDATED', {
                thread: String(m.thread_id),
                fb_message_id: String(m.fb_message_id || '').substring(0, 70),
                from: reconcile.previousIsOutgoing ? 1 : 0,
                to: isOutgoing ? 1 : 0,
                evidence: m.direction_evidence || null,
                source: m.source || null
              });
              console.log('[WS] Direction updated for message ' + m.fb_message_id + ': ' + (reconcile.previousIsOutgoing ? 1 : 0) + ' -> ' + (isOutgoing ? 1 : 0));
            }
            // Direction promotion is emitted so an already-open CRM thread can
            // move the bubble without inserting a duplicate message.
          }

          if (publishedLateHistory) realtimeMessageEmittedEarly = true;
          if (!publishedLateHistory && (wasNewMessage || directionWasUpdated || mediaWasUpdated || replyWasUpdated)) {
            const earlyPersistedMessage = db.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(stableMessageId);
            // Link share bi Messenger unfurl thanh tin media rieng (video/image
            // khong co noi dung) -> xoa tin link-text vua gui truoc do (cung
            // thread, <=3 phut, noi dung chi la URL) de khong hien 2 bong bong
            // cho cung mot noi dung (reproduced 2026-09-18).
            try {
              const newMt = String(earlyPersistedMessage.media_type || '').toLowerCase();
              const newContent = String(earlyPersistedMessage.content || '').trim();
              const newOutgoing = Number(earlyPersistedMessage.is_outgoing) === 1;
              if (newOutgoing && newMt === 'video' && !newContent) {
                // Tin unfurl gồm CẢ video row (rỗng content) LẪN image rows
                // mang content = link (media_type='image') - xóa TẤT CẢ tin
                // trước đó ≤3 phút có content là link, mọi media_type.
                const linkRows = db.prepare(`
                  SELECT id FROM messages
                  WHERE thread_id = ? AND is_outgoing = 1 AND content LIKE 'http%'
                    AND id != ?
                    AND datetime(created_at) >= datetime('now', '-3 minutes')
                  ORDER BY id DESC LIMIT 6
                `).all(earlyPersistedMessage.thread_id, earlyPersistedMessage.id);
                if (linkRows.length) {
                  // Chuyển URL của tin link vào tin media (bubble = ảnh/video +
                  // dòng link bấm được bên dưới), rồi xóa tin link trùng.
                  const keepUrl = String(linkRows[0].content || '').trim();
                  db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(keepUrl, earlyPersistedMessage.id);
                  const delStmt = db.prepare('DELETE FROM messages WHERE id = ?');
                  for (const lr of linkRows) delStmt.run(lr.id);
                  io.emit('THREAD_MESSAGES_UPDATED', { thread_id: earlyPersistedMessage.thread_id, account_id: targetAccountId || threadAccountId || m.account_id || ws.accountId || null });
                  console.log(`[LINK_MERGE] Unfurl: đã gộp ${linkRows.length} tin link, chuyển URL vào media #${earlyPersistedMessage.id}`);
                }
              }
            } catch (_) {}
            if (isOutgoing) {
              ConversationRepository.promoteThreadToInbox(earlyPersistedMessage?.thread_id || canonicalThreadId || m.thread_id, db, io);
            }
            const earlyTargetTid = earlyPersistedMessage?.thread_id || canonicalThreadId || m.thread_id;
            if (earlyTargetTid) {
              const earlyPreviewText = String(earlyPersistedMessage?.content || m.content || '').trim()
                || (String(earlyPersistedMessage?.media_type || m.media_type || '').toLowerCase() === 'video'
                  ? '[Video]'
                  : ((earlyPersistedMessage?.media_url || earlyPersistedMessage?.attachment_id || m.media_url || String(m.media_type || '').toLowerCase() === 'image')
                    ? '[Ảnh]'
                    : null));
              const earlyTs = Number(tsMs) > 0 ? Number(tsMs) : Date.now();
              ConversationRepository.alignThreadActivity(earlyTargetTid, earlyPreviewText, earlyTs, db);
            }
            const earlyThread = db.prepare(`
              SELECT t.id, t.external_thread_id, t.account_id, t.contact_name, c.avatar_url,
                     t.last_message, t.last_activity, t.is_unread, t.last_read_ts, t.inbox_folder, t.source_id
              FROM threads t
              LEFT JOIN contacts c ON c.thread_id = t.id
              WHERE t.id = ?
            `).get(earlyPersistedMessage?.thread_id || canonicalThreadId || m.thread_id);
            if (earlyPersistedMessage) {
              io.emit('NEW_MESSAGE', {
                ...m,
                ...earlyPersistedMessage,
                account_id: targetAccountId || threadAccountId || m.account_id || ws.accountId || null,
                // Avatar thành viên nhóm đi trong member_avatar (payload observer)
                // - map sang field client MessageBubble đang đọc để bubble mới
                // hiện avatar ngay, không chờ đợt refetch sau khi tải file local.
                sender_avatar: m.member_avatar || undefined,
                timestamp_ms: tsMs,
                timestamp_source: tsSource,
                created_at: createdAt,
                is_outgoing: !!isOutgoing,
                direction_status: directionStatus,
                thread_summary: earlyThread || null
              });
              realtimeMessageEmittedEarly = true;
            }
          }
          // Update contact name if provided and not yet properly set
          if (m.contact_name && !isInvalidContactName(m.contact_name)) {
            const cleanName = m.contact_name.trim();
            const existing = db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(m.thread_id);
            if (!existing || isInvalidContactName(existing.contact_name) || (existing.contact_name || '').startsWith('Khách hàng')) {
              db.prepare('UPDATE threads SET contact_name = ? WHERE id = ?').run(cleanName, m.thread_id);
              db.prepare(`
                INSERT INTO contacts (thread_id, name)
                VALUES (?, ?)
                ON CONFLICT(thread_id) DO UPDATE SET name = excluded.name
              `).run(m.thread_id, cleanName);
              io.emit('CONTACT_UPDATED', { thread_id: m.thread_id, name: cleanName });
            }
          }

          // Avatar backfill: apply regardless of whether this message is a brand-new
          // insert or a re-scan of an existing one, so a thread whose messages were
          // already stored before contact-avatar extraction existed still gets
          // corrected.
          const avatarData = m.avatar_base64 || m.avatar_url || m.contact_avatar || '';
          if (avatarData) {
            const existingContact = db.prepare('SELECT avatar_url FROM contacts WHERE thread_id = ?').get(m.thread_id);
            if (!existingContact || !existingContact.avatar_url) {
              try {
                const localAvatarPath = await saveAvatarFromBase64OrUrl(avatarData, m.thread_id);
                if (localAvatarPath) {
                  const avatarResult = ConversationRepository.setContactAvatarIfMissing(m.thread_id, m.contact_name, localAvatarPath, db);
                  if (avatarResult.updated) {
                    io.emit('CONTACT_UPDATED', { thread_id: m.thread_id, avatar_url: localAvatarPath });
                  }
                }
              } catch (err) {
                console.warn('[WS] Avatar save failed:', err.message);
              }
            }
          }

          // Avatar thành viên NHÓM: tin đến kèm member_avatar (URL avatar nhỏ
          // cạnh bubble trong DOM). Tải nền, không chặn emit tin - client mở
          // thread sẽ refetch qua ping THREAD_MESSAGES_UPDATED khi file xong.
          const memberNameForAvatar = (!isOutgoing && String(m.member_name || '').trim()) || '';
          const memberAvatarData = memberNameForAvatar && String(m.member_avatar || '').startsWith('http')
            ? String(m.member_avatar)
            : '';
          if (memberNameForAvatar && memberAvatarData) {
            const hadMemberAvatar = !!db.prepare(
              'SELECT avatar_url FROM message_sender_avatars WHERE thread_id = ? AND sender_name = ?'
            ).get(m.thread_id, memberNameForAvatar)?.avatar_url;
            if (!hadMemberAvatar) {
              upsertMemberAvatar(m.thread_id, memberNameForAvatar, memberAvatarData).then((savedPath) => {
                if (savedPath) {
                  syncDebug('WS_MEMBER_AVATAR_SAVED', {
                    thread: m.thread_id,
                    sender_name: memberNameForAvatar
                  });
                  // Client chỉ merge messages kèm theo event này (không refetch
                  // REST) - phải emit lại snapshot enriched thì bubble đang mở
                  // mới đổi sang avatar thành viên vừa tải.
                  const refreshedRows = db.prepare(`
                    SELECT * FROM messages WHERE thread_id = ?
                    ORDER BY COALESCE(sequence_order, id) ASC, id ASC
                  `).all(m.thread_id);
                  io.emit('THREAD_MESSAGES_UPDATED', {
                    thread_id: m.thread_id,
                    account_id: targetAccountId || threadAccountId || m.account_id || ws.accountId || null,
                    messages: prepareMessagesForClient(refreshedRows)
                  });
                }
              });
            }
          }

          if (!wasNewMessage && !directionWasUpdated && !mediaWasUpdated) break; // Ignore a replay with no persisted change.
          if (wasNewMessage && !publishedLateHistory) ConversationRepository.touchThread(m.thread_id, m.content);

          // Auto Lead Extraction (avatar handled above, applies regardless of wasNewMessage)
          if (wasNewMessage && isConfirmedIncoming && m.content) {
            const { captureContactEmailIfEmpty } = require('../../../utils/leadExtractor');
            const emailCapture = captureContactEmailIfEmpty(db, {
              threadId: m.thread_id,
              contactName: m.contact_name,
              content: m.content
            });
            const { emails } = emailCapture;

            // Phone capture (spec 035): exact-prefix detection, immutable
            // evidence per candidate, fill-only contact phone (never
            // overwrites a manual/legacy/already-selected value). Runs
            // independently of email extraction above.
            const { threadId: capturedThreadId, createdCaptures } = PhoneCaptureService.processIncomingMessage({
              threadId: m.thread_id,
              accountId: targetAccountId,
              messageId: stableMessageId,
              content: m.content,
              messageTimestampMs: tsMs
            }, { database: db });

            if (emails.length > 0 || createdCaptures.length > 0) {
              // Kept additive/compatible with any existing LEAD_EXTRACTED
              // consumer - phones here are normalized capture values, not
              // raw regex matches.
              io.emit('LEAD_EXTRACTED', {
                thread_id: m.thread_id,
                phones: createdCaptures.map((c) => c.normalized_phone),
                emails
              });
            }
            if (emailCapture.changed && createdCaptures.length === 0) {
              io.emit('CONTACT_UPDATED', {
                thread_id: m.thread_id,
                email: emailCapture.savedEmail
              });
            }
            if (createdCaptures.length > 0) {
              // Publish campaign phone statistics immediately after durable
              // capture. Campaign automation below may wait for Messenger
              // acknowledgement and must not hold the statistics UI hostage.
              const capturedMessage = db.prepare('SELECT id FROM messages WHERE fb_message_id = ?').get(stableMessageId);
              if (capturedMessage?.id) {
                const immediateCampaignResponse = CampaignResponseStatsService.recordIncomingResponse({
                  messageId: capturedMessage.id,
                  threadId: m.thread_id,
                  accountId: targetAccountId || threadAccountId || null,
                  observedAtMs: tsMs || Date.parse(createdAt) || Date.now()
                }, db);
                if (immediateCampaignResponse) {
                  io.emit('CAMPAIGN_RESPONSE_UPDATED', {
                    ...immediateCampaignResponse,
                    thread_id: m.thread_id,
                    phone_captured: true
                  });
                }
              }

              // Global CRM rule is opt-in and applies to every genuine incoming
              // capture. A configured campaign policy runs immediately after it
              // and is the explicit per-campaign override when it has a target.
              const globalPhoneAutomation = GlobalPhoneAutomationService.applyCaptures(capturedThreadId, createdCaptures, db);
              if (globalPhoneAutomation.applied) {
                console.log(`[PhoneCapture] Global automation applied status ${globalPhoneAutomation.settings.status_id} for ${capturedThreadId}`);
              }

              // Includes the fully-resolved contact phone view so the
              // frontend can merge it directly without a round-trip fetch -
              // it needs this regardless of which thread is active, so the
              // background cache stays correct for whenever the operator
              // switches to it (contracts/phone-capture.md's contact payload shape).
              const phoneView = PhoneCaptureService.getContactPhoneView(capturedThreadId, db);
              io.emit('PHONE_CAPTURED', {
                thread_id: capturedThreadId,
                captures: createdCaptures.map((c) => ({
                  id: c.id,
                  normalized_phone: c.normalized_phone,
                  raw_phone: c.raw_phone,
                  message_id: c.message_id,
                  message_timestamp_ms: c.message_timestamp_ms,
                  selection_state: c.selection_state
                })),
                phone: phoneView.phone,
                phone_source: phoneView.phone_source,
                phone_captured_at: phoneView.phone_captured_at,
                phone_capture: phoneView.phone_capture,
                phone_candidates: phoneView.phone_candidates
              });
              const immediateContactPatch = GlobalPhoneAutomationService.getContactStatusPatch(capturedThreadId, db);
              io.emit('CONTACT_UPDATED', {
                thread_id: capturedThreadId,
                ...(immediateContactPatch || {}),
                ...(emailCapture.changed ? { email: emailCapture.savedEmail } : {})
              });

              // Campaign phone-capture policy (spec 035) - runs after the
              // capture is durably saved and broadcast, per the contract
              // ("invoke campaign reaction only after durable capture").
              // Awaited: thank_then_stop waits for its acknowledgement to
              // settle before stopping remaining work, so this can take up
              // to the poll timeout - acceptable here since it only runs for
              // the (rare) capture-bearing message, not every message.
              try {
                const affectedCampaignIds = await CampaignPhoneCaptureService.handleCaptures(capturedThreadId, createdCaptures, {
                  database: db,
                  capabilityOptions: getRichMessageCapabilityOptions()
                });
                for (const campaignId of affectedCampaignIds) {
                  CampaignEventService.emit(io, CampaignRepository.getCampaign(campaignId, db));
                }
                // Emit one authoritative post-policy view. The earlier
                // PHONE_CAPTURED event makes the number feel instant; this
                // complete patch is what makes every active panel, sidebar
                // chip and status filter converge after policy handling.
                const updatedContact = db.prepare(`
                  SELECT c.phone, c.phone_source, c.phone_captured_at,
                         c.status_id, ls.name AS status_name, ls.color AS status_color
                  FROM contacts c LEFT JOIN lead_statuses ls ON ls.id = c.status_id
                  WHERE c.thread_id = ?
                `).get(capturedThreadId);
                io.emit('CONTACT_UPDATED', { thread_id: capturedThreadId, ...updatedContact });
              } catch (err) {
                console.error('[PhoneCapture] Campaign policy application failed:', err.message);
              }
            }
          }

          if (wasNewMessage && isConfirmedIncoming) {
            followupService.restoreOnIncoming(m.thread_id);
          }

          // Emit payload đầy đủ lên frontend
          const persistedMessage = db.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(stableMessageId);
          if (wasNewMessage && isConfirmedIncoming && persistedMessage?.id) {
            const campaignResponse = CampaignResponseStatsService.recordIncomingResponse({
              messageId: persistedMessage.id,
              threadId: m.thread_id,
              accountId: targetAccountId || threadAccountId || null,
              observedAtMs: tsMs || Date.parse(createdAt) || Date.now()
            }, db);
            if (campaignResponse) {
              io.emit('CAMPAIGN_RESPONSE_UPDATED', {
                ...campaignResponse,
                thread_id: m.thread_id
              });
            }
          }
          if (isOutgoing) {
            ConversationRepository.promoteThreadToInbox(persistedMessage?.thread_id || canonicalThreadId || m.thread_id, db, io);
          }
          const realtimeThread = db.prepare(`
            SELECT t.id, t.external_thread_id, t.account_id, t.contact_name, c.avatar_url,
                   t.last_message, t.last_activity, t.is_unread, t.last_read_ts, t.inbox_folder, t.source_id
            FROM threads t
            LEFT JOIN contacts c ON c.thread_id = t.id
            WHERE t.id = ?
          `).get(persistedMessage?.thread_id || canonicalThreadId || m.thread_id);
          if (realtimeMessageEmittedEarly) {
            // The durable row was already published immediately after insert.
            // Keep the later enrichment/automation path from emitting it twice.
            if (msg.outbox_id && ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({
                type: 'BACKEND_OUTBOX_ACK',
                data: { outbox_id: String(msg.outbox_id) }
              }));
            }
            break;
          }
          const msgPayload = {
            ...m,
            ...(persistedMessage || {}),
            account_id: targetAccountId || threadAccountId || m.account_id || ws.accountId || null,
            timestamp_ms: tsMs,
            timestamp_source: tsSource,
            created_at: createdAt,
            is_outgoing: !!isOutgoing,
            direction_status: directionStatus,
            thread_summary: realtimeThread || null
          };
          console.log(`[WS] Emitting NEW_MESSAGE to Socket.io clients:`, JSON.stringify(msgPayload).substring(0, 200));
          io.emit('NEW_MESSAGE', msgPayload);

          if (persistedMessage?.id && persistedMessage.media_url &&
              persistedMessage.media_type && persistedMessage.media_type !== 'text' &&
              !persistedMessage.local_media_path) {
            inboundMediaHydration.hydrateRow(persistedMessage);
          }

          // ACK only after SQLite persistence and realtime emission completed.
          // The extension keeps the durable outbox row until this arrives, so
          // a socket drop between ws.send() and DB commit cannot lose a message.
          if (msg.outbox_id && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({
              type: 'BACKEND_OUTBOX_ACK',
              data: { outbox_id: String(msg.outbox_id) }
            }));
          }

          // Auto-Reply & AI
          if (wasNewMessage && isConfirmedIncoming) {
            const replied = await autoReplyEngine.processIncoming(m, sendViaExtension);
            if (!replied) {
              await aiMediator.processIncoming(m, sendViaExtension);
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

module.exports = { createNewMessageReceivedWsHandler };
