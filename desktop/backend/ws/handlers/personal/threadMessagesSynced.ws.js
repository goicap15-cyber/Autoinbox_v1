const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const mediaDownloader = require('../../../services/RobustMediaDownloader');
const { sanitizeLog, syncDebug } = require('../../../runtime/runtimeContext');

function createThreadMessagesSyncedWsHandler(ctx) {
  const needsTailSync = require('./personalTailCheck').createTailCheck();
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
        case 'THREAD_MESSAGES_SYNCED': {
          const { account_id, thread_id, messages, reason, mode, cursor, checkpoint, fetched_count, scroll_delta, page_id, promoted_to_inbox, header_avatar_url } = msg.data;
          if (!page_id && account_id) {
            const { isAccountSyncPausedForPin } = require('../../../utils/accountPinGate');
            if (isAccountSyncPausedForPin(account_id)) {
              console.log(`[WS] ⏸️ Tạm bỏ qua THREAD_MESSAGES_SYNCED cho account=${account_id} thread=${thread_id} (Chrome đang đòi mã PIN).`);
              break;
            }
          }
          const tailTarget = !reason && !page_id && account_id && ['initial','ondemand_initial','incremental','crm_navigation'].includes(mode)
            ? db.prepare('SELECT last_message, last_activity, external_thread_id, thread_url, contact_name FROM threads WHERE id = ? AND account_id = ?').get(thread_id, account_id)
            : null;
          const routeDetail = msg.data?.route_detail ? ` | header="${String(msg.data.route_detail).slice(0, 80)}"` : '';
          console.log(`[WS] THREAD_MESSAGES_SYNCED: thread=${thread_id} mode=${mode||'full'} count=${messages?.length || 0}${reason ? ` reason=${reason}` : ''}${reason === 'thread_route_mismatch' ? routeDetail : ''}`);
          // Phase C (2026-10-01): ket qua ve = kenh dispatch song 2 chieu, reset
          // bo dem stall (ca count=0 deu tinh - diem quan trong la tin di va ve).
          dispatchStallWatchdog.noteResult(String(account_id || ws.accountId || ''));
          // 2026-10-03: ket qua thanh cong khong mang reason; terminal signal
          // that su nam o checkpoint. no_scroll_growth = vong cuon het ngan
          // sach ma DOM khong moc them; boundary_reached = cham het lich su.
          // Truoc day ca hai deu roi vao null -> scheduler replay vo han moi
          // ~2s (reproduce: crm_scroll_older_replay chay 90s lien, nghẽn CRM).
          const checkpointStopReason = checkpoint ? String(checkpoint.stop_reason || '') : '';
          const schedulerResultReason = reason
            || (checkpointStopReason === 'no_scroll_growth' ? 'no_scroll_growth' : null)
            || (checkpoint && checkpoint.boundary_reached ? 'reached_top' : null);
          InboxSyncScheduler.markThreadSyncResult(account_id, thread_id, schedulerResultReason, page_id || null);

          if (reason) {
            syncDebug('HISTORY_FAILED', { thread: String(thread_id), mode: mode || 'full', reason });
            const HistorySyncManager = require('../../../services/HistorySyncManager');
            const NAV_RACE_REASONS = new Set(['navigation_superseded', 'thread_changed_after_parse']);
            const persistedRows = db.prepare(`
              SELECT * FROM messages WHERE thread_id = ?
              ORDER BY COALESCE(sequence_order, id) ASC, id ASC
            `).all(thread_id);
            const effectiveStatus = (NAV_RACE_REASONS.has(reason) && persistedRows.length > 0) ? 'PARTIAL' : 'FAILED';
            HistorySyncManager.updateSyncStatus(thread_id, effectiveStatus, null, effectiveStatus === 'PARTIAL' ? null : reason);
            console.log(`[WS] History sync ${effectiveStatus.toLowerCase()} for thread=${thread_id} reason=${reason}`);

            // Always finish the CRM request, even when Facebook navigation or
            // its virtualized DOM was not ready. Keep all persisted messages.
            io.emit('THREAD_MESSAGES_UPDATED', {
              thread_id,
              account_id,
              messages: prepareMessagesForClient(persistedRows),
              authoritative: true,
              sync_status: effectiveStatus,
              sync_error: effectiveStatus === 'PARTIAL' ? null : reason
            });
            // marker_mismatch/sidebar_mismatch/no_rows/no_main_container/thread_changed_after_parse are DOM-timing
            // flukes that usually clear up on their own; error_screen means Facebook
            // itself is blocking the content, which is permanent and must not retry.
            const TRANSIENT_REASONS = new Set(['marker_mismatch', 'sidebar_mismatch', 'no_rows', 'no_main_container', 'url_mismatch', 'navigation_superseded', 'thread_changed_after_parse', 'empty_script_result', 'rows_settling']);
            // Navigation-lock rejections are temporary by design: the extension
            // holds the history/Business Suite tab on the thread the operator just
            // clicked for a 30s window. Retrying while that window is still open
            // is pointless, so these use a backoff that lands after it expires.
            const LOCK_WINDOW_REASONS = new Set(['navigation_locked_by_user_selection', 'page_locked_by_user_action']);
            const LOCK_WINDOW_BACKOFF_MS = [6000, 12000, 20000];
            // 2026-09-29: thread Page CHUA TUNG CO DU LIEU (msgs=0) that bai voi
            // thread_route_mismatch / extension_history_timeout khi xac minh
            // danh tinh hoi thoai lanh (chua tung mo) - mark vinh vien lam hoi
            // thoai moi treo trong mai (reproduce: Vung Vu Vuong page 768).
            // Chi 2 reason nay duoc retry khi thread con trong; thread da co
            // du lieu giu nguyen chinh sach cu de tranh tai quet vo ich.
            const COLD_RETRYABLE_REASONS = new Set(['thread_route_mismatch', 'extension_history_timeout']);
            const coldThreadNoMessages = COLD_RETRYABLE_REASONS.has(reason)
              && persistedRows.length === 0;
            const bypassNavAwayGuard = LOCK_WINDOW_REASONS.has(reason)
              || (NAV_RACE_REASONS.has(reason) && mode === 'incremental');
            if (TRANSIENT_REASONS.has(reason) || coldThreadNoMessages || LOCK_WINDOW_REASONS.has(reason)) {
              const scheduled = HistorySyncRetryPolicy.scheduleRetry(account_id, thread_id, () => {
                // A retry also performs tab navigation. Default transient retries
                // are cancelled when the operator has since clicked a different
                // thread (navigated_away guard). Lock-window & incremental nav-race
                // retries bypass that guard so incoming messages are never dropped.
                const extWs = extensionConnections.get(account_id);
                if (!extWs || extWs.readyState !== WebSocket.OPEN) {
                  console.warn(`[HISTORY_SYNC_RETRY_SKIPPED] thread=${thread_id} reason=extension_not_ready`);
                  return;
                }
                const threadRow = db.prepare('SELECT external_thread_id, thread_url, contact_name FROM threads WHERE id = ?').get(thread_id);
                const pageSource = ConversationRepository.getThreadSource(thread_id);
                InboxSyncScheduler.enqueueThreadSync({
                  account_id,
                  thread_id,
                  external_thread_id: threadRow?.external_thread_id || thread_id,
                  thread_url: threadRow?.thread_url || null,
                  page_id: pageSource?.pageId || null,
                  contact_name: threadRow?.contact_name || null,
                  reason: 'history_retry',
                  priority: 'normal',
                  sync_mode: mode,
                  allow_navigation: true
                });
                console.log(`[WS] Enqueued retry sync tin nhắn cho thread ${thread_id} (account ${account_id}) mode=${mode}`);
              }, LOCK_WINDOW_REASONS.has(reason) ? LOCK_WINDOW_BACKOFF_MS : null, bypassNavAwayGuard);
              if (!scheduled) {
                console.log(`[WS] Không retry điều hướng thread ${thread_id} (reason=${reason}, đã hết lượt); chờ click/yêu cầu mới.`);
              }
            } else {
              console.log(`[WS] Không retry điều hướng thread ${thread_id} (reason=${reason}, lỗi vĩnh viễn); chờ click/yêu cầu mới.`);
            }
            return; // Không ghi đè hoặc emit UI
          }

          HistorySyncRetryPolicy.cancelRetry(thread_id);

          if (!page_id && header_avatar_url && typeof saveAvatarFromBase64OrUrl === 'function') {
            saveAvatarFromBase64OrUrl(header_avatar_url, String(thread_id)).then((localFilename) => {
              if (!localFilename) return;
              try {
                const cur = db.prepare('SELECT avatar_url FROM contacts WHERE thread_id = ?').get(String(thread_id));
                if (cur?.avatar_url !== localFilename) {
                  db.prepare('UPDATE contacts SET avatar_url = ? WHERE thread_id = ?').run(localFilename, String(thread_id));
                  io.emit('THREAD_LIST_UPDATED', { thread_id: String(thread_id), account_id, avatar_url: localFilename });
                }
              } catch (_) {}
            }).catch(() => {});
          }

          const HistorySyncManager = require('../../../services/HistorySyncManager');
          let resolvedSyncStatus = null;
          
          if (Array.isArray(messages) && messages.length > 0) {
            let validMessages = messages.map(m => {
              // Keep occurrence IDs intact: the repository merges only proven
              // duplicates, after checking media, quotes and deferred bases.
              let nextMediaUrl = m.media_url || null;
              let nextLocalMediaPath = m.local_media_path || null;
              if (typeof nextMediaUrl === 'string' && /^data:(?:image|video|audio)\//i.test(nextMediaUrl)) {
                const savedDataPath = mediaDownloader.saveDataUrlMedia(thread_id, nextMediaUrl, m.media_type || (nextMediaUrl.startsWith('data:video/') ? 'video' : 'image'));
                if (savedDataPath) {
                  nextLocalMediaPath = savedDataPath;
                  nextMediaUrl = savedDataPath;
                }
              }
              const rawLiteral = String(m.content || '').trim();
              const isVerifiedStatusLiteral = Boolean(
                m.is_verified_literal
                && /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i.test(rawLiteral)
              );
              let cleaned = isVerifiedStatusLiteral ? rawLiteral : cleanMessageText(m.content);
              if ((nextMediaUrl || (m.media_type && m.media_type !== 'text')) && cleaned) {
                const capLow = cleaned.trim().toLocaleLowerCase('vi-VN');
                const badCaps = [m.member_name, m.sender_name, m.contact_name, 'tôi', 'bạn', 'you', 'bệnh viện']
                  .map((v) => String(v || '').trim().toLocaleLowerCase('vi-VN'))
                  .filter(Boolean);
                if (badCaps.includes(capLow)) cleaned = '';
              }
              return { ...m, media_url: nextMediaUrl, local_media_path: nextLocalMediaPath, content: cleaned };
            })
              .filter(m => {
                if (String(m.thread_id || thread_id) !== String(thread_id)) return false;
                if (!isRenderableStoredMessage(m)) return false;
                if (isRecentOutgoingTextEcho(thread_id, m, db)) {
                  console.log(`[WS] History Guard: skip CRM outbound text echo parsed as incoming: thread=${thread_id} content="${sanitizeLog(m.content, 60)}"`);
                  return false;
                }
                // Group chat name fragment: incoming text identical to its own
                // sender label is DOM chrome, not a message.
                if (!m.is_outgoing && !m.is_verified_literal && String(m.member_name || '').trim()
                  && String(m.content || '').trim().toLowerCase() === String(m.member_name).trim().toLowerCase()) {
                  console.log(`[WS] History Guard: skip group name fragment: thread=${thread_id} name="${sanitizeLog(m.member_name, 40)}"`);
                  return false;
                }
                return true;
              });

            // A successful image/video send may first return through the
            // on-demand history scraper instead of the realtime observer.
            // Confirm the CRM-owned pending row here and do not persist a
            // second Facebook echo row; otherwise the timeout marks it failed
            // and a manual retry sends the same media again.
            const isHistoricalCrawlMode = ['ondemand_older', 'deep_backfill', 'bulk_full'].includes(String(mode || ''));
            validMessages = validMessages.filter((historyMessage) => {
              if (isHistoricalCrawlMode) return true;
              const mediaType = String(historyMessage.media_type || 'text').toLowerCase();
              if (!historyMessage.is_outgoing || !['image', 'video'].includes(mediaType) || !historyMessage.fb_message_id) {
                return true;
              }
              const sfTs = ConversationRepository.extractSnowflakeTimestampMs(historyMessage.fb_message_id);
              const observationTime = sfTs > 0
                ? sfTs
                : (Number(historyMessage.timestamp_ms) || 0);
              if (observationTime <= 0) return true;
              const confirmation = OutboundConfirmationService.confirmObservation({
                threadId: thread_id,
                fbMessageId: historyMessage.fb_message_id,
                isOutgoing: true,
                mediaType,
                content: historyMessage.content || '',
                observedAt: observationTime,
                confirmationSource: 'personal_dom'
              }, { database: db });
              if (confirmation.matched) {
                const confirmedMessage = db.prepare('SELECT * FROM messages WHERE id = ?').get(confirmation.message_id);
                io.emit('MESSAGE_SENT', {
                  thread_id,
                  client_message_id: confirmation.client_message_id,
                  fb_message_id: confirmation.fb_message_id,
                  status: 'sent'
                });
                if (confirmedMessage) io.emit('NEW_MESSAGE', withAttachmentAccessUrl({
                  ...confirmedMessage,
                  status: 'sent'
                }));
                console.log('[OUTBOUND_TRACE]', JSON.stringify({
                  stage: 'BACKEND_HISTORY_MEDIA_CONFIRMED',
                  thread_id: String(thread_id),
                  client_message_id: confirmation.client_message_id,
                  fb_message_id: confirmation.fb_message_id,
                  media_type: mediaType,
                  at: new Date().toISOString()
                }));
                return false;
              }
              return true;
            });

            const threadRow = db.prepare('SELECT id, account_id FROM threads WHERE id = ?').get(thread_id);
            if (!threadRow) {
              ConversationRepository.upsertThread({
                id: String(thread_id),
                account_id,
                contact_name: 'Khách hàng',
                is_unread: false
              });
            }
            
            const sequenceBounds = db.prepare(`
              SELECT MIN(COALESCE(sequence_order, id)) AS min_sequence,
                     MAX(COALESCE(sequence_order, id)) AS max_sequence
              FROM messages WHERE thread_id = ?
            `).get(thread_id);
            const existingSequences = new Map(db.prepare(
              'SELECT fb_message_id, COALESCE(sequence_order, id) AS sequence_order FROM messages WHERE thread_id = ?'
            ).all(thread_id).map((row) => [String(row.fb_message_id || ''), Number(row.sequence_order)]));
            let olderSequence = Number(sequenceBounds?.min_sequence || 0) - validMessages.length - 1;
            let newerSequence = Number(sequenceBounds?.max_sequence || 0);
            const { isOlderHistoryBatch } = require('../../../services/HistoryViewportDirection');
            const isOlderBatch = isOlderHistoryBatch(mode, scroll_delta);
            // Preserve the order of a partially mounted Facebook window. New
            // rows can sit between two messages already stored; appending all
            // of them after max_sequence is what previously moved incoming
            // messages to the wrong place. Fractional ranks are supported by
            // SQLite and let us insert between stable anchors without
            // rewriting any existing row.
            const nextKnownSequence = new Array(validMessages.length).fill(null);
            let upcomingKnown = null;
            for (let index = validMessages.length - 1; index >= 0; index--) {
              const known = existingSequences.get(String(validMessages[index].fb_message_id || ''));
              if (Number.isFinite(known)) upcomingKnown = known;
              nextKnownSequence[index] = upcomingKnown;
            }
            let previousKnown = null;
            const sequencedMessages = validMessages.map((message, index) => {
              const existingSequence = existingSequences.get(String(message.fb_message_id || ''));
              let sequenceOrder = existingSequence;
              if (Number.isFinite(existingSequence)) {
                previousKnown = existingSequence;
              } else {
                const nextKnown = nextKnownSequence[index];
                let segmentLength = 1;
                while (index + segmentLength < validMessages.length
                  && !Number.isFinite(existingSequences.get(String(validMessages[index + segmentLength].fb_message_id || '')))) {
                  segmentLength += 1;
                }
                if (Number.isFinite(previousKnown) && Number.isFinite(nextKnown) && nextKnown > previousKnown) {
                  sequenceOrder = previousKnown + (nextKnown - previousKnown) / (segmentLength + 1);
                  previousKnown = sequenceOrder;
                } else if (Number.isFinite(nextKnown)) {
                  sequenceOrder = nextKnown - segmentLength;
                  previousKnown = sequenceOrder;
                } else if (Number.isFinite(previousKnown)) {
                  // A partial window can omit the existing tail. Do not reuse its ranks.
                  sequenceOrder = Math.max(previousKnown, newerSequence) + 1;
                  previousKnown = sequenceOrder;
                  newerSequence = Math.max(newerSequence, sequenceOrder);
                } else {
                  sequenceOrder = isOlderBatch ? ++olderSequence : ++newerSequence;
                  previousKnown = sequenceOrder;
                }
              }
              return {
                ...message,
                account_id,
                sequence_order: sequenceOrder,
                timestamp_source: message.timestamp_source || 'fallback'
              };
            });
            // Avatar thành viên nhóm từ lịch sử: gom theo tên (một thành viên
            // nhắn nhiều tin chỉ tải 1 lần) rồi lưu song song trước khi persist
            // để emit cuối cùng đã kèm avatar qua prepareMessagesForClient.
            const memberAvatarJobs = new Map();
            for (const historyMessage of validMessages) {
              const historyMemberName = String(historyMessage.member_name || '').trim();
              const historyMemberAvatar = String(historyMessage.member_avatar || '');
              if (Number(historyMessage.is_outgoing) === 1 || !historyMemberName || !historyMemberAvatar.startsWith('http')) continue;
              if (!memberAvatarJobs.has(historyMemberName)) memberAvatarJobs.set(historyMemberName, historyMemberAvatar);
            }
            if (memberAvatarJobs.size > 0) {
              await Promise.all([...memberAvatarJobs].map(([historyMemberName, historyMemberAvatar]) =>
                upsertMemberAvatar(thread_id, historyMemberName, historyMemberAvatar)));
            }
            // Nhìn được payload history crawler thực sự trả về - chẩn đoán
            // chiều tin bị lưu sai (2026-11-03).
            syncDebug('HISTORY_BATCH', {
              thread: String(thread_id),
              mode,
              count: validMessages.length,
              sample: validMessages.slice(0, 14).map((mm) => ({
                id: String(mm.fb_message_id || '').slice(0, 44),
                out: mm.is_outgoing ? 1 : 0,
                name: String(mm.member_name || '').slice(0, 24),
                text: String(mm.content || '').slice(0, 24)
              }))
            });
            const persistence = ConversationRepository.saveMessagesTransaction(thread_id, sequencedMessages);
            if (!isOlderBatch && validMessages.length > 0) {
              try {
                db.prepare(`
                  DELETE FROM messages
                  WHERE thread_id = ?
                    AND fb_message_id LIKE 'sidebar_preview_%'
                    AND COALESCE(timestamp_ms, 0) <= ?
                `).run(String(thread_id), Date.now() - 1500);
              } catch (_) {}
            }
            // H5 (2026-11-09): quote reply của batch giờ được persist vào
            // reply_to_text - map ngay reply_to_id/sender_name để UI hiện
            // "Trả lời tin nhắn của X" + bấm-lướt mà không đợi sweep startup.
            for (const quotedMsg of sequencedMessages) {
              const quotedText = String(quotedMsg.reply_quote_text || '').trim();
              if (!quotedText) continue;
              const quotedMid = String(quotedMsg.fb_message_id || quotedMsg.messageId || quotedMsg.client_message_id || '')
                .replace(/__bubble_\d+$/, '');
              if (!quotedMid) continue;
              const quotedRow = db.prepare('SELECT id, timestamp_ms FROM messages WHERE thread_id = ? AND fb_message_id = ? LIMIT 1')
                .get(thread_id, quotedMid);
              if (quotedRow) storeReplyTargetForRow(Number(quotedRow.id), thread_id, quotedText, Number(quotedRow.timestamp_ms || 0));
            }
            // History may arrive after realtime already confirmed the local
            // attachment row. Collapse the late Facebook base/_media echo in
            // the same sync window so the UI never renders two copies until
            // the next REST reload.
            // History is also the recovery path when the realtime observer is
            // starved during a campaign. Attribute each newly persisted
            // incoming row first; only an attributed current-campaign reply is
            // allowed to capture a phone, so old history cannot pollute CRM.
            const historyInsertedRows = persistence.insertedIds.length
              ? db.prepare(`
                  SELECT * FROM messages
                  WHERE thread_id = ? AND fb_message_id IN (${persistence.insertedIds.map(() => '?').join(',')})
                    AND is_outgoing = 0
                `).all(thread_id, ...persistence.insertedIds)
              : [];
            const { captureContactEmailIfEmpty } = require('../../../utils/leadExtractor');
            for (const incomingRow of historyInsertedRows) {
              const observedAtMs = Number(incomingRow.timestamp_ms) || Date.parse(incomingRow.created_at || '') || Date.now();
              const campaignResponse = CampaignResponseStatsService.recordIncomingResponse({
                messageId: incomingRow.id,
                threadId: thread_id,
                accountId: account_id,
                observedAtMs
              }, db);
              const emailCapture = captureContactEmailIfEmpty(db, {
                threadId: thread_id,
                content: incomingRow.content
              });
              const { threadId: capturedThreadId, createdCaptures } = PhoneCaptureService.processIncomingMessage({
                threadId: thread_id,
                accountId: account_id,
                messageId: incomingRow.fb_message_id,
                content: incomingRow.content,
                messageTimestampMs: observedAtMs
              }, { database: db });
              if (emailCapture.emails.length > 0 || createdCaptures.length > 0) {
                io.emit('LEAD_EXTRACTED', {
                  thread_id,
                  phones: createdCaptures.map((c) => c.normalized_phone),
                  emails: emailCapture.emails
                });
              }
              if (createdCaptures.length > 0) {
                const globalPhoneAutomation = GlobalPhoneAutomationService.applyCaptures(capturedThreadId, createdCaptures, db);
                if (globalPhoneAutomation.applied) {
                  console.log(`[PhoneCapture] History sync global automation applied status ${globalPhoneAutomation.settings.status_id} for ${capturedThreadId}`);
                }
                const phoneView = PhoneCaptureService.getContactPhoneView(capturedThreadId, db);
                io.emit('PHONE_CAPTURED', {
                  thread_id: capturedThreadId,
                  captures: createdCaptures,
                  phone: phoneView.phone,
                  phone_source: phoneView.phone_source,
                  phone_captured_at: phoneView.phone_captured_at,
                  phone_category: phoneView.phone_category,
                  phone_category_label: phoneView.phone_category_label,
                  phone_capture: phoneView.phone_capture,
                  phone_candidates: phoneView.phone_candidates
                });
                const historyContactPatch = GlobalPhoneAutomationService.getContactStatusPatch(capturedThreadId, db);
                io.emit('CONTACT_UPDATED', {
                  thread_id: capturedThreadId,
                  ...(historyContactPatch || {}),
                  ...(emailCapture.changed ? { email: emailCapture.savedEmail } : {})
                });
              } else if (emailCapture.changed) {
                io.emit('CONTACT_UPDATED', {
                  thread_id,
                  email: emailCapture.savedEmail
                });
              }
              if (campaignResponse) {
                io.emit('CAMPAIGN_RESPONSE_UPDATED', {
                  ...campaignResponse,
                  thread_id,
                  phone_captured: createdCaptures.length > 0,
                  recovered_from_history: true
                });
              }
            }
            // Tin khách VỪA nhắn (trong 10 phút) mà chỉ đến được qua sync lịch
            // sử - kênh realtime lỡ mất vì tab Facebook đang đậu đúng thread
            // đó nên Facebook tự đánh dấu đã đọc. Bật chưa đọc + phát socket
            // để hội thoại được đẩy lên đầu danh sách ngay.
            const historyReadState = db.prepare('SELECT unread_manual, COALESCE(last_read_ts, 0) AS last_read_ts FROM threads WHERE id = ?').get(thread_id);
            const lastReadTs = Number(historyReadState?.last_read_ts || 0);
            const hasIncomingNewerThanRead = historyInsertedRows.some((r) => {
              const atMs = Number(r.timestamp_ms) || Date.parse(r.created_at || '') || 0;
              if (atMs < Date.now() - 10 * 60 * 1000) return false;
              return lastReadTs > 0
                ? atMs > lastReadTs
                : Number(historyReadState?.unread_manual || 0) === 0;
            });
            if (hasIncomingNewerThanRead) {
              const incomingTs = historyInsertedRows.reduce((max, r) => Math.max(max, Number(r.timestamp_ms) || Date.parse(r.created_at || '') || 0), 0);
              const bumpedIso = new Date().toISOString();
              db.prepare('UPDATE threads SET is_unread = 1, unread_manual = 1, last_activity = CURRENT_TIMESTAMP WHERE id = ?').run(thread_id);
              io.emit('THREAD_UNREAD_CHANGED', { thread_id: String(thread_id), is_unread: 1, unread_manual: 1, from_history: true, incoming_ts: incomingTs, last_activity: bumpedIso });
              const latestFreshIncoming = [...historyInsertedRows]
                .reverse()
                .find((r) => {
                  const atMs = Number(r.timestamp_ms) || Date.parse(r.created_at || '') || 0;
                  return atMs >= Date.now() - 10 * 60 * 1000 && (lastReadTs <= 0 || atMs > lastReadTs);
                });
              if (latestFreshIncoming) {
                const bodyText = String(latestFreshIncoming.content || '').trim()
                  || (latestFreshIncoming.media_type === 'image' ? '[Hình ảnh]'
                    : latestFreshIncoming.media_type === 'video' ? '[Video]'
                    : latestFreshIncoming.media_type === 'voice' || latestFreshIncoming.media_type === 'audio' ? '[Tin nhắn thoại]'
                    : latestFreshIncoming.media_type === 'call' ? '[Cuộc gọi]'
                    : '[Tệp đính kèm]');
                io.emit('INCOMING_DESKTOP_NOTIFY', {
                  thread_id: String(thread_id),
                  account_id: account_id || null,
                  fb_message_id: latestFreshIncoming.fb_message_id || null,
                  sender_name: latestFreshIncoming.sender_name || null,
                  body: bodyText,
                  is_page: Boolean(isPageSync),
                });
              }
            }
            const collapsedMediaCompanions = OutboundDomCorrelationService.collapseStoredMediaCompanions(db, thread_id);
            const collapsedTemporaryIds = OutboundDomCorrelationService.collapseStoredTemporaryIdUpgrades(db, thread_id);
            // Chỉ chạy normalizeMessageSequence khi còn dòng chưa có sequence_order
            // hoặc có tin facebook_payload bị đảo lệch > 5 phút (tránh phá lệch
            // giờ đồng hồ nhỏ < 5 phút giữa các thành viên), rồi mới chạy
            // reconcileObservedDomSequence để khóa cứng thứ tự DOM thực tế.
            const hasUnsequencedOrLargeInversion = db.prepare(`
              SELECT 1 FROM messages WHERE thread_id = ? AND (sequence_order IS NULL OR sequence_order <= 0)
              UNION ALL
              SELECT 1 FROM messages m1
              JOIN messages m2 ON m2.thread_id = m1.thread_id
              WHERE m1.thread_id = ?
                AND m1.timestamp_source = 'facebook_payload' AND m2.timestamp_source = 'facebook_payload'
                AND m1.timestamp_ms > 0 AND m2.timestamp_ms > 0
                AND COALESCE(m1.sequence_order, m1.id) < COALESCE(m2.sequence_order, m2.id)
                AND m1.timestamp_ms > m2.timestamp_ms + 300000
              LIMIT 1
            `).get(thread_id, thread_id);
            if (hasUnsequencedOrLargeInversion) {
              ConversationRepository.normalizeMessageSequence(thread_id, db);
            }
            const reconciledDomRows = ConversationRepository.reconcileObservedDomSequence(thread_id, sequencedMessages, db);
            if (collapsedMediaCompanions || collapsedTemporaryIds) {
              console.log('[OUTBOUND_TRACE]', JSON.stringify({
                stage: 'BACKEND_HISTORY_MEDIA_ECHO_COLLAPSED',
                thread_id: String(thread_id),
                  media_companions: collapsedMediaCompanions,
                  temporary_ids: collapsedTemporaryIds,
                  reordered_dom_rows: reconciledDomRows,
                at: new Date().toISOString()
              }));
            }
            // Publish the snapshot immediately. Persisting Facebook media is
            // background work; a large or expired video URL must not block
            // history sync or the outbound composer.
            inboundMediaHydration.hydrateThread(thread_id);
            const deltaIds = [...persistence.insertedIds, ...persistence.updatedIds];
            const fetchedTotal = Number.isFinite(Number(fetched_count)) ? Number(fetched_count) : messages.length;
            const skippedTotal = Math.max(0, fetchedTotal - deltaIds.length);
            console.log(`[WS] Diagnostics thread=${thread_id}: fetched=${fetchedTotal} inserted=${persistence.insertedIds.length} updated=${persistence.updatedIds.length} skipped=${skippedTotal}`);

            if (checkpoint) {
              resolvedSyncStatus = HistorySyncManager.resolveStatusFromCheckpoint(checkpoint);
              HistorySyncManager.updateSyncStatus(thread_id, resolvedSyncStatus, checkpoint);
              console.log(`[WS] History sync status thread=${thread_id}: ${resolvedSyncStatus} (stop_reason=${checkpoint.stop_reason || 'n/a'})`);
            }

            // Chỉ touch thread bằng tin có GIỜ THẬT: tin ts=0 (DOM chưa hydrate
            // nhãn giờ) có created_at = giờ quét, không được đè last_activity
            // giờ thật (cùng họ Fix 4; reproduce 2026-11-08: last_activity nhảy
            // 16:24 trong khi tin mới nhất thật chỉ 12:18). alignThreadActivity
            // thay touchThreadFromHistory để vừa tiến theo tin thật vừa kéo lùi
            // last_activity đã bị dán giờ-quét (chênh > 5 phút).
            const latest = validMessages.reduce((currentLatest, candidate) => {
              const candidateTime = Number(candidate.timestamp_ms) || 0;
              if (candidateTime <= 0) return currentLatest;
              if (!currentLatest) return candidate;
              return candidateTime >= (Number(currentLatest.timestamp_ms) || 0) ? candidate : currentLatest;
            }, null);
            if (latest) {
              const latestText = String(latest.content || '').trim();
              const latestMediaType = String(latest.media_type || '').toLowerCase();
              const latestPreview = latestText
                || (latestMediaType === 'video'
                  ? '[Video]'
                  : ((latestMediaType === 'image' || latest.media_url || latest.attachment_id)
                    ? '[Ảnh]'
                    : (latestMediaType === 'audio'
                      ? '[Âm thanh]'
                      : (latestMediaType === 'file' ? '[Tệp đính kèm]' : null))));
              ConversationRepository.alignThreadActivity(thread_id, latestPreview, Number(latest.timestamp_ms));
            }

            if (deltaIds.length === 0) {
              // Overlapping virtual pages can contain only rows already in
              // SQLite. The checkpoint may still have advanced, so keep the
              // continuation state machine alive instead of leaving the
              // thread permanently PARTIAL/spinning.
              console.log(`[WS] History page contained no DB delta; continue checkpoint evaluation thread=${thread_id}`);
            }
            // Refresh the CRM from the authoritative DB snapshot after every
            // user-requested history page, including an overlap-only page.
            const syncedRows = db.prepare(`
              SELECT * FROM messages WHERE thread_id = ?
              ORDER BY COALESCE(sequence_order, id) ASC, id ASC
            `).all(thread_id);
            if (!page_id) ConversationRepository.repairLatePersonalMessages(thread_id, syncedRows, db);
            const cleanMsgs = prepareMessagesForClient(syncedRows);

            io.emit('THREAD_MESSAGES_UPDATED', {
              thread_id,
              messages: cleanMsgs,
              authoritative: true,
              sync_status: resolvedSyncStatus
            });
            if (deltaIds.length > 0) {
              io.emit('THREAD_LIST_UPDATED', {
                thread_id: String(thread_id),
                account_id: account_id || null
              });
            }
          } else {
             syncDebug('HISTORY_EMPTY', { thread: String(thread_id), mode, reason: msg.data?.reason || checkpoint?.stop_reason || null });
             // Empty messages list but no error means we might have reached the end or just no new messages
             if (checkpoint) {
               resolvedSyncStatus = HistorySyncManager.resolveStatusFromCheckpoint(checkpoint);
               HistorySyncManager.updateSyncStatus(thread_id, resolvedSyncStatus, checkpoint);
               console.log(`[WS] History sync status thread=${thread_id}: ${resolvedSyncStatus} (stop_reason=${checkpoint.stop_reason || 'n/a'})`);
             }
             // A virtualized Messenger viewport can briefly expose zero rows
             // while React swaps pages. Zero newly parsed rows does not mean
             // the authoritative thread is empty. Re-emit the persisted
             // snapshot so the CRM never wipes or freezes its existing list.
             const persistedRows = db.prepare(`
               SELECT * FROM messages WHERE thread_id = ?
               ORDER BY COALESCE(sequence_order, id) ASC, id ASC
             `).all(thread_id);
             io.emit('THREAD_MESSAGES_UPDATED', {
               thread_id,
               messages: prepareMessagesForClient(persistedRows),
               authoritative: true,
               sync_status: resolvedSyncStatus
             });
          }

          // Never turn sidebar text into a message. Request the actual row once.
          if (tailTarget && needsTailSync(db, account_id, thread_id, tailTarget)) {
            InboxSyncScheduler.enqueueThreadSync({
              account_id, thread_id, external_thread_id: tailTarget.external_thread_id || thread_id,
              thread_url: tailTarget.thread_url, contact_name: tailTarget.contact_name,
              reason: 'history_retry', sync_mode: 'incremental', priority: 'high', allow_navigation: true
            });
          }
          if (!page_id && (promoted_to_inbox === true || (Array.isArray(messages) && messages.some((m) => m?.is_outgoing === 1 || m?.is_outgoing === true)))) {
            try {
              const curThread = db.prepare('SELECT id, external_thread_id, inbox_folder, thread_url FROM threads WHERE id = ?').get(thread_id);
              if (curThread && ['MESSAGE_REQUEST_POSSIBLE', 'MESSAGE_REQUEST_SPAM'].includes(String(curThread.inbox_folder || ''))) {
                const bareId = String(curThread.external_thread_id || curThread.id || '').split(':').pop();
                const cleanUrl = bareId ? `https://www.facebook.com/messages/t/${encodeURIComponent(bareId)}/` : curThread.thread_url;
                db.prepare("UPDATE threads SET inbox_folder = 'INBOX', thread_url = ? WHERE id = ?").run(cleanUrl, curThread.id);
                io.emit('THREAD_INBOX_FOLDER_CHANGED', { thread_id: String(curThread.id), inbox_folder: 'INBOX' });
                io.emit('MESSAGE_REQUEST_REMOVED', { thread_id: String(curThread.id) });
                io.emit('THREAD_LIST_UPDATED', { thread_id: String(curThread.id), account_id });
              }
            } catch (_) {}
          }

          const historyJobKey = String(account_id);
          const activeJob = historyBackfillJobs.get(historyJobKey);
          const isActiveProgressiveJob = activeJob && String(activeJob.threadId) === String(thread_id);
          const checkpointOldestId = String(checkpoint?.oldest_message_id || '');
          if (isActiveProgressiveJob) {
            if (checkpointOldestId && checkpointOldestId !== activeJob.lastOldestMessageId) {
              activeJob.lastOldestMessageId = checkpointOldestId;
              activeJob.stalledBatches = 0;
            } else {
              activeJob.stalledBatches = Number(activeJob.stalledBatches || 0) + 1;
            }
          }
          // A stalled viewport stays PARTIAL. Preserve the four-stall retry cap.
          if (isActiveProgressiveJob && resolvedSyncStatus === 'PARTIAL' && activeJob.stalledBatches >= 4) {
            historyBackfillJobs.delete(historyJobKey);
          } else if (resolvedSyncStatus === 'PARTIAL' && isActiveProgressiveJob) {
            const generation = activeJob.generation;
            activeJob.batches += 1;
            if (activeJob.batches <= 500) {
              setTimeout(() => {
                const latestJob = historyBackfillJobs.get(historyJobKey);
                if (!latestJob || latestJob.generation !== generation || String(latestJob.threadId) !== String(thread_id)) return;
                const extWs = extensionConnections.get(account_id);
                if (!extWs || extWs.readyState !== WebSocket.OPEN) return;
                const threadRow = db.prepare('SELECT thread_url, contact_name FROM threads WHERE id = ?').get(thread_id);
                const pageSource = ConversationRepository.getThreadSource(thread_id);
                extWs.send(JSON.stringify({
                  type: 'SYNC_THREAD_MESSAGES',
                  data: {
                    account_id,
                    thread_id,
                    thread_url: threadRow?.thread_url || null,
                    page_id: pageSource?.pageId || null,
                    mode: 'deep_backfill',
                    cursor: checkpoint,
                    contact_name: threadRow?.contact_name || null,
                    reason: 'crm_navigation',
                    allow_navigation: true
                  }
                }));
                console.log(`[WS] Continue deep-backfill batch ${latestJob.batches} for thread=${thread_id}`);
              }, 350);
            } else {
              HistorySyncManager.updateSyncStatus(thread_id, 'FAILED', checkpoint, 'BACKFILL_BATCH_LIMIT');
              historyBackfillJobs.delete(historyJobKey);
            }
          } else if (resolvedSyncStatus === 'SYNCED' && isActiveProgressiveJob) {
            historyBackfillJobs.delete(historyJobKey);
          }
          break;
        }
      default:
        return false;
    }
    return true;
  };
}

module.exports = { createThreadMessagesSyncedWsHandler };
