const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');
const { sanitizeLog, syncDebug } = require('../../../runtime/runtimeContext');

function createThreadActionsWsHandler(ctx) {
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
        case 'SYNC_GROUP_MEMBERS_RESULT': {
          // Extension quét xong panel "Thành viên trong đoạn chat" — thay list
          // member nhóm trong DB và phát THREAD_MEMBERS cho mọi client CRM.
          try {
            const d = msg.data || {};
            const gmThreadId = String(d.thread_id || '');
            const gmMembers = Array.isArray(d.members) ? d.members : [];
            syncDebug('group_members_result', { thread: gmThreadId.slice(0, 30), account: String(d.account_id || '').slice(0, 20), count: gmMembers.length, source: d.source || null });
            if (gmThreadId && gmMembers.length) {
              const gmThread = db.prepare('SELECT account_id FROM threads WHERE id = ?').get(gmThreadId);
              if (gmThread && String(gmThread.account_id || '') === String(d.account_id || '')) {
                const replaceMembers = db.transaction((list) => {
                  db.prepare('DELETE FROM group_members WHERE thread_id = ?').run(gmThreadId);
                  const ins = db.prepare('INSERT OR REPLACE INTO group_members (thread_id, name, avatar_url) VALUES (?, ?, ?)');
                  for (const m of list.slice(0, 500)) {
                    const name = String(m?.name || '').trim();
                    if (!name) continue;
                    ins.run(gmThreadId, name.slice(0, 120), String(m?.avatar || '').trim().slice(0, 2000) || null);
                  }
                });
                replaceMembers(gmMembers);
                io.emit('THREAD_MEMBERS', {
                  thread_id: gmThreadId,
                  members: db.prepare('SELECT name, avatar_url FROM group_members WHERE thread_id = ? ORDER BY name COLLATE NOCASE').all(gmThreadId)
                });
                console.log(`[GroupMembers] 🧑‍🤝‍🧑 thread=${gmThreadId} lưu ${gmMembers.length} thành viên nhóm.`);
              }
            }
          } catch (error) {
            console.error('[GroupMembers] Lưu danh sách thành viên lỗi:', error.message);
          }
          break;
        }

        case 'THREAD_METADATA_UPDATED': {
          const { account_id, thread_id, contact_name, avatar_url, page_id, profile_url } = msg.data || {};
          const tidStr = String(thread_id || '');
          if (!tidStr) break;

          const targetAccountId = account_id || ws.accountId;
          ensureThreadRecord({
            threadId: tidStr,
            accountId: targetAccountId,
            contactName: contact_name,
            pageId: page_id
          }, db);

          let updatedName = null;
          let localAvatarPath = null;
          let updatedProfileUrl = null;

          if (contact_name && !isInvalidContactName(contact_name)) {
            const existingThread = db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(tidStr);
            const otherThreadWithSameName = db.prepare('SELECT id FROM threads WHERE account_id = ? AND id != ? AND contact_name = ?').get(targetAccountId, tidStr, contact_name.trim());
            if (existingThread?.contact_name && !isInvalidContactName(existingThread.contact_name) && existingThread.contact_name !== 'Khách hàng' && otherThreadWithSameName) {
              console.warn(`[WS] ⚠️ Chặn ghi đè tráo tên: thread ${tidStr} (${existingThread.contact_name}) không bị đổi thành "${contact_name}" của thread ${otherThreadWithSameName.id}`);
            } else {
              updatedName = contact_name.trim();
              db.prepare('UPDATE threads SET contact_name = ? WHERE id = ?').run(updatedName, tidStr);
              db.prepare(`
                INSERT INTO contacts (thread_id, name)
                VALUES (?, ?)
                ON CONFLICT(thread_id) DO UPDATE SET
                  name = excluded.name
              `).run(tidStr, updatedName);
            }
          }

          if (profile_url && typeof profile_url === 'string' && profile_url.startsWith('http')) {
            updatedProfileUrl = profile_url.trim();
            db.prepare(`
              INSERT INTO contacts (thread_id, name, profile_url)
              VALUES (?, ?, ?)
              ON CONFLICT(thread_id) DO UPDATE SET
                profile_url = COALESCE(NULLIF(TRIM(contacts.profile_url), ''), excluded.profile_url)
            `).run(tidStr, updatedName || 'Khách hàng', updatedProfileUrl);
          }

          if (avatar_url && avatar_url.startsWith('http')) {
            try {
              localAvatarPath = await saveAvatarFromBase64OrUrl(avatar_url, tidStr);
              if (localAvatarPath) {
                // Chống tráo avatar: Kiểm tra nếu avatar vừa tải về có hash trùng khớp
                // với avatar của một thread khác thuộc cùng account mà tên 2 thread khác nhau
                const duplicateOther = db.prepare(`
                  SELECT c.thread_id, c.name, c.avatar_url
                  FROM contacts c
                  JOIN threads t ON t.id = c.thread_id
                  WHERE t.account_id = ? AND c.thread_id != ? AND c.avatar_url IS NOT NULL
                `).all(targetAccountId, tidStr);

                let isSuspiciousSwap = false;
                const avatarDir = path.join(APP_DATA_ROOT, 'avatars');
                const currentFilePath = path.join(avatarDir, localAvatarPath);

                if (fs.existsSync(currentFilePath)) {
                  const currentHash = crypto.createHash('md5').update(fs.readFileSync(currentFilePath)).digest('hex');
                  for (const other of duplicateOther) {
                    if (other.name && updatedName && other.name.trim().toLowerCase() !== updatedName.trim().toLowerCase() && other.avatar_url) {
                      const otherFilePath = path.join(avatarDir, other.avatar_url);
                      if (fs.existsSync(otherFilePath)) {
                        const otherHash = crypto.createHash('md5').update(fs.readFileSync(otherFilePath)).digest('hex');
                        if (currentHash === otherHash) {
                          isSuspiciousSwap = true;
                          console.warn(`[WS] ⚠️ Chặn ghi đè tráo avatar: thread ${tidStr} (${updatedName}) bị trùng file avatar với thread ${other.thread_id} (${other.name}).`);
                          break;
                        }
                      }
                    }
                  }
                }

                if (!isSuspiciousSwap) {
                  db.prepare(`
                    INSERT INTO contacts (thread_id, name, avatar_url)
                    VALUES (?, ?, ?)
                    ON CONFLICT(thread_id) DO UPDATE SET
                      avatar_url = excluded.avatar_url
                  `).run(tidStr, updatedName || 'Khách hàng', localAvatarPath);
                } else {
                  localAvatarPath = null;
                }
              }
            } catch (e) {
              console.warn('[WS] Avatar save failed:', e.message);
            }
          }

          io.emit('CONTACT_UPDATED', {
            thread_id: tidStr,
            ...(updatedName ? { name: updatedName } : {}),
            ...(localAvatarPath ? { avatar_url: localAvatarPath } : {}),
            ...(updatedProfileUrl ? { profile_url: updatedProfileUrl } : {})
          });
          break;
        }

        case 'MESSAGE_REQUEST_ACTION_RESULT': {
          const result = msg.data || {};
          const requestId = String(result.request_id || '');
          const owner = messageRequestActionOwners.get(requestId);
          if (!owner) break;
          messageRequestActionOwners.delete(requestId);
          if (result.success && result.action !== 'query') {
            const threadId = String(owner.threadId);
            // "Continue" only expands Messenger's second-stage request
            // controls (Accept / Delete / Block). Keep the thread in the
            // request inbox until the operator chooses a terminal action.
            if (result.action === 'accept') {
              db.prepare("UPDATE threads SET inbox_folder = 'INBOX' WHERE id = ?").run(threadId);
              io.emit('THREAD_INBOX_FOLDER_CHANGED', { thread_id: threadId, inbox_folder: 'INBOX' });
            } else if (result.action === 'delete' || result.action === 'block') {
              db.prepare('UPDATE threads SET archived_at = CURRENT_TIMESTAMP WHERE id = ?').run(threadId);
              io.emit('MESSAGE_REQUEST_REMOVED', { thread_id: threadId });
            }
          }
          owner.socket.emit('MESSAGE_REQUEST_ACTION_RESULT', { ...result, thread_id: owner.threadId });
          break;
        }

        case 'THREAD_SEEN': {
          // Extension bắt được 'Đã xem' từ 2 nguồn:
          // - DOM watcher (alt avatar + bubble text) khi thread đang mở.
          // - MQTT read receipt (watermark_ms) - dữ liệu chuẩn của Facebook,
          //   về realtime kể cả khi thread không mở. Watermark khớp theo
          //   messages.timestamp_ms (đã xác nhận từ FB) nên không cần đoán.
          try {
            const seenAltRaw = String(msg.data?.alt || '');
            const seenBubbleRaw = String(msg.data?.bubble_text || '');
            const seenWatermarkMs = Number(msg.data?.watermark_ms) || 0;
            if (!seenAltRaw && !seenBubbleRaw && !(seenWatermarkMs > 0)) {
              // Bản content script cũ (chỉ gửi thread_id) - dữ liệu không đủ
              // để xác định tin, chấm mù sẽ gây false positive.
              break;
            }
            console.log(`[SEEN] Nhận: alt="${seenAltRaw.slice(0, 60)}" bubble="${seenBubbleRaw.slice(0, 60)}" watermark=${seenWatermarkMs} source=${msg.data?.source || 'dom'}`);
            const rawSeenId = String(msg.data?.thread_id || '');
            const seenAccountId = msg.data?.account_id ? String(msg.data.account_id) : String(ws.accountId || '');
            // Operator tự đọc tin của khách cũng sinh read receipt: actor
            // trùng tài khoản đang chạy thì bỏ qua, không đánh 'đã xem'.
            if (seenWatermarkMs > 0 && String(msg.data?.actor || '') && seenAccountId && String(msg.data.actor) === String(seenAccountId)) {
              console.log(`[SEEN] Bỏ qua: receipt của chính operator (actor=${msg.data.actor})`);
              break;
            }
            if (rawSeenId) {
              const canonicalSeenId = resolveInternalThreadId(db, seenAccountId, rawSeenId) || rawSeenId;
              const lastSeenOut = db.prepare(
                'SELECT id, created_at FROM messages WHERE thread_id = ? AND is_outgoing = 1 ORDER BY COALESCE(sequence_order, id) DESC LIMIT 1'
              ).get(canonicalSeenId);
              if (!lastSeenOut) break;
              const altText = String(msg.data?.alt || '');
              const bubbleText = String(msg.data?.bubble_text || '');
              const normSeen = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
              const nb = normSeen(bubbleText);
              let targetSeen = null;
              // Ưu tiên 0 (MQTT): watermark từ read receipt chính chủ - tin
              // outgoing cuối có timestamp_ms (giờ FB) ≤ watermark + dung sai
              // 5s. Đây là mốc khách đã đọc tới, chính xác nhất.
              if (seenWatermarkMs > 0) {
                targetSeen = db.prepare(
                  'SELECT id, content FROM messages WHERE thread_id = ? AND is_outgoing = 1 AND timestamp_ms > 0 AND timestamp_ms <= ? ORDER BY COALESCE(sequence_order, id) DESC LIMIT 1'
                ).get(canonicalSeenId, seenWatermarkMs + 5000) || null;
              }
              // Ưu tiên 1: khớp NỘI DUNG bubble nằm ngay trên avatar seen -
              // xác định chính xác khách đọc tới tin nào (không đoán giờ).
              if (!targetSeen && nb && nb !== 'đã gửi') {
                const recentOut = db.prepare(
                  'SELECT id, content FROM messages WHERE thread_id = ? AND is_outgoing = 1 ORDER BY COALESCE(sequence_order, id) DESC LIMIT 30'
                ).all(canonicalSeenId);
                targetSeen = recentOut.find((m) => {
                  const c = normSeen(m.content);
                  return c && c.length > 1 && (nb === c || nb.includes(c) || c.includes(nb));
                }) || null;
              }
              // Ưu tiên 2 (fallback): gate theo giờ trong alt so với tin cuối.
              if (!targetSeen) {
                const timeMatch = altText.match(/(?:lúc|at)\s+(\d{1,2}):(\d{2})/i);
                const sentAt = Date.parse(lastSeenOut.created_at);
                if (timeMatch && Number.isFinite(sentAt)) {
                  const seenAt = new Date();
                  seenAt.setHours(Number(timeMatch[1]) % 24, Number(timeMatch[2]), 0, 0);
                  if (seenAt.getTime() - sentAt > 12 * 3600 * 1000) seenAt.setTime(seenAt.getTime() - 24 * 3600 * 1000);
                  if (seenAt.getTime() + 120000 >= sentAt) targetSeen = lastSeenOut;
                }
              }
              if (!targetSeen) {
                console.log(`[SEEN] Bỏ qua (bubble "${bubbleText.slice(0, 40)}" không khớp tin nào, alt "${altText.slice(0, 50)}")`);
                break;
              }
              // Avatar chỉ tiến tới: mốc hiện tại mới hơn target thì không lùi.
              const prevSeenRow2 = db.prepare('SELECT last_seen_message_id FROM threads WHERE id = ?').get(canonicalSeenId);
              if (prevSeenRow2?.last_seen_message_id) {
                const cur = db.prepare('SELECT COALESCE(sequence_order, id) AS ord FROM messages WHERE id = ?').get(prevSeenRow2.last_seen_message_id);
                const tgt = db.prepare('SELECT COALESCE(sequence_order, id) AS ord FROM messages WHERE id = ?').get(targetSeen.id);
                if (cur && tgt && Number(tgt.ord) <= Number(cur.ord)) break;
              }
              db.prepare('UPDATE threads SET last_seen_message_id = ? WHERE id = ?').run(String(targetSeen.id), canonicalSeenId);
              io.emit('THREAD_SEEN', { thread_id: String(canonicalSeenId), last_seen_message_id: String(targetSeen.id) });
              console.log(`[SEEN] thread=${canonicalSeenId} seen tới tin ${targetSeen.id} (bubble: "${bubbleText.slice(0, 40)}")`);
            }
          } catch (seenErr) {
            console.warn('[SEEN] Lỗi xử lý THREAD_SEEN:', seenErr.message);
          }
          break;
        }

        case 'UPGRADE_MESSAGE_TIMESTAMP': {
          const { thread_id, fb_message_id, timestamp_ms, timestamp_source } = msg.data || {};
          if (thread_id && fb_message_id && timestamp_ms > 0) {
            const updatedMsg = ConversationRepository.upgradeMessageTimestamp(
              thread_id,
              fb_message_id,
              timestamp_ms,
              timestamp_source || 'facebook_label',
              db
            );
            if (updatedMsg) {
              console.log(`[WS] ⏱️ Đã nâng cấp timestamp cho message ${fb_message_id} -> ${new Date(timestamp_ms).toLocaleTimeString('vi-VN')} (${timestamp_source})`);
              io.emit('MESSAGE_UPDATED', {
                thread_id,
                fb_message_id,
                message: withAttachmentAccessUrl(updatedMsg)
              });
            }
          }
          break;
        }

        case 'BULK_HISTORY_SYNC_PROGRESS': {
          const progress = msg.data || {};
          const job = bulkHistoryJobs.get(String(progress.job_id || ''));
          if (!job) break;
          const accountKey = String(progress.account_id || ws.accountId || '');
          job.accounts.set(accountKey, {
            total: Number(progress.total || 0),
            completed: Number(progress.completed || 0),
            failed: Number(progress.failed || 0),
            status: progress.status || 'running',
            error: progress.error || null
          });
          const states = [...job.accounts.values()];
          const aggregate = states.reduce((sum, state) => ({
            total: sum.total + state.total,
            completed: sum.completed + state.completed,
            failed: sum.failed + state.failed
          }), { total: 0, completed: 0, failed: 0 });
          const allTerminal = states.length === job.expectedAccounts
            && states.every((state) => state.status === 'completed' || state.status === 'failed');
          io.emit('BULK_HISTORY_SYNC_PROGRESS', {
            job_id: job.id,
            status: allTerminal ? 'completed' : 'running',
            ...aggregate,
            error: progress.error || null
          });
          if (allTerminal) bulkHistoryJobs.delete(job.id);
          break;
        }

        case 'MSG_UNSEND': {
          const { fb_message_id } = msg.data;
          db.prepare("UPDATE messages SET is_unsent=1 WHERE fb_message_id=?").run(fb_message_id);
          io.emit('MESSAGE_UNSENT', { fb_message_id });
          break;
        }
      default:
        return false;
    }
    return true;
  };
}

module.exports = { createThreadActionsWsHandler };
