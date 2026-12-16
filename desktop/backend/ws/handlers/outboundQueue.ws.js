const { appendComposerDebugLog } = require('../../runtime/runtimeContext');

function createOutboundQueueWsHandler(ctx) {
  const {
    db,
    io,
    queueWorker,
    MessageQueueRepository,
    OutboundAttachmentRepository,
    OutboundAttemptRepository,
    OutboundDomCorrelationService,
    messageDeliveryHelpers,
  } = ctx;
  const ConversationRepository = ctx.ConversationRepository || require('../../repositories/ConversationRepository');
  const {
    deleteOutboundMessageRows,
    updateQueueStatusFromClientMessage,
  } = messageDeliveryHelpers;
  return async function handle(msg, ws) {
    switch (msg.type) {
        case 'SEND_MESSAGE_RESULT': {
          const { thread_id, client_message_id, success, error, error_code, message_id, result: fbRes } = msg.data;
          const officialFbId = message_id || fbRes?.o0?.data?.message?.message_id || fbRes?.o0?.data?.message_id || fbRes?.data?.message_id;
          const resultQueueId = typeof client_message_id === 'string' && client_message_id.startsWith('queue_')
            ? client_message_id.slice('queue_'.length)
            : null;
          const richQueueResult = resultQueueId
            ? db.prepare('SELECT outbound_attempt_id, campaign_id FROM message_queue WHERE id = ?').get(resultQueueId)
            : null;
          if (richQueueResult?.outbound_attempt_id) {
            // Rich-message delivery is driven by QUEUED_MESSAGE_RESULT plus
            // bounded Facebook observation, never by this legacy result path.
            break;
          }

          // Campaign sends are owned by QUEUED_MESSAGE_RESULT. handleSendMessage
          // also emits this legacy result while probing the rendered bubble;
          // that probe can be negative after the composer already dispatched.
          // Keep the pending row so the later DOM observation can correlate it.
          if (richQueueResult?.campaign_id && !success && error_code !== 'COMPOSER_DISPATCHED') {
            console.log(`[WS] Ignoring non-authoritative SEND_MESSAGE_RESULT failure for campaign queue ${resultQueueId}`);
            console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'CAMPAIGN_LEGACY_FAILURE_IGNORED', thread_id: String(thread_id), client_message_id, queue_id: resultQueueId, error_code: error_code || null, at: new Date().toISOString() }));
            break;
          }
          
          console.log(`[WS] SEND_MESSAGE_RESULT: thread=${thread_id} client_msg_id=${client_message_id} success=${success} fb_msg_id=${officialFbId}`);
          console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_RESULT_RECEIVED', thread_id: String(thread_id), client_message_id, success: !!success, official_fb_id: !!officialFbId, error_code: error_code || null, error: error || null, at: new Date().toISOString() }));
          
          if (success && officialFbId) {
            const currentRow = db.prepare(`
              SELECT id, thread_id, fb_message_id, delivery_status
              FROM messages
              WHERE client_message_id = ? OR fb_message_id = ?
              ORDER BY id DESC LIMIT 1
            `).get(client_message_id, `pending_${client_message_id}`);
            let effectiveFbId = String(officialFbId);
            if (currentRow) {
              const currentFbId = String(currentRow.fb_message_id || '');
              const currentIsCanonical = currentFbId.startsWith('mid.') || currentFbId.includes('@msgr.');
              const incomingIsBareNumeric = /^\d+$/.test(effectiveFbId);
              if (currentIsCanonical && incomingIsBareNumeric) {
                effectiveFbId = currentFbId;
              }
              const bareSf = OutboundDomCorrelationService.bareSnowflakePart(effectiveFbId);
              const conflictingRow = db.prepare(`
                SELECT id, fb_message_id FROM messages
                WHERE id <> ? AND (
                  fb_message_id = ?
                  OR (? IS NOT NULL AND thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE '%@msgr.' || ?))
                )
                LIMIT 1
              `).get(currentRow.id, effectiveFbId, bareSf, currentRow.thread_id, bareSf, bareSf);
              if (conflictingRow) {
                if (String(conflictingRow.fb_message_id || '').includes('@msgr.')) {
                  effectiveFbId = String(conflictingRow.fb_message_id);
                }
                db.prepare('DELETE FROM messages WHERE id = ?').run(conflictingRow.id);
              }
              db.prepare(`
                UPDATE messages
                SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL
                WHERE id = ?
              `).run(effectiveFbId, currentRow.id);
            } else {
              db.prepare(`
                UPDATE OR IGNORE messages
                SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL
                WHERE client_message_id = ? OR fb_message_id = ?
              `).run(effectiveFbId, client_message_id, `pending_${client_message_id}`);
            }
            updateQueueStatusFromClientMessage(client_message_id, 'sent');
            ConversationRepository.promoteThreadToInbox(currentRow?.thread_id || thread_id, db, io);

            io.emit('MESSAGE_SENT', { thread_id, client_message_id, success: true, fb_message_id: effectiveFbId, status: 'sent' });
          } else if (error_code === 'COMPOSER_DISPATCHED') {
            // Check if DOM/network confirmation already arrived before this result
            const existingRow = db.prepare(`SELECT id, fb_message_id, media_type, delivery_status, delivery_error FROM messages WHERE client_message_id = ? OR fb_message_id = ?`).get(client_message_id, `pending_${client_message_id}`);
            if (existingRow && existingRow.delivery_status === 'sent') {
              console.log(`[WS] COMPOSER_DISPATCHED arrived but row already sent for ${client_message_id}. No-op.`);
              updateQueueStatusFromClientMessage(client_message_id, 'sent');
              io.emit('MESSAGE_SENT', { thread_id, client_message_id, status: 'sent' });
              console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_DISPATCHED_ALREADY_SENT', thread_id: String(thread_id), client_message_id, at: new Date().toISOString() }));
            } else if (existingRow && existingRow.delivery_status === 'failed') {
              console.log(`[WS] COMPOSER_DISPATCHED arrived but row already failed for ${client_message_id}. No-op.`);
              const failError = existingRow.delivery_error || 'Previously failed';
              io.emit('MESSAGE_SEND_FAILED', { thread_id, client_message_id, success: false, status: 'failed', error: failError });
              console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_DISPATCHED_ALREADY_FAILED', thread_id: String(thread_id), client_message_id, at: new Date().toISOString() }));
            } else {
              console.log(`[WS] Composer đã dispatch tin; giữ pending chờ DOM/network confirmation: ${client_message_id}`);
              // A cleared text composer is a successful transport hand-off.
              // Persist the provisional sent state so the independent 30s ACK
              // watchdog cannot turn a real Messenger send into "Retry". The
              // late DOM observer still upgrades pending_* to the official mid.
              if (existingRow?.id) {
                if (richQueueResult?.campaign_id) {
                  db.prepare(`
                    UPDATE messages
                    SET delivery_status = 'sent', delivery_error = NULL, delivery_channel = 'dom'
                    WHERE id = ? AND is_outgoing = 1
                  `).run(existingRow.id);
                  if (resultQueueId) {
                    MessageQueueRepository.confirmCampaignComposerDispatch(resultQueueId, db);
                  } else {
                    updateQueueStatusFromClientMessage(client_message_id, 'sent');
                  }
                } else {
                  db.prepare(`
                    UPDATE messages SET delivery_status = 'sent', delivery_error = NULL
                    WHERE id = ? AND is_outgoing = 1
                      AND attachment_id IS NULL
                      AND (media_type IS NULL OR media_type = 'text')
                  `).run(existingRow.id);
                  updateQueueStatusFromClientMessage(client_message_id, 'sent');
                }
                ConversationRepository.promoteThreadToInbox(thread_id, db, io);
              }
              io.emit('MESSAGE_SENT', {
                thread_id,
                client_message_id,
                status: 'sent',
                provisional: true
              });
              console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_CONFIRMATION_GRACE', thread_id: String(thread_id), client_message_id, at: new Date().toISOString() }));
            }
          } else {
            // A composer dispatch can be acknowledged provisionally before the
            // rendered-bubble probe finishes. A late probe may time out although
            // Messenger already accepted the message. Never downgrade a sent row.
            const alreadySentRow = db.prepare(`
              SELECT id, fb_message_id, delivery_status
              FROM messages
              WHERE client_message_id = ? OR fb_message_id = ?
              ORDER BY id DESC
              LIMIT 1
            `).get(client_message_id, `pending_${client_message_id}`);
            if (alreadySentRow && ['sent', 'delivered', 'read'].includes(String(alreadySentRow.delivery_status || '').toLowerCase())) {
              console.log(`[WS] Ignoring late SEND_MESSAGE_RESULT failure for already-sent message ${client_message_id}`);
              updateQueueStatusFromClientMessage(client_message_id, 'sent');
              io.emit('MESSAGE_SENT', {
                thread_id,
                client_message_id,
                fb_message_id: alreadySentRow.fb_message_id || undefined,
                status: 'sent'
              });
              console.log('[OUTBOUND_TRACE]', JSON.stringify({ stage: 'BACKEND_LATE_FAILURE_IGNORED', thread_id: String(thread_id), client_message_id, error_code: error_code || null, at: new Date().toISOString() }));
              break;
            }
            console.error('[WS] ❌ SEND_MESSAGE_RESULT failed or missing fb_msg_id:', {
              thread_id,
              client_message_id,
              success,
              error,
              error_code,
              fbRes: JSON.stringify(fbRes)?.substring(0, 500)
            });
            try {
              appendComposerDebugLog({
                at: new Date().toISOString(),
                source: 'OUTBOUND',
                stage: 'SEND_MESSAGE_RESULT_FAILED',
                thread_id: String(thread_id || ''),
                client_message_id: client_message_id || null,
                error_code: error_code || null,
                error: error || null
              });
            } catch (_) {}

            const failureText = error || 'Facebook không xác nhận message_id';
            const canArriveLateFromComposer = /response rỗng|không nhận message_id|GraphQL/i.test(failureText);
            if (canArriveLateFromComposer) {
              // GraphQL có thể lỗi trước khi composer/DOM kịp xác nhận. Giữ pending
              // một grace window để event đến muộn vẫn ghép được đúng attempt.
              db.prepare(`
                UPDATE messages SET delivery_status = 'pending', delivery_error = ?
                WHERE (client_message_id = ? OR fb_message_id = ?) AND is_outgoing = 1
              `).run(failureText, client_message_id, `pending_${client_message_id}`);
              io.emit('MESSAGE_SEND_PENDING', { thread_id, client_message_id, status: 'pending', error: failureText, error_code: 'CONFIRMATION_GRACE' });
              setTimeout(() => {
                const stillPending = db.prepare(`SELECT id FROM messages WHERE client_message_id = ? AND delivery_status = 'pending'`).get(client_message_id);
                if (!stillPending) return;
              deleteOutboundMessageRows({ messageId: stillPending.id });
                io.emit('MESSAGE_SEND_FAILED', { thread_id, client_message_id, success: false, status: 'failed', error: failureText, error_code: error_code || 'CONFIRMATION_TIMEOUT' });
              }, 5000);
            } else {
              // Lỗi chắc chắn không thể gửi: giữ lịch sử nhưng chuyển failed ngay.
              db.prepare(`DELETE FROM messages
                WHERE (client_message_id = ? OR fb_message_id = ?) AND is_outgoing = 1
              `).run(client_message_id, `pending_${client_message_id}`);
              updateQueueStatusFromClientMessage(client_message_id, 'failed', failureText);
              io.emit('MESSAGE_SEND_FAILED', { thread_id, client_message_id, success: false, status: 'failed', error: failureText, error_code });
            }
          }
          break;
        }

        case 'QUEUED_MESSAGE_RESULT': {
          // Previously missing entirely: handleSendQueuedMessage (background.js)
          // always sends this back after processing a queued Page send, but
          // with no case for it here it fell to `default: break` - silently
          // dropped. That's why every message_queue row, going back days, was
          // stuck at status='processing' forever, and any genuine send
          // failure left the CRM bubble hung in "Đang gửi" with no way to
          // ever learn it failed.
          const { queue_id, success, error, client_message_id, outcome } = msg.data;
          queueWorker.acknowledgeDispatch(queue_id);
          console.log(`[WS] QUEUED_MESSAGE_RESULT: queue_id=${queue_id} success=${success} error=${error || 'none'}`);
          const richQueue = db.prepare(
            'SELECT * FROM message_queue WHERE id = ? AND outbound_attempt_id IS NOT NULL'
          ).get(queue_id);
          if (richQueue) {
            const outcome = msg.data.outcome;
            const dispatched = outcome === 'dispatched' ||
              error === 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION' ||
              (outcome == null && success === true);
            if (dispatched) {
              const preAttempt = OutboundAttemptRepository.getById(richQueue.outbound_attempt_id, db);
              if (preAttempt && preAttempt.status === 'sent') {
                MessageQueueRepository.updateStatus(queue_id, 'sent', null, db);
                break;
              }
              OutboundAttemptRepository.transition(
                richQueue.outbound_attempt_id,
                ['queued', 'dispatching'],
                'awaiting_confirmation',
                {
                  dispatch_method: msg.data.adapter_version || 'rich-message-v1',
                  dispatched_at: new Date().toISOString()
                },
                db
              );
              const attempt = OutboundAttemptRepository.getById(
                richQueue.outbound_attempt_id,
                db
              );
              const message = attempt
                ? db.prepare('SELECT * FROM messages WHERE id = ?').get(attempt.message_id)
                : null;
              if (message && message.fb_message_id && !String(message.fb_message_id).startsWith('pending_')) {
                OutboundDomCorrelationService.markAttemptAndQueueSent(
                  db,
                  message,
                  message.fb_message_id,
                  'personal_dom',
                  Number(message.timestamp_ms) || Date.now()
                );
                break;
              }
              if (message) {
                io.emit('MESSAGE_SEND_STATUS', {
                  thread_id: message.thread_id,
                  client_message_id: message.client_message_id,
                  message_id: message.id,
                  attempt_id: attempt.id,
                  status: 'awaiting_confirmation',
                  fb_message_id: null,
                  confirmation_source: null,
                  error: null,
                  updated_at: new Date().toISOString()
                });
                // 'dispatched' chỉ được gửi sau khi waitForAttachmentDomConfirmation
                // đã thấy tin hiện thật trong khung chat Messenger - nghĩa là tin
                // ĐÃ tới người nhận. Đổi "sent" ngay thay vì chờ echo chính thức
                // (video Facebook xử lý/xuất echo rất lâu, có lần pending cả vài
                // phút trong khi khách đã nhận tin từ lâu). fb_message_id để null,
                // echo tới sau vẫn điền như cũ và không bị trùng vì dedup đọc
                // delivery_status='sent' như một merge point.
                if (message.delivery_status === 'pending') {
                  db.prepare(
                    "UPDATE messages SET delivery_status = 'sent', delivery_error = NULL WHERE id = ? AND delivery_status = 'pending'"
                  ).run(message.id);
                  ConversationRepository.promoteThreadToInbox(message.thread_id, db, io);
                  io.emit('MESSAGE_SENT', {
                    thread_id: message.thread_id,
                    client_message_id: message.client_message_id,
                    success: true,
                    fb_message_id: null,
                    status: 'sent'
                  });
                }
              }

              // Auto-fail watchdog: if this attachment attempt is still stuck
              // in awaiting_confirmation after 3 minutes, fail it so the queue
              // is not blocked and the next text/image send can proceed.
              if (richQueue.attachment_id) {
                const watchdogAttemptId = richQueue.outbound_attempt_id;
                const watchdogQueueId = queue_id;
                const ATTACHMENT_CONFIRMATION_TIMEOUT_MS = 3 * 60 * 1000;
                setTimeout(() => {
                  try {
                    const liveAttempt = OutboundAttemptRepository.getById(watchdogAttemptId, db);
                    if (!liveAttempt || liveAttempt.status !== 'awaiting_confirmation') return;
                    const timedOutMessage = liveAttempt.message_id
                      ? db.prepare('SELECT * FROM messages WHERE id = ?').get(liveAttempt.message_id)
                      : null;
                    if (timedOutMessage && (
                      timedOutMessage.delivery_status === 'sent'
                      || (timedOutMessage.fb_message_id && !String(timedOutMessage.fb_message_id).startsWith('pending_'))
                    )) {
                      OutboundDomCorrelationService.markAttemptAndQueueSent(
                        db,
                        timedOutMessage,
                        (timedOutMessage.fb_message_id && !String(timedOutMessage.fb_message_id).startsWith('pending_'))
                          ? timedOutMessage.fb_message_id
                          : `dom_dispatched_${timedOutMessage.client_message_id || timedOutMessage.id}`,
                        'composer_dispatched',
                        Number(timedOutMessage.timestamp_ms) || Date.now()
                      );
                      return;
                    }
                    console.warn(`[WS] Attachment confirmation watchdog: attempt ${watchdogAttemptId} still awaiting after 3min, failing.`);
                    const didFail = OutboundAttemptRepository.transition(
                      watchdogAttemptId,
                      ['awaiting_confirmation'],
                      'failed',
                      { error_code: 'CONFIRMATION_TIMEOUT', error_message: 'No Facebook message id received within 3 minutes' },
                      db
                    );
                    if (!didFail) return; // already resolved by DOM observation
                    OutboundAttachmentRepository.transition(
                      richQueue.attachment_id,
                      ['queued', 'sending'],
                      'failed',
                      { validation_error: 'CONFIRMATION_TIMEOUT' },
                      db
                    );
                    MessageQueueRepository.updateStatus(watchdogQueueId, 'failed', 'CONFIRMATION_TIMEOUT', db);
                    if (timedOutMessage) {
                      db.prepare(`UPDATE messages SET delivery_status = 'failed', delivery_error = 'CONFIRMATION_TIMEOUT' WHERE id = ?`)
                        .run(timedOutMessage.id);
                      io.emit('MESSAGE_SEND_STATUS', {
                        thread_id: timedOutMessage.thread_id,
                        client_message_id: timedOutMessage.client_message_id,
                        message_id: timedOutMessage.id,
                        attempt_id: watchdogAttemptId,
                        status: 'failed',
                        fb_message_id: null,
                        error: { code: 'CONFIRMATION_TIMEOUT', message: 'Không nhận được xác nhận từ Facebook sau 3 phút' },
                        updated_at: new Date().toISOString()
                      });
                    }
                  } catch (watchdogError) {
                    console.error('[WS] Attachment confirmation watchdog error:', watchdogError.message);
                  }
                }, ATTACHMENT_CONFIRMATION_TIMEOUT_MS);
              }

              break;
            }

            const reason = msg.data.error_code || error || 'FACEBOOK_SEND_REJECTED';
            MessageQueueRepository.updateStatus(queue_id, 'failed', reason);
            OutboundAttemptRepository.transition(
              richQueue.outbound_attempt_id,
              ['queued', 'dispatching', 'awaiting_confirmation'],
              'failed',
              { error_code: reason, error_message: error || reason },
              db
            );
            if (richQueue.attachment_id) {
              OutboundAttachmentRepository.transition(
                richQueue.attachment_id,
                ['queued', 'sending'],
                'failed',
                { validation_error: reason },
                db
              );
            }
            const failedAttempt = OutboundAttemptRepository.getById(
              richQueue.outbound_attempt_id,
              db
            );
            if (failedAttempt) {
              const failedMessage = db.prepare('SELECT * FROM messages WHERE id = ?').get(
                failedAttempt.message_id
              );
              db.prepare(
                "UPDATE messages SET delivery_status = 'failed', delivery_error = ? WHERE id = ?"
              ).run(error || reason, failedAttempt.message_id);
              if (failedMessage) {
                io.emit('MESSAGE_SEND_STATUS', {
                  thread_id: failedMessage.thread_id,
                  client_message_id: failedMessage.client_message_id,
                  message_id: failedMessage.id,
                  attempt_id: failedAttempt.id,
                  status: 'failed',
                  fb_message_id: null,
                  confirmation_source: null,
                  error: { code: reason, message: error || reason },
                  updated_at: new Date().toISOString()
                });
              }
            }
            break;
          }

          // Luồng DOM Business Suite (chiến dịch Page gửi qua Chrome admin):
          // extension chỉ báo 'delivered' sau khi confirmPageDomSend đã thấy
          // nội dung tin hiện thật trong khung chat — chốt sent ngay cho cả
          // queue và messages. Đặt TRƯỚC isDispatched vì success=true không
          // kèm error sẽ bị nhận nhầm là 'dispatched' và kẹt processing mãi.
          if (outcome === 'delivered') {
            const domQueue = db.prepare('SELECT * FROM message_queue WHERE id = ?').get(queue_id);
            if (domQueue) {
              if (domQueue.campaign_id) {
                MessageQueueRepository.confirmCampaignComposerDispatch(queue_id, db);
              } else {
                MessageQueueRepository.updateStatus(queue_id, 'sent', null, db);
              }
            }
            // Cập nhật messages cho cả campaign queue và manual fallback.
            // Manual fallback không có message_queue entry — queue_id CHÍNH LÀ
            // id bản ghi messages (fallbackToDom dùng rowId làm queue_id), nên
            // khớp thêm theo id và giữ nguyên client_message_id gốc cho UI.
            const domClientId = 'queue_' + queue_id;
            const domPendingId = 'pending_' + domClientId;
            const updated = db.prepare(`
              UPDATE messages
              SET delivery_status = 'sent', delivery_error = NULL
              WHERE (client_message_id = ? OR fb_message_id = ? OR id = ?) AND is_outgoing = 1
                AND delivery_status = 'pending'
            `).run(domClientId, domPendingId, queue_id);
            if (updated.changes > 0) {
              const domMessage = db.prepare(`
                SELECT * FROM messages
                WHERE (client_message_id = ? OR fb_message_id = ? OR id = ?) AND is_outgoing = 1
                ORDER BY id DESC LIMIT 1
              `).get(domClientId, domPendingId, queue_id);
              if (domMessage) {
                if (domMessage.attachment_id) {
                  try {
                    db.prepare("UPDATE outbound_attachments SET status = 'sent', consumed_by_message_id = COALESCE(consumed_by_message_id, ?) WHERE id = ?")
                      .run(domMessage.id, domMessage.attachment_id);
                  } catch (_) {}
                }
                const wrapAttUrl = typeof messageDeliveryHelpers?.withAttachmentAccessUrl === 'function'
                  ? messageDeliveryHelpers.withAttachmentAccessUrl
                  : (r) => r;
                io.emit('NEW_MESSAGE', wrapAttUrl({ ...domMessage, thread_id: domMessage.thread_id }));
                io.emit('THREAD_LIST_UPDATED', { thread_id: domMessage.thread_id });
              }
            }
            break;
          }

          // For plain-text queue items (Page sends, Campaign text sends, Personal queued sends):
          const isDispatched = outcome === 'dispatched' ||
            error === 'COMPOSER_DISPATCHED_WAITING_CONFIRMATION' ||
            (success === true && !error && !msg.data.error_code);

          if (isDispatched) {
            // CDP dispatch itself succeeded - not a real confirmation yet. The
            // actual delivery outcome is decided separately via DOM confirmation
            // (the pending-correlation / feature 020 temp-id-upgrade paths in
            // the NEW_MESSAGE_RECEIVED case above). Leave message_queue in
            // 'processing' until/unless a genuine DOM confirmation or failure follows.
            break;
          }

          // Genuine failure (extension not connected, composer never found
          // even after feature 016's poll+reload+poll, CDP dispatch itself
          // threw, contract invalid, etc.) - reuse the exact same failure path QueueWorker
          // already uses for its own EXTENSION_NOT_CONNECTED case, so both
          // failure sources behave identically.
          const failureReason = msg.data.error_code || error || 'SEND_FAILED';
          const queueRow = db.prepare('SELECT thread_id FROM message_queue WHERE id = ?').get(queue_id);
          MessageQueueRepository.updateStatus(queue_id, 'failed', failureReason);
          if (queueWorker.onQueueFail) {
            queueWorker.onQueueFail({ id: queue_id, thread_id: queueRow ? queueRow.thread_id : null }, failureReason);
          }

          // Đồng bộ trạng thái thất bại cho tin nhắn gửi tay (manual send fallback sang DOM).
          // Manual fallback không có message_queue entry — khớp thêm theo id = queue_id.
          // Lỗi kỹ thuật được dịch thành thông báo tiếng Việt để nhân viên hiểu;
          // bubble nhận event bằng client_message_id GỐC (không đổi tên ở fallbackToDom).
          const DOM_FALLBACK_ERROR_TEXT = {
            COMPOSER_NOT_FOUND: 'Không tìm thấy ô soạn tin trên Business Suite — tin chưa được gửi. Hãy thử lại sau vài giây.',
            FAILED_BS_TIMEOUT: 'Chrome admin phản hồi quá chậm — tin chưa được gửi. Hãy bấm "Thử lại".',
            FACEBOOK_TAB_NOT_FOUND: 'Không mở được tab Business Suite — hãy kiểm tra Chrome admin rồi thử lại.',
            THREAD_ROUTE_MISMATCH: 'Tab Business Suite chưa mở đúng hội thoại — tin chưa được gửi. Hãy thử lại.',
            CONTACT_IDENTITY_MISMATCH: 'Tab Business Suite đang mở khách hàng khác — tin chưa được gửi. Hãy thử lại.'
          };
          const failureText = DOM_FALLBACK_ERROR_TEXT[failureReason] || failureReason;
          const domFailClientId = 'queue_' + queue_id;
          const domFailPendingId = 'pending_' + domFailClientId;
          const failUpdated = db.prepare(`
            UPDATE messages
            SET delivery_status = 'failed', delivery_error = ?
            WHERE (client_message_id = ? OR fb_message_id = ? OR id = ?) AND is_outgoing = 1
              AND delivery_status = 'pending'
          `).run(failureText, domFailClientId, domFailPendingId, queue_id);
          if (failUpdated.changes > 0) {
            const failedMsg = db.prepare(`
              SELECT * FROM messages WHERE (client_message_id = ? OR fb_message_id = ? OR id = ?) AND is_outgoing = 1 ORDER BY id DESC LIMIT 1
            `).get(domFailClientId, domFailPendingId, queue_id);
            if (failedMsg) {
              io.emit('NEW_MESSAGE', { ...failedMsg, thread_id: failedMsg.thread_id, account_id: failedMsg.account_id });
              io.emit('MESSAGE_SEND_FAILED', {
                thread_id: failedMsg.thread_id,
                client_message_id: failedMsg.client_message_id,
                success: false,
                status: 'failed',
                error: failureText,
                error_code: failureReason
              });
              io.emit('MESSAGE_SEND_STATUS', {
                thread_id: failedMsg.thread_id,
                client_message_id: failedMsg.client_message_id,
                message_id: failedMsg.id,
                status: 'failed',
                error: { message: failureText },
                updated_at: new Date().toISOString()
              });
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

module.exports = { createOutboundQueueWsHandler };
