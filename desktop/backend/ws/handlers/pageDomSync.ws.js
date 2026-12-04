const fs = require('fs');
const path = require('path');
const WebSocket = require('ws');

function createPageDomSyncWsHandler(ctx) {
  const {
    db,
    io,
    APP_DATA_ROOT,
    pageApiService,
    ConversationRepository,
    InboxSourceService,
    InboxSyncScheduler,
    saveAvatarFromBase64OrUrl,
    resolveInternalThreadId,
    cleanContactName,
    isInvalidContactName,
    cleanMessageText,
    state,
    accountProfileHelpers,
    messageDeliveryHelpers,
  } = ctx;
  const {
    pageExtensionConnections,
    discoveredPagesByAccount,
    resolvedPageVideos,
    pageBatchStats,
  } = state;
  const {
    pageConnectionKey,
    getAccountName,
    isGenericPageName,
    isSuspiciousPageId,
    isOwnerSelfSourceName,
  } = accountProfileHelpers;
  const {
    inboundMediaHydration,
    prepareMessagesForClient,
    withAttachmentAccessUrl,
  } = messageDeliveryHelpers;
  return async function handle(msg, ws) {
    switch (msg.type) {
        case 'PAGE_PROFILE_SCRAPE_RESULT': {
          pageApiService.handlePageProfileScrapeResult(msg.data || {}, io, db).catch((err) => {
            console.warn('[WS] PAGE_PROFILE_SCRAPE_RESULT lỗi:', err.message);
          });
          break;
        }

        case 'PAGE_NAME_DETECTED': {
          const pageId = String(msg.data?.page_id || '');
          const pageName = String(msg.data?.page_name || '').trim();
          if (pageId && pageName) {
            console.log(`[WS] 🏷️ Nhận PAGE_NAME_DETECTED: page=${pageId}, name="${pageName}"`);
            const updatedSource = InboxSourceService.updatePageDisplayName({ pageId, pageName }, db);
            if (updatedSource) {
              io.emit('INBOX_SOURCE_UPDATED', updatedSource);
              io.emit('THREAD_LIST_UPDATED');
            }
          }
          break;
        }

        case 'PAGE_EXTENSION_READY': {
          const pageId = String(msg.data?.page_id || '');
          const accountId = String(ws.accountId || msg.data?.account_id || '');
          const pageName = msg.data?.page_name ? String(msg.data.page_name).trim() : null;
          // Tab fallback /messages/t/<id-giả> (ID profile/delegate 6155xxx-6159xxx)
          // cũng bắn READY - chặn để không tái tạo source page rác.
          if (isSuspiciousPageId(pageId)) {
            console.warn(`[PageSync] Bỏ qua PAGE_EXTENSION_READY với ID profile/delegate ${pageId} (account=${accountId}).`);
            break;
          }
          if (pageId && pageName) {
            InboxSourceService.updatePageDisplayName({ pageId, pageName }, db);
          }
          let source = pageId && accountId ? db.prepare(`
            SELECT id FROM inbox_sources
            WHERE source_type = 'page_messenger' AND status = 'ACTIVE'
              AND external_id = ? AND owner_account_id = ?
          `).get(pageId, accountId) : null;
          if (!source && pageId && accountId) {
            // Page source chưa tồn tại hoặc chưa bind owner (row tự tạo bởi
            // scan Business Suite TRƯỚC khi page được kết nối). Business tab
            // này nằm trong Chrome của account đã đăng ký (ws.accountId) ->
            // tự đăng ký/gắn owner thay vì bỏ qua. Bỏ qua step này tạo deadlock:
            // gate READY chờ PAGE_EXTENSION_READY, mà READY bị từ chối,
            // owner chỉ được bind sau đó bởi sidebar sync -> không bao giờ mở.
            try {
              InboxSourceService.ensurePageSource({ pageId, accountId, pageName }, db);
              source = db.prepare(`
                SELECT id FROM inbox_sources
                WHERE source_type = 'page_messenger' AND status = 'ACTIVE'
                  AND external_id = ? AND owner_account_id = ?
              `).get(pageId, accountId);
              if (source) console.log(`[PageSync] Tự đăng ký/gắn owner page=${pageId} cho account=${accountId} lúc READY.`);
            } catch (regErr) {
              console.warn(`[PageSync] Tự đăng ký page=${pageId} thất bại:`, regErr.message);
            }
          }
          if (!source) {
            console.warn(`[PageSync] Ignored unregistered Page context account=${accountId} page=${pageId}`);
            break;
          }
          const key = pageConnectionKey(accountId, pageId);
          pageExtensionConnections.set(key, ws);
          ws.pageConnectionKeys = ws.pageConnectionKeys || new Set();
          ws.pageConnectionKeys.add(key);
          // Mở gate dispatch cho lane Page này (job đang chờ sẽ được đẩy đi).
          InboxSyncScheduler.markPageReady(pageId, accountId);
          console.log(`[PageSync] Page extension ready account=${accountId} page=${pageId}`);
          if (InboxSyncScheduler.isSyncWindowActive(accountId) && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'SYNC_PAGE_SIDEBAR', data: { account_id: accountId, page_id: pageId, reason: 'page_ready' } }));
          }
          break;
        }

        case 'ACCOUNT_PAGES_DISCOVERED': {
          const accountId = String(msg.data?.account_id || ws.accountId || '');
          const pages = Array.isArray(msg.data?.pages) ? msg.data.pages : [];
          if (!accountId) break;

          // Lọc bỏ tài khoản cá nhân + ID profile/delegate 6155xxx-6159xxx +
          // profile trùng tên chủ account (mở Business Suite bị chặn ngay).
          const accountName = getAccountName(accountId);
          const filteredPages = pages.filter(p => String(p.page_id) !== accountId
            && !isGenericPageName(p?.name)
            && !isSuspiciousPageId(p?.page_id)
            && !isOwnerSelfSourceName(p?.name, accountName));

          console.log(`[WS] 📄 Nhận ACCOUNT_PAGES_DISCOVERED cho account=${accountId}, số trang=${filteredPages.length}`);
          try {
            // Debug file: payload quet thuc te tu extension (raw + sau loc) -
            // dung truy vet page thieu / sai ID ma khong phai doan mo.
            const dump = (tag, list) => JSON.stringify({
              at: new Date().toISOString(),
              tag,
              account_id: accountId,
              count: list.length,
              pages: list.map(p => ({
                id: String(p?.page_id || ''),
                name: String(p?.name || '').slice(0, 90),
                id_source: p?.id_source || null,
                source_url: p?.source_url || null,
                context_id: p?.context_id || null,
                dropped: !!p?.dropped,
                drop_reason: p?.drop_reason || null,
                alias_ids: p?.alias_ids || null,
                url_params: p?.url_params || null,
                raw_fragment: String(p?.raw_fragment || '').slice(0, 1400) || null
              }))
            });
            fs.appendFileSync(path.join(APP_DATA_ROOT, 'discovery-debug.log'), dump('raw', pages) + '\n');
            fs.appendFileSync(path.join(APP_DATA_ROOT, 'discovery-debug.log'), dump('filtered', filteredPages) + '\n');
          } catch (_) {}
          discoveredPagesByAccount.set(accountId, {
            pages: filteredPages,
            updatedAt: Date.now()
          });

          // Tự động gắn owner cho các source NULL trùng page_id hoặc trùng display_name (tận dụng auto-bind)
          try {
            for (const p of filteredPages) {
              const pid = String(p.page_id || '');
              const pname = (p.name || '').trim();
              if (pid) {
                const matched = db.prepare(`
                  SELECT id FROM inbox_sources
                  WHERE (external_id = ? OR (display_name = ? AND display_name != ''))
                    AND source_type = 'page_messenger' AND owner_account_id IS NULL
                `).all(pid, pname);
                for (const m of matched) {
                  db.prepare('UPDATE inbox_sources SET owner_account_id = ? WHERE id = ?')
                    .run(accountId, m.id);
                  // Hội thoại page từng rời account (chủ cũ xóa khi là account cuối)
                  // — gắn lại để inbox của account này hiển thị đủ lịch sử.
                  db.prepare('UPDATE threads SET account_id = ? WHERE source_id = ? AND account_id IS NULL')
                    .run(accountId, m.id);
                  console.log(`[WS] 🔗 Đã tự động gắn owner=${accountId} cho page_source=${pid} (${pname})`);
                }
              }
            }
          } catch (bindErr) {
            console.warn('[WS] Lỗi khi auto-bind owner cho pages discovered:', bindErr.message);
          }

          io.emit('PAGES_DISCOVERED', {
            account_id: accountId,
            pages: filteredPages,
            updated_at: Date.now()
          });
          break;
        }

        case 'UPDATE_LINK_PREVIEW_IMAGE': {
          try {
            const { url_hash, image_url, title } = msg.data || {};
            const hash = String(url_hash || '');
            if (!/^[0-9a-f]{40}$/.test(hash)) break;
            const safeTitle = (typeof title === 'string' && title.trim()) ? title.trim().slice(0, 200) : null;
            if ((!image_url || !/^https?:\/\//i.test(String(image_url))) && !safeTitle) break;
            // Tai anh ve local - URL lookaside/scontent cua FB la tam thoi
            let stored = String(image_url);
            try {
              const localFile = await saveAvatarFromBase64OrUrl(stored, 'link_' + hash);
              if (localFile) stored = '/api/avatars/' + localFile;
            } catch (_) {}
            db.prepare('UPDATE link_previews SET image_url = COALESCE(?, image_url), title = COALESCE(?, title) WHERE url_hash = ?')
              .run(stored, safeTitle, hash);
            console.log('[LINK_PREVIEW] Ảnh bổ sung từ extension cho hash ' + hash.slice(0, 10) + '…');
          } catch (_) {}
          break;
        }

        case 'UPDATE_PAGE_PROFILE': {
          // Extension mo tab profile Page va doc ten + avatar that ( cung co
          // che voi operator profile). Cap nhat inbox_sources: display_name
          // chi thay the ten generic "Page <id>"; avatar luu qua avatarManager.
          try {
            const { page_id, name, avatar_url } = msg.data || {};
            const pid = String(page_id || '').trim();
            if (!/^\d+$/.test(pid)) break;
            const safeName = (typeof name === 'string' ? name.trim() : '').slice(0, 120);
            const safeAvatar = (typeof avatar_url === 'string' && avatar_url.startsWith('https://')) ? avatar_url : null;
            let avatarFile = null;
            if (safeAvatar) {
              avatarFile = await saveAvatarFromBase64OrUrl(safeAvatar, 'page_' + pid);
            }
            const src = db.prepare("SELECT id, display_name FROM inbox_sources WHERE source_type = 'page_messenger' AND external_id = ?").get(pid);
            if (!src) break;
            const genericName = new RegExp('^Page ' + pid + '$', 'i');
            const nextName = safeName && (!src.display_name || genericName.test(src.display_name)) ? safeName : (safeName || src.display_name);
            db.prepare('UPDATE inbox_sources SET display_name = ?, avatar_url = COALESCE(?, avatar_url) WHERE id = ?')
              .run(nextName || src.display_name, avatarFile ? '/api/avatars/' + avatarFile : null, src.id);
            io.emit('INBOX_SOURCES_UPDATED', { source_id: src.id, page_id: pid, display_name: nextName || src.display_name, avatar_url: avatarFile ? '/api/avatars/' + avatarFile : null });
            console.log(`[PAGE_SOURCE] Da cap nhat profile Page ${pid}: name="${nextName}", avatar=${avatarFile ? 'yes' : 'no'}`);
          } catch (e) {
            console.warn('[PAGE_SOURCE] UPDATE_PAGE_PROFILE loi:', e.message);
          }
          break;
        }

        case 'PAGE_THREAD_MESSAGES_SYNCED_V1': {
          const envelope = msg.data || {};
          const { verifyPageOwnership } = require('../../utils/pageContextResolver');
          const pageThreadId = String(envelope.thread_id || '');
          const authenticatedAccountId = String(ws.accountId || '');
          const pageId = String(envelope.page_id || '');
          const ackBase = { thread_id: pageThreadId, session_epoch: envelope.session_epoch, generation: envelope.generation, scan_id: envelope.scan_id };
          if (!pageThreadId || !pageId || !authenticatedAccountId || (envelope.account_id && String(envelope.account_id) !== authenticatedAccountId)) {
            const ack = { ...ackBase, status: 'rejected', reason: 'invalid_authenticated_page_context' };
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'PAGE_BATCH_ACK', data: ack }));
            break;
          }
          try {
            if (!verifyPageOwnership(authenticatedAccountId, pageId, db)) {
              const ack = { ...ackBase, status: 'rejected', reason: 'unauthorized_page_ownership' };
              InboxSyncScheduler.markThreadSyncResult(authenticatedAccountId, pageThreadId, ack.reason);
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'PAGE_BATCH_ACK', data: ack }));
              break;
            }
            const source = InboxSourceService.getSourceByExternalId('page_messenger', pageId, db);
            if (!source || String(source.owner_account_id || '') !== authenticatedAccountId) {
              const ack = { ...ackBase, status: 'rejected', reason: 'page_source_not_registered' };
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'PAGE_BATCH_ACK', data: ack }));
              break;
            }
            // Batch hợp lệ từ tab Business của account -> page đang kết nối thật,
            // mở gate READY (phòng trường hợp READY bị nuốt trước đó).
            InboxSyncScheduler.markPageReady(pageId, authenticatedAccountId);
            const canonicalThreadId = resolveInternalThreadId(db, authenticatedAccountId, pageThreadId, pageId);

            if (envelope.page_name) {
              const updated = InboxSourceService.updatePageDisplayName({ pageId, pageName: envelope.page_name }, db);
              if (updated) {
                io.emit('INBOX_SOURCE_UPDATED', updated);
                io.emit('THREAD_LIST_UPDATED');
              }
            }
            let safePageContactName = cleanContactName(envelope.contact_name, null);
            if (isInvalidContactName(safePageContactName)) safePageContactName = null;
            const existingPageThread = db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(canonicalThreadId);
            if (existingPageThread?.contact_name && !isInvalidContactName(existingPageThread.contact_name) && existingPageThread.contact_name !== 'Khách hàng') {
              safePageContactName = safePageContactName || existingPageThread.contact_name;
            }

            // Không bao giờ hạ cấp preview: batch rỗng/rác -> truyền null để
            // upsertThread COALESCE giữ nguyên last_message thật trong DB
            // (trước đây 'Chưa có tin nhắn' đè lên preview thật mỗi lần sync).
            const lastIncomingContent = Array.isArray(envelope.messages) && envelope.messages.length
              ? (cleanMessageText(envelope.messages[envelope.messages.length - 1].content) || null)
              : null;

            // Hard-code is_unread: 0 ở đây từng làm tin nhắn mới của khách
            // qua Page không bao giờ nổi lên (đè trạng thái chưa đọc ngay sau
            // khi kênh realtime bật). Giờ tôn trọng cờ đánh tay + tin mới
            // trong 10 phút qua Page mới bật chưa đọc; còn lại giữ nguyên.
            const pageManualState = db.prepare('SELECT unread_manual FROM threads WHERE id = ?').get(canonicalThreadId);
            const pageManual = Number(pageManualState?.unread_manual || 0);
            const hasRecentIncomingPage = Array.isArray(envelope.messages) && envelope.messages.some((pm) => {
              if (pm.is_outgoing === true || pm.is_outgoing === 1) return false;
              const atMs = Number(pm?.timestamp_ms) || Date.parse(pm?.created_at || '') || 0;
              return atMs >= Date.now() - 10 * 60 * 1000;
            });
            // Tin khách MỚI HƠN tin trả lời cuối của operator mới đủ điều kiện
            // đè cờ ghim -1: passive batch relay lại tin cũ đã trả lời (chỉ
            // trong cửa sổ 10') không được bật lại chưa đọc.
            const lastOutgoingTsRow = db.prepare('SELECT MAX(COALESCE(timestamp_ms, 0)) AS ts FROM messages WHERE thread_id = ? AND is_outgoing = 1').get(canonicalThreadId);
            const lastOutgoingTs = Number(lastOutgoingTsRow?.ts || 0);
            const hasNewerIncomingPage = !lastOutgoingTs ? hasRecentIncomingPage : (Array.isArray(envelope.messages) && envelope.messages.some((pm) => {
              if (pm.is_outgoing === true || pm.is_outgoing === 1) return false;
              const atMs = Number(pm?.timestamp_ms) || Date.parse(pm?.created_at || '') || 0;
              return atMs > lastOutgoingTs;
            }));
            let pageUnreadState;
            if (pageManual === 1) pageUnreadState = 1;
            else if (pageManual === -1 && !hasNewerIncomingPage) pageUnreadState = 0;
            else pageUnreadState = hasRecentIncomingPage ? 1 : undefined;
            // Tin khách mới hơn lời trả lời cuối đè cờ ghim -1: mở lại cơ chế
            // tự động, nếu không mọi tin sau của khách luôn ẩn chưa đọc.
            if (pageManual === -1 && hasNewerIncomingPage) {
              db.prepare('UPDATE threads SET unread_manual = 0 WHERE id = ?').run(canonicalThreadId);
            }
            ConversationRepository.upsertThread({
              id: canonicalThreadId,
              external_thread_id: pageThreadId,
              account_id: authenticatedAccountId,
              source_id: source.id,
              contact_name: safePageContactName || 'Khách hàng',
              last_message: lastIncomingContent,
              is_unread: pageUnreadState,
              inbox_folder: 'INBOX'
            }, db);

            let pageAvatar = (envelope.avatar_url && typeof envelope.avatar_url === 'string' && envelope.avatar_url.startsWith('http')) ? envelope.avatar_url : null;
            if (safePageContactName || pageAvatar) {
              db.prepare(`
                INSERT INTO contacts (thread_id, name, avatar_url)
                VALUES (?, ?, ?)
                ON CONFLICT(thread_id) DO UPDATE SET
                  name = COALESCE(excluded.name, contacts.name),
                  avatar_url = COALESCE(excluded.avatar_url, contacts.avatar_url)
              `).run(canonicalThreadId, safePageContactName, pageAvatar);
            }

            // Bổ sung link video đã giải mã từ Web Worker / DOM vào message batch
            if (Array.isArray(envelope.messages)) {
              for (const m of envelope.messages) {
                if (m.fb_message_id && resolvedPageVideos.has(m.fb_message_id)) {
                  const resolved = resolvedPageVideos.get(m.fb_message_id);
                  const vidUrl = resolved.video_url || resolved.media_url;
                  if (vidUrl && (!m.media_url || !m.media_url.startsWith('http')) && m.content !== '👍') {
                    m.media_url = vidUrl;
                    m.media_type = 'video';
                  }
                }
              }
            }

            const ack = ConversationRepository.processPageBatchEnvelope({
              ...envelope,
              thread_id: canonicalThreadId,
              account_id: authenticatedAccountId,
              page_id: pageId,
              source_id: source.id
            }, db);
            pageBatchStats.total += 1;
            if (ack.status === 'committed' || ack.status === 'duplicate' || ack.status === 'stale_generation') {
              pageBatchStats[ack.status] += 1;
            } else {
              pageBatchStats.other += 1;
            }
            if (pageBatchStats.total % 100 === 0) {
              console.log(`[PAGE_BATCH_STATS] total=${pageBatchStats.total} committed=${pageBatchStats.committed} duplicate=${pageBatchStats.duplicate} stale=${pageBatchStats.stale_generation} other=${pageBatchStats.other}`);
            }
            const syncReason = ack.reached_top ? 'reached_top' : (ack.status === 'committed' ? null : (ack.reason || 'page_batch_rejected'));
            InboxSyncScheduler.markThreadSyncResult(authenticatedAccountId, canonicalThreadId, syncReason, pageId);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'PAGE_BATCH_ACK', data: { ...ack, thread_id: pageThreadId } }));
            }
            if (ack.reached_top) {
              io.emit('THREAD_HISTORY_COMPLETED', { thread_id: canonicalThreadId, account_id: authenticatedAccountId });
            }
            const persistedRows = db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY COALESCE(sequence_order, id) ASC, id ASC').all(canonicalThreadId);
            const threadRow = db.prepare('SELECT history_completed FROM threads WHERE id = ?').get(canonicalThreadId);
            io.emit('THREAD_MESSAGES_UPDATED', {
              thread_id: canonicalThreadId,
              account_id: authenticatedAccountId,
              messages: prepareMessagesForClient(persistedRows),
              authoritative: true,
              sync_status: ack.status === 'committed' || ack.status === 'duplicate' ? 'SYNCED' : 'FAILED',
              sync_error: ack.reason || null,
              history_completed: threadRow?.history_completed || (ack.reached_top ? 1 : 0)
            });
          } catch (error) {
            console.error('[PAGE_BATCH] ingest failed:', error.message);
            const ack = { ...ackBase, status: 'retry_required', reason: 'page_batch_ingest_failed' };
            InboxSyncScheduler.markThreadSyncResult(authenticatedAccountId, pageThreadId, ack.reason, pageId);
            if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'PAGE_BATCH_ACK', data: ack }));
          }
          break;
        }

        case 'PAGE_MESSAGE_MEDIA_RESOLVED': {
          const { thread_id, fb_message_id, poster_url } = msg.data || {};
          const video_url = msg.data?.video_url || msg.data?.media_url;
          if (video_url) {
            if (fb_message_id) {
              resolvedPageVideos.set(fb_message_id, { video_url, media_url: video_url, poster_url, time: Date.now() });
              if (resolvedPageVideos.size > 200) {
                const oldestKey = resolvedPageVideos.keys().next().value;
                resolvedPageVideos.delete(oldestKey);
              }
            }

            let targetRow = null;
            if (fb_message_id) {
              targetRow = db.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(fb_message_id);
            }
            if (!targetRow && thread_id) {
              const canonicalId = resolveInternalThreadId(db, null, thread_id, msg.data?.page_id || null);
              targetRow = db.prepare(`
                SELECT * FROM messages
                WHERE (thread_id = ? OR thread_id = ?) AND media_type = 'video' AND (media_url IS NULL OR media_url NOT LIKE 'http%')
                ORDER BY timestamp_ms DESC, id DESC
                LIMIT 1
              `).get(canonicalId, thread_id);
            }

            if (targetRow) {
              let cleanedContent = targetRow.content || '';
              if (/^\s*\d{1,2}(?::\d{2}){1,2}\s*\/\s*\d{1,2}(?::\d{2}){1,2}\s*$/i.test(cleanedContent) ||
                  /^\s*\d{1,2}:\d{2}\s*$/i.test(cleanedContent) ||
                  cleanedContent.trim().toLowerCase() === 'video') {
                cleanedContent = '';
              }

              db.prepare(`
                UPDATE messages
                SET media_url = ?,
                    media_type = 'video',
                    content = ?
                WHERE id = ?
              `).run(video_url, cleanedContent, targetRow.id);

              const updatedRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(targetRow.id);
              if (updatedRow) {
                console.log(`[WS] 🎥 Đã cập nhật video URL cho message ${updatedRow.fb_message_id || updatedRow.id}: ${video_url.substring(0, 60)}...`);
                io.emit('MESSAGE_UPDATED', {
                  thread_id: String(updatedRow.thread_id),
                  fb_message_id: updatedRow.fb_message_id,
                  message: withAttachmentAccessUrl(updatedRow)
                });
                io.emit('THREAD_MESSAGES_UPDATED', {
                  thread_id: String(updatedRow.thread_id),
                  messages: [withAttachmentAccessUrl(updatedRow)]
                });
                inboundMediaHydration.hydrateRow(updatedRow);
              }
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

module.exports = { createPageDomSyncWsHandler };
