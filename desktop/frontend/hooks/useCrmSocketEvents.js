import { useEffect } from 'react';
import {
  sortThreadsByActivity,
  isPlaceholderContactName,
  getVerifiedContactName,
  extractBareSnowflakeId,
  extractSnowflakeBigInt,
  extractSnowflakeTimestampMs,
  messageTime,
  messageMinuteMs,
  sortMessagesChronologically,
  messageIdentities,
  messageSnapshotSignature,
  messageText,
  hasRenderableMessagePayload,
  filterRenderableMessages,
  preserveOrderAnchors,
} from '../models/index.js';
import {
  mergeMessagesWithoutReordering,
  mergeSnapshotSelfHealing,
  isSyntheticId,
  reconcileOutgoingTextEchoes,
  resolveMergedMessageContent,
} from '../utils/messageStateHelpers.js';
import { playMessageSound } from '../utils/notificationSound.js';

const recentDesktopNotifyMap = new Map();

function shouldNotifyIncomingDesktopMessage(threadId, msg, bodyText) {
  const now = Date.now();
  if (recentDesktopNotifyMap.size > 300) {
    for (const [k, ts] of recentDesktopNotifyMap.entries()) {
      if (now - ts > 60000) recentDesktopNotifyMap.delete(k);
    }
  }
  const fbId = String(msg?.fb_message_id || msg?.id || '').trim();
  const idKey = fbId ? `id:${threadId}:${fbId}` : null;
  if (idKey && (now - (recentDesktopNotifyMap.get(idKey) || 0)) < 60000) return false;
  const contentKey = `txt:${threadId}:${String(bodyText || '').trim().toLowerCase().slice(0, 120)}`;
  if ((now - (recentDesktopNotifyMap.get(contentKey) || 0)) < 10000) return false;
  if (idKey) recentDesktopNotifyMap.set(idKey, now);
  recentDesktopNotifyMap.set(contentKey, now);
  return true;
}

function resolveNotificationAvatarUrl(rawAvatar) {
  const val = String(rawAvatar || '').trim();
  if (!val) return '';
  if (/^https?:\/\/|^data:image\//i.test(val)) return val;
  const origin = (typeof window !== 'undefined' && window.location?.origin) ? window.location.origin : 'http://127.0.0.1:5050';
  if (val.startsWith('/')) return `${origin}${val}`;
  return `${origin}/api/avatars/${encodeURIComponent(val)}`;
}

export function useCrmSocketEvents({
  socket,
  activeThreadId,
  activeCampaignId,
  activeThreadIdRef,
  activeTabRef,
  threadsRef,
  accountsRef,
  loadThreadsRef,
  loadAccounts,
  loadInboxSources,
  loadWaitingCount,
  refreshThreadListThrottled,
  historySyncTimeoutRef,
  requestedFacebookSyncRef,
  setThreads,
  setThreadMembers,
  setMessages,
  setContacts,
  setAccounts,
  setHasCheckpoint,
  setActiveThreadId,
  setHistorySyncingThreadId,
  setBulkHistoryProgress,
  setIncomingCallInfo,
  setAccountSyncing,
  setCampaignRefreshVersion,
  onExpiredPagesAlert,
  onAccountLoggedOut,
  onAccountRestored,
}) {
  useEffect(() => {
    if (!socket) return;
    const isMessageRequestFolder = (folder) =>
      ['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(String(folder || 'INBOX'));
    const belongsToActiveTab = (threadOrFolder) => {
      const folder = typeof threadOrFolder === 'string'
        ? threadOrFolder
        : (threadOrFolder?.source_type === 'page_messenger' || String(threadOrFolder?.source_id || '').startsWith('src_page_')
            ? 'INBOX'
            : (threadOrFolder?.inbox_folder || 'INBOX'));
      const isReq = isMessageRequestFolder(folder);
      return activeTabRef.current === 'WAITING' ? isReq : !isReq;
    };
    socket.on('THREAD_LIST_UPDATED', (data) => {
      // Page API auto-backfill: có tin mới được kéo về → refresh danh sách
      if (data?.account_id && !data?.page_id && !data?.thread_id && accountsRef.current.length > 0) {
        const matches = accountsRef.current.some((account) => String(account.id) === String(data.account_id));
        if (!matches) return;
      }
      refreshThreadListThrottled();
      const openTid = String(activeThreadIdRef.current || '');
      if (openTid && data?.thread_id && (String(data.thread_id) === openTid || String(openTid).endsWith(':' + String(data.thread_id)))) {
        fetch(`/api/threads/${encodeURIComponent(openTid)}/messages`)
          .then((r) => r.json())
          .then((msgs) => {
            if (!Array.isArray(msgs)) return;
            setMessages((prev) => {
              const existing = prev[openTid] || [];
              const merged = reconcileOutgoingTextEchoes(mergeSnapshotSelfHealing(existing, preserveOrderAnchors(msgs, existing)));
              return messageSnapshotSignature(existing) === messageSnapshotSignature(merged) ? prev : { ...prev, [openTid]: merged };
            });
          })
          .catch(() => {});
      }
    });
    socket.on('THREAD_MEMBERS', (payload) => {
      const tid = String(payload?.thread_id || '');
      if (!tid || tid !== String(activeThreadIdRef.current || '')) return;
      setThreadMembers({ threadId: tid, list: Array.isArray(payload.members) ? payload.members : [] });
    });
    socket.on('NEW_MESSAGE', (newMsg) => {
      const t_ui = Date.now();
      if (newMsg?.telemetry?.t_dom) {
        const { t_dom, t_sw, t_server } = newMsg.telemetry;
        const domToSw = t_sw ? (t_sw - t_dom) : null;
        const swToSrv = (t_sw && t_server) ? (t_server - t_sw) : null;
        const srvToUi = t_server ? (t_ui - t_server) : null;
        const total = t_ui - t_dom;
        console.log(`%c[TELEMETRY] ⚡ E2E Latency: ${total}ms (dom->sw: ${domToSw}ms, sw->srv: ${swToSrv}ms, srv->ui: ${srvToUi}ms)`, 'color: #10b981; font-weight: bold;');
      }
      if (newMsg.account_id && newMsg.source_type !== 'page_messenger' && String(activeThreadIdRef.current || '') !== String(newMsg.thread_id || '') && accountsRef.current.length > 0) {
        const matchesAccount = accountsRef.current.some((account) =>
          String(account.id) === String(newMsg.account_id) ||
          String(account.account_id || '') === String(newMsg.account_id)
        );
        if (!matchesAccount) return;
      }
      loadWaitingCount();
      // Map thread_id to canonical thread id if available in threadsRef
      let tidStr = String(newMsg.thread_id);
      const matchedThread = threadsRef.current.find(t =>
        String(t.id) === tidStr ||
        String(t.external_thread_id || '') === tidStr ||
        String(t.id).endsWith(':' + tidStr)
      );
      if (matchedThread) {
        tidStr = String(matchedThread.id);
      }
      const isIncomingForNotify = !(newMsg.is_outgoing === true || Number(newMsg.is_outgoing) === 1);
      if (isIncomingForNotify) {
        const rawText = String(newMsg.content || '').trim();
        const mediaType = String(newMsg.media_type || '').toLowerCase();
        const previewBody = rawText
          || (mediaType === 'image' ? '[Ảnh]'
            : mediaType === 'video' ? '[Video]'
            : mediaType === 'audio' ? '[Âm thanh]'
            : mediaType === 'call' ? '[Cuộc gọi]'
            : (newMsg.media_url || newMsg.local_media_path || newMsg.attachment_id) ? '[Tệp đính kèm]'
            : '');
        if (previewBody && shouldNotifyIncomingDesktopMessage(tidStr, newMsg, previewBody)) {
          const title = matchedThread?.nickname
            || matchedThread?.contact_name
            || newMsg.sender_name
            || 'Tin nhắn mới';
          const senderPrefix = (newMsg.sender_name && String(newMsg.sender_name).trim().toLowerCase() !== String(title).trim().toLowerCase())
            ? `${newMsg.sender_name}: `
            : '';
          const body = `${senderPrefix}${previewBody}`;
          const isPageThread = Boolean(
            matchedThread?.source_type === 'page_messenger'
            || matchedThread?.page_id
            || String(matchedThread?.source_id || '').startsWith('src_page_')
            || String(newMsg.source_type || '') === 'page_messenger'
            || newMsg.page_id
          );
          const avatarUrl = resolveNotificationAvatarUrl(
            matchedThread?.avatar_url || newMsg.sender_avatar_url || ''
          );
          try {
            window.electronAPI?.notifyIncomingMessage?.({
              threadId: tidStr,
              title,
              body,
              avatarUrl,
              channelLabel: isPageThread ? 'Page' : 'Cá nhân',
            });
          } catch (_) {}
          if (typeof document !== 'undefined' && (document.hidden || !document.hasFocus())) {
            try { playMessageSound(); } catch (_) {}
          }
        }
      }
      setMessages(prev => {
        const currentMsgs = prev[tidStr] || [];
        let updated;
        const newIsMedia = !!(newMsg.attachment_id || newMsg.media_url || (newMsg.media_type && newMsg.media_type !== 'text'));
        const stripMediaSuffix = (v) => String(v || '').replace(/_media(?:_\d+)?$/, '').replace(/__bubble_\d+$/, '').trim();
        const incomingFbClean = stripMediaSuffix(newMsg.fb_message_id);
        const incomingAlreadyOwned = Boolean(incomingFbClean && currentMsgs.some((m) => stripMediaSuffix(m.fb_message_id) === incomingFbClean));
        const optimisticIdx = currentMsgs.findIndex((message) => {
          if (!newMsg.is_outgoing || !message.is_outgoing || !message.client_message_id) return false;
          if (newMsg.client_message_id && message.client_message_id !== newMsg.client_message_id) return false;
          // A local bubble may already be marked sent by the provisional numeric
          // confirmation before Messenger emits its final mid.* observation.
          // Keep correlating it for a short arrival window so the final event
          // replaces the bubble instead of flashing a duplicate until reload.
          const localCreatedAt = Date.parse(message.created_at || '') || 0;
          const isRecentLocal = localCreatedAt > 0 && Date.now() - localCreatedAt <= 120000;
          if (!isRecentLocal) return false;
          const localFbId = String(message.fb_message_id || '');
          const incomingFbId = String(newMsg.fb_message_id || '');
          const localFbClean = stripMediaSuffix(localFbId);
          if (incomingFbClean.startsWith('mid.') && localFbClean.startsWith('mid.') && incomingFbClean !== localFbClean) return false;
          const localBareSf = extractBareSnowflakeId(localFbClean);
          const incomingBareSf = extractBareSnowflakeId(incomingFbClean);
          if (localBareSf && incomingBareSf && localBareSf !== incomingBareSf) return false;
          if (incomingAlreadyOwned && localFbClean !== incomingFbClean && !(localBareSf && localBareSf === incomingBareSf)) return false;
          const existingIsMedia = !!(message.attachment_id || message.media_url || (message.media_type && message.media_type !== 'text'));
          const incomingMediaType = String(newMsg.media_type || '').toLowerCase();
          const existingMediaType = String(message.media_type || '').toLowerCase();
          const sameAttachment = Boolean(newMsg.attachment_id && message.attachment_id)
            ? String(newMsg.attachment_id) === String(message.attachment_id)
            : true;
          const sameMediaType = !incomingMediaType || !existingMediaType || incomingMediaType === existingMediaType;
          // Text can be intentionally sent twice. Only a still-pending local
          // bubble may absorb its own DOM confirmation; a sent text is final.
          const localDelivery = String(message.delivery_status || message.status || '').toLowerCase();
          const sameBareSnowflake = Boolean(localBareSf && incomingBareSf && localBareSf === incomingBareSf);
          const localHasProvisionalId = !localFbId
            || localFbId.startsWith('pending_')
            || localFbId.startsWith('dom_')
            || (/^\d+$/.test(localFbClean) && (incomingFbClean.includes('@msgr.') || incomingFbClean.startsWith('mid.')));
          const awaitingConfirmation = ['pending', 'sending', 'queued', 'awaiting_confirmation'].includes(localDelivery)
            || localHasProvisionalId
            || sameBareSnowflake;
          return newIsMedia
            ? awaitingConfirmation && existingIsMedia && sameAttachment && sameMediaType
            : awaitingConfirmation && !existingIsMedia && String(message.content || '') === String(newMsg.content || '');
        });
        if (newMsg.client_message_id) {
          const existsIdx = currentMsgs.findIndex(m =>
            m.client_message_id === newMsg.client_message_id ||
            (newMsg.original_client_message_id && m.client_message_id === newMsg.original_client_message_id)
          );
          if (existsIdx >= 0) {
            const existingAttId = newMsg.attachment_id || currentMsgs[existsIdx].attachment_id;
            updated = [...currentMsgs];
            updated[existsIdx] = {
              ...currentMsgs[existsIdx],
              ...newMsg,
              content: resolveMergedMessageContent(newMsg, currentMsgs[existsIdx]),
              attachment_id: existingAttId,
              local_media_path: existingAttId ? null : (newMsg.local_media_path || currentMsgs[existsIdx].local_media_path),
              media_url: currentMsgs[existsIdx].attachment_id
                ? (currentMsgs[existsIdx].media_url || newMsg.media_url)
                : (newMsg.media_url || currentMsgs[existsIdx].media_url),
              media_type: newMsg.media_type || currentMsgs[existsIdx].media_type,
              client_message_id: newMsg.client_message_id || currentMsgs[existsIdx].client_message_id,
              ui_render_key: currentMsgs[existsIdx]?.ui_render_key,
              ui_position_locked: currentMsgs[existsIdx]?.ui_position_locked,
              order_anchor_ms: currentMsgs[existsIdx]?.order_anchor_ms,
              sequence_order: newMsg.sequence_order ?? currentMsgs[existsIdx]?.sequence_order,
              status: newMsg.status || newMsg.delivery_status || 'sent'
            };
          } else if (optimisticIdx >= 0) {
            const existingAttId = newMsg.attachment_id || currentMsgs[optimisticIdx].attachment_id;
            updated = [...currentMsgs];
            updated[optimisticIdx] = {
              ...currentMsgs[optimisticIdx],
              ...newMsg,
              content: resolveMergedMessageContent(newMsg, currentMsgs[optimisticIdx]),
              attachment_id: existingAttId,
              local_media_path: existingAttId ? null : (newMsg.local_media_path || currentMsgs[optimisticIdx].local_media_path),
              media_url: currentMsgs[optimisticIdx].attachment_id
                ? (currentMsgs[optimisticIdx].media_url || newMsg.media_url)
                : (newMsg.media_url || currentMsgs[optimisticIdx].media_url),
              client_message_id: newMsg.client_message_id || currentMsgs[optimisticIdx].client_message_id,
              ui_render_key: currentMsgs[optimisticIdx]?.ui_render_key,
              ui_position_locked: currentMsgs[optimisticIdx]?.ui_position_locked,
              order_anchor_ms: currentMsgs[optimisticIdx]?.order_anchor_ms,
              sequence_order: newMsg.sequence_order ?? currentMsgs[optimisticIdx]?.sequence_order,
              status: newMsg.status || newMsg.delivery_status || 'sent'
            };
          } else {
            updated = mergeMessagesWithoutReordering(currentMsgs, [{ ...newMsg,
              status: newMsg.status || newMsg.delivery_status || 'sent' }]);
          }
        } else {
          const incomingBareSf = extractBareSnowflakeId(newMsg.fb_message_id);
          const existsIdx = currentMsgs.findIndex((message) => (
            (newMsg.fb_message_id && message.fb_message_id === newMsg.fb_message_id) ||
            (incomingBareSf && extractBareSnowflakeId(message.fb_message_id) === incomingBareSf) ||
            (newMsg.id != null && message.id === newMsg.id) ||
            (!newMsg.is_outgoing && !message.is_outgoing &&
              (String(message.fb_message_id || '').startsWith('sidebar_preview_') || newMsg.provisional_incoming) &&
              String(message.content || '') === String(newMsg.content || ''))
          ));
          const mergeIdx = existsIdx >= 0 ? existsIdx : optimisticIdx;
          if (mergeIdx >= 0) {
            const existingAttId = newMsg.attachment_id || currentMsgs[mergeIdx]?.attachment_id;
            updated = [...currentMsgs];
            updated[mergeIdx] = {
              ...currentMsgs[mergeIdx],
              ...newMsg,
              content: resolveMergedMessageContent(newMsg, currentMsgs[mergeIdx]),
              client_message_id: newMsg.client_message_id || currentMsgs[mergeIdx]?.client_message_id,
              attachment_id: existingAttId,
              local_media_path: existingAttId ? null : (newMsg.local_media_path || currentMsgs[mergeIdx]?.local_media_path),
              media_url: currentMsgs[mergeIdx]?.attachment_id
                ? (currentMsgs[mergeIdx]?.media_url || newMsg.media_url)
                : (newMsg.media_url || currentMsgs[mergeIdx]?.media_url),
              ui_render_key: currentMsgs[mergeIdx]?.ui_render_key,
              ui_position_locked: currentMsgs[mergeIdx]?.ui_position_locked,
              order_anchor_ms: currentMsgs[mergeIdx]?.order_anchor_ms,
              sequence_order: newMsg.sequence_order ?? currentMsgs[mergeIdx]?.sequence_order,
              status: newMsg.status || newMsg.delivery_status || 'sent'
            };
          } else {
            updated = mergeMessagesWithoutReordering(currentMsgs, [{ ...newMsg,
              status: newMsg.status || newMsg.delivery_status || 'sent' }]);
          }
        }
        
        // Database insertion order is the canonical chat sequence. Direction
        // is stored separately in is_outgoing (0 = customer, 1 = operator),
        // so timestamps are display metadata only and never move a bubble.
        // NEW_MESSAGE is an arrival event. Never sort the whole live list:
        // append the new text, or patch its existing bubble in place.
        // NGOẠI LỆ — thread PAGE (Page API): webhook event có thể về trễ
        // (poll 5s) nên thứ tự đến ≠ thứ tự gửi; sort lại theo timestamp
        // để bubble không bị lệch (báo lỗi 2026-10-06: "ok" nhảy trên tin khách).
        if (String(newMsg.source_type || '') === 'page_messenger') {
          updated = [...updated].sort((a, b) => {
            const ta = Number(a?.timestamp_ms) || Date.parse(a?.created_at || '') || 0;
            const tb = Number(b?.timestamp_ms) || Date.parse(b?.created_at || '') || 0;
            return ta - tb || (Number(a?.id) || 0) - (Number(b?.id) || 0);
          });
        }
        updated = reconcileOutgoingTextEchoes(updated);

        return { ...prev, [tidStr]: updated };
      });

      const formatNewMessagePreview = (msg) => {
        const text = String(msg?.content || '').trim();
        if (text) return text;
        const mType = String(msg?.media_type || '').toLowerCase();
        if (mType === 'video') return '[Video]';
        if (mType === 'voice' || mType === 'audio') return '[Tin nhắn thoại]';
        if (mType === 'call') return 'Cuộc gọi';
        if (mType === 'file') return '[Tệp]';
        if (mType === 'image' || msg?.attachment_id || msg?.media_url || msg?.local_media_path) return '[Ảnh]';
        return '';
      };

      setThreads(prev => {
        const summary = newMsg.thread_summary;
        const msgAccStr = String(newMsg.account_id || summary?.account_id || '');
        const targetIdStr = String(summary?.id || tidStr);
        const msgThreadKey = newMsg.thread_key || (msgAccStr ? `${msgAccStr}:${targetIdStr}` : null);
        const previewLabel = formatNewMessagePreview(newMsg);
        const idx = prev.findIndex(t => {
          if (msgThreadKey && String(t.thread_key || '') === String(msgThreadKey)) return true;
          const sameId = String(t.id) === tidStr || String(t.id) === targetIdStr;
          if (!sameId) return false;
          const tAcc = String(t.account_id || '');
          return !msgAccStr || !tAcc || tAcc === msgAccStr;
        });
        if (idx >= 0) {
          const nextFolder = (newMsg.source_type === 'page_messenger' || String(newMsg.source_id || prev[idx]?.source_id || '').startsWith('src_page_') || newMsg.is_outgoing)
            ? 'INBOX'
            : (summary?.inbox_folder || prev[idx].inbox_folder || 'INBOX');
          if (!belongsToActiveTab(nextFolder)) {
            return prev.filter((_, i) => i !== idx);
          }
          const updated = [...prev];
          const isViewingThisThread = String(activeThreadIdRef.current) === tidStr || String(activeThreadIdRef.current) === targetIdStr;
          const sfTs = extractSnowflakeTimestampMs(newMsg.fb_message_id);
          const nextMsgTs = sfTs || Number(newMsg.timestamp_ms) || Date.parse(newMsg.created_at || '') || Date.now();
          const prevMsgTs = Number(updated[idx].last_msg_ts) || 0;
          const isNewestMsg = nextMsgTs >= prevMsgTs - 2000;
          const isFreshIncoming = !newMsg.is_outgoing && nextMsgTs >= (Date.now() - 5 * 60 * 1000);
          const nextUnread = isViewingThisThread ? 0 : (newMsg.is_outgoing ? 0 : (isFreshIncoming && isNewestMsg ? 1 : Number(updated[idx].is_unread || 0)));
          updated[idx] = {
            ...updated[idx],
            ...(['source_id','source_type','source_name','source_status'].reduce((acc, key) => (newMsg[key] ? { ...acc, [key]: newMsg[key] } : acc), {})),
            inbox_folder: nextFolder,
            account_id: updated[idx].account_id || msgAccStr || undefined,
            thread_key: msgThreadKey || updated[idx].thread_key,
            last_message: isNewestMsg ? (previewLabel || updated[idx].last_message) : updated[idx].last_message,
            last_activity: isNewestMsg ? (new Date(nextMsgTs).toISOString()) : updated[idx].last_activity,
            last_msg_ts: Math.max(prevMsgTs, nextMsgTs),
            is_unread: nextUnread,
            unread_manual: (newMsg.is_outgoing || isViewingThisThread)
              ? -1
              : (isFreshIncoming && isNewestMsg ? 1 : updated[idx].unread_manual),
            unread_count: nextUnread ? 1 : 0
          };
          return sortThreadsByActivity(updated);
        }
        if (summary?.id) {
          const effectiveSummaryFolder = (newMsg.source_type === 'page_messenger' || String(newMsg.source_id || summary?.source_id || '').startsWith('src_page_') || newMsg.is_outgoing)
            ? 'INBOX'
            : (summary.inbox_folder || 'INBOX');
          if (!belongsToActiveTab(effectiveSummaryFolder)) {
            return prev;
          }
          const summaryIdStr = String(summary.id);
          return sortThreadsByActivity([{
            ...summary,
            inbox_folder: effectiveSummaryFolder,
            id: summaryIdStr,
            thread_key: newMsg.thread_key || (summary.account_id ? `${summary.account_id}:${summaryIdStr}` : summaryIdStr),
            last_message: previewLabel || summary.last_message || null,
            last_activity: newMsg.created_at || summary.last_activity || new Date().toISOString(),
            // Tin vừa đến chứng tỏ hội thoại CÓ tin — thiếu last_msg_ts sẽ bị
            // tầng "chưa có tin nhắn" của sort sập nhầm xuống đáy list.
            last_msg_ts: extractSnowflakeTimestampMs(newMsg.fb_message_id) || Number(newMsg.timestamp_ms) || Date.parse(newMsg.created_at || '') || Date.now(),
            is_unread: !newMsg.is_outgoing
          }, ...prev]);
        }
        return prev;
      });
      // Existing rows are patched synchronously above. Only fetch the complete
      // list when a legacy event lacks the new summary payload.
      if (!newMsg.thread_summary?.id) loadThreadsRef.current();

      // Hội thoại đang mở trong CRM: tin khách đến khi đang xem = đã đọc luôn
      // (kiểu Messenger) - gỡ nhắc + cờ dính để danh sách không hiện chưa đọc ảo.
      if (!newMsg.is_outgoing && String(activeThreadIdRef.current) === tidStr) {
        fetch('/api/threads/' + encodeURIComponent(tidStr) + '/unread', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ unread: 0 })
        }).catch(() => {});
      }


      // Media URLs are already included in NEW_MESSAGE/THREAD_MESSAGES_UPDATED.
      // Do not replace the live state with a delayed REST response: that response
      // can race a later socket event and make a freshly-arrived message disappear.
    });

    socket.on('MESSAGE_SENT', ({ thread_id, client_message_id, fb_message_id, provisional = false }) => {
      const tidStr = String(thread_id);
      setMessages(prev => {
        const currentMsgs = prev[tidStr] || [];
        return {
          ...prev,
          [tidStr]: currentMsgs.map(m => m.client_message_id === client_message_id ? { ...m, status: 'sent', delivery_status: 'sent', fb_message_id: fb_message_id || m.fb_message_id, error: null } : m)
        };
      });
      // Keep the optimistic sent state while Facebook's late DOM confirmation
      // attaches the official id. An immediate refetch would restore pending.
      // Auto-refetch even after a provisional composer acknowledgement. A
      // burst of sends can make Socket.IO coalesce/miss one UI event, while
      // the durable database already contains every message.
      setTimeout(() => {
        fetch(`/api/threads/${tidStr}/messages`)
          .then(r => r.json())
          .then(data => {
            if (Array.isArray(data)) {
              setMessages(prev => ({
                ...prev,
                [tidStr]: reconcileOutgoingTextEchoes(mergeMessagesWithoutReordering(prev[tidStr] || [], preserveOrderAnchors(data, prev[tidStr] || [])))
              }));
            }
          })
          .catch(() => {});
      }, provisional ? 700 : 300);
    });

    socket.on('THREAD_INBOX_FOLDER_CHANGED', ({ thread_id, inbox_folder }) => {
      const tidStr = String(thread_id);
      setThreads((previous) => previous
        .map((thread) => (String(thread.id) === tidStr ? { ...thread, inbox_folder } : thread))
        .filter(belongsToActiveTab)
      );
      if (!belongsToActiveTab(inbox_folder)) {
        setActiveThreadId((previous) => (String(previous || '') === tidStr ? null : previous));
      }
      loadThreadsRef.current();
      loadWaitingCount();
    });

    socket.on('MESSAGE_REQUEST_REMOVED', ({ thread_id }) => {
      const tidStr = String(thread_id);
      setThreads((previous) => previous.filter((thread) => String(thread.id) !== tidStr));
      setActiveThreadId((previous) => String(previous || '') === tidStr ? null : previous);
      loadThreadsRef.current();
      loadWaitingCount();
    });

    socket.on('MESSAGE_SEND_FAILED', ({ thread_id, client_message_id, error }) => {
      const tidStr = String(thread_id);
      setMessages(prev => {
        const currentMsgs = prev[tidStr] || [];
        return {
          ...prev,
          [tidStr]: currentMsgs.flatMap((message) => {
            if (message.client_message_id !== client_message_id) return [message];
            if (['sent', 'delivered', 'read'].includes(String(message.delivery_status || message.status).toLowerCase())) return [message];
            const isAttachment = Boolean(message.attachment_id || message.attachment
              || message.media_url || message.local_media_path
              || (message.media_type && message.media_type !== 'text'));
            // The CRM owns an attachment bubble once the user submits it.
            // A transport failure must never erase that bubble from history.
            return [{
              ...message,
              status: 'failed',
              delivery_status: 'failed',
              error: typeof error === 'object' ? error : { message: error || (isAttachment ? 'Không gửi được ảnh.' : 'Không gửi được tin nhắn.') }
            }];
          })
        };
      });
    });


    socket.on('INCOMING_CALL_RINGING', (callData) => {
      console.log('[Socket.io] 🔔 INCOMING_CALL_RINGING:', callData);
      setIncomingCallInfo(callData);
    });

    socket.on('INCOMING_CALL_ENDED', (callData) => {
      console.log('[Socket.io] 📴 INCOMING_CALL_ENDED:', callData);
      setIncomingCallInfo(null);
    });

    socket.on('MESSAGE_SEND_ACCEPTED', (accepted) => {
      const tidStr = String(accepted.thread_id);
      setMessages((prev) => ({
        ...prev,
        [tidStr]: (prev[tidStr] || []).map((message) => (
          message.client_message_id === accepted.client_message_id
            ? {
                ...message,
                id: accepted.message_id,
                attempt_id: accepted.attempt_id,
                latest_attempt_id: accepted.attempt_id,
                queue_id: accepted.queue_id,
                status: ['sent', 'delivered', 'read'].includes(String(message.delivery_status || message.status || '').toLowerCase()) ? (message.status || message.delivery_status) : accepted.status,
                delivery_status: ['sent', 'delivered', 'read'].includes(String(message.delivery_status || message.status || '').toLowerCase()) ? (message.delivery_status || message.status) : 'pending',
                attachment: accepted.attachment || message.attachment
              }
            : message
        ))
      }));
    });

    socket.on('MESSAGE_SEND_STATUS', (statusEvent) => {
      const tidStr = String(statusEvent.thread_id);
      setMessages((prev) => ({
        ...prev,
        [tidStr]: (prev[tidStr] || []).map((message) => {
          const matches = message.client_message_id === statusEvent.client_message_id ||
            (statusEvent.message_id && Number(message.id) === Number(statusEvent.message_id));
          if (!matches) return message;
          const currentStatus = String(message.delivery_status || message.status || '').toLowerCase();
          const incomingStatus = String(statusEvent.status || '').toLowerCase();
          if (['sent', 'delivered', 'read'].includes(currentStatus)
            && !['sent', 'delivered', 'read'].includes(incomingStatus)) {
            return {
              ...message,
              attempt_id: statusEvent.attempt_id || message.attempt_id,
              latest_attempt_id: statusEvent.attempt_id || message.latest_attempt_id,
              fb_message_id: statusEvent.fb_message_id || message.fb_message_id
            };
          }
          if (statusEvent.status === 'failed' && ['sent', 'delivered', 'read'].includes(currentStatus)) {
            return message;
          }
          return statusEvent.status === 'failed' ? {
            ...message,
            status: 'failed',
            delivery_status: 'failed',
            error: statusEvent.error || { message: 'Không gửi được ảnh.' }
          } : {
            ...message,
            attempt_id: statusEvent.attempt_id || message.attempt_id,
            latest_attempt_id: statusEvent.attempt_id || message.latest_attempt_id,
            status: statusEvent.status,
            delivery_status: statusEvent.status === 'sent' ? 'sent' : 'pending',
            fb_message_id: statusEvent.fb_message_id || message.fb_message_id,
            error: statusEvent.error || null
          };
        })
      }));
    });
    socket.on('SEND_ERROR', ({ client_message_id, error, code, message_id }) => {
      if (!client_message_id && !message_id) return;
      setMessages((prev) => {
        const next = { ...prev };
        Object.keys(next).forEach((threadId) => {
          next[threadId] = next[threadId].map((message) => {
            const matches = (client_message_id && message.client_message_id === client_message_id) || (message_id && Number(message.id) === Number(message_id));
            if (!matches || ['sent', 'delivered', 'read'].includes(String(message.delivery_status || message.status).toLowerCase())) return message;
            return { ...message, status: 'failed', delivery_status: 'failed', error: { code: code || 'SEND_ERROR', message: error || 'Không gửi được tin nhắn.' } };
          });
        });
        return next;
      });
    });

    socket.on('THREAD_MESSAGES_UPDATED', ({ thread_id, thread_key, account_id, messages: syncedMsgs, authoritative = false, history_completed }) => {
      const tidStr = String(thread_id);
      if (historySyncTimeoutRef.current) {
        clearTimeout(historySyncTimeoutRef.current);
        historySyncTimeoutRef.current = null;
      }
      setHistorySyncingThreadId((current) => String(current || '') === tidStr ? null : current);
      if (history_completed !== undefined) {
        setThreads((prev) => prev.map((t) => String(t.id) === tidStr ? { ...t, history_completed } : t));
      }
      if (Array.isArray(syncedMsgs) && syncedMsgs.length > 0) {
        const capNow = Date.now() + 60000;
        let newestSyncedMsg = null;
        let newestSyncedTs = 0;
        for (const sm of syncedMsgs) {
          const ts = Number(sm?.timestamp_ms) || 0;
          if (ts > newestSyncedTs && ts <= capNow) {
            newestSyncedTs = ts;
            newestSyncedMsg = sm;
          }
        }
        if (newestSyncedTs > 0) {
          const syncedPreview = String(newestSyncedMsg?.content || '').trim()
            || (String(newestSyncedMsg?.media_type || '').toLowerCase() === 'video'
              ? '[Video]'
              : ((newestSyncedMsg?.media_url || newestSyncedMsg?.attachment_id || String(newestSyncedMsg?.media_type || '').toLowerCase() === 'image')
                ? '[Ảnh]'
                : ''));
          setThreads((prev) => {
            const idx = prev.findIndex((t) => String(t.id) === tidStr);
            if (idx < 0) return prev;
            const curTs = Number(prev[idx].last_msg_ts) || 0;
            if (newestSyncedTs <= curTs && (!syncedPreview || prev[idx].last_message === syncedPreview)) {
              return prev;
            }
            const nextList = [...prev];
            const bestTs = Math.max(curTs, newestSyncedTs);
            nextList[idx] = {
              ...nextList[idx],
              last_msg_ts: bestTs,
              last_activity: new Date(bestTs).toISOString(),
              ...(newestSyncedTs >= curTs && syncedPreview ? { last_message: syncedPreview } : {}),
            };
            return sortThreadsByActivity(nextList);
          });
        }
      }
      setMessages(prev => {
        const existing = prev[tidStr] || [];
        const mergedMap = new Map();
        const reconciledOptimisticClients = new Set();

        const messageKey = (message) => {
          if (message.fb_message_id) return `fb_${message.fb_message_id}`;
          if (message.client_message_id) return `client_${message.client_message_id}`;
          if (message.id != null) return `id_${message.id}`;
          return `fallback_${message.timestamp_ms || message.created_at || 0}_${message.is_outgoing ? 1 : 0}_${message.content || ''}`;
        };

        const stripMsgSuffix = (v) => String(v || '').replace(/_media(?:_\d+)?$/, '').replace(/__bubble_\d+$/, '').trim();
        const existingOwnedFbIds = new Set(
          existing
            .map((e) => stripMsgSuffix(e?.fb_message_id))
            .filter((id) => id && !id.startsWith('pending_') && !id.startsWith('dom_'))
        );

        // Nạp tin nhắn vừa sync
        (syncedMsgs || []).forEach(m => {
          let key = messageKey(m);
          let reconciledMessage = m;

          // Messenger and the optimistic CRM image have different ids/URLs.
          // Fold the official observation into the recent pending bubble.
          const syncedFbCleanForGuard = stripMsgSuffix(m.fb_message_id);
          const alreadyOwnedInExisting = Boolean(syncedFbCleanForGuard && existingOwnedFbIds.has(syncedFbCleanForGuard));
          if (m.is_outgoing && !alreadyOwnedInExisting) {
            const syncedIsMedia = !!(m.attachment_id || m.media_url || m.local_media_path || (m.media_type && m.media_type !== 'text'));
            const syncedAt = Number(m.timestamp_ms) || Date.parse(m.created_at || '') || 0;
            const syncedFbClean = syncedFbCleanForGuard;
            const syncedBareSf = extractBareSnowflakeId(syncedFbClean);
            const syncedMediaType = String(m.media_type || '').toLowerCase();
            const optimistic = existing
              .filter((candidate) => {
              if (!candidate.is_outgoing || !candidate.client_message_id) return false;
              const candFbClean = stripMsgSuffix(candidate.fb_message_id);
              const candBareSf = extractBareSnowflakeId(candFbClean);
              if (candFbClean.startsWith('mid.') && syncedFbClean.startsWith('mid.') && candFbClean !== syncedFbClean) return false;
              if (candBareSf && syncedBareSf && candBareSf !== syncedBareSf) return false;
              const candidatePending = candidate.status === 'sending' || candidate.delivery_status === 'pending' || candFbClean.startsWith('pending_');
              const candidateUsesTemporaryId = !candFbClean.startsWith('mid.') && !candFbClean.includes('@msgr.');
              if (!candidatePending && !candidateUsesTemporaryId) return false;
              if (reconciledOptimisticClients.has(String(candidate.client_message_id))) return false;
              const candidateIsMedia = !!(candidate.attachment_id || candidate.media_url || candidate.local_media_path || (candidate.media_type && candidate.media_type !== 'text'));
              if (candidateIsMedia !== syncedIsMedia) return false;
              if (syncedIsMedia) {
                const candMediaType = String(candidate.media_type || '').toLowerCase();
                if (syncedMediaType && candMediaType && syncedMediaType !== candMediaType) return false;
                if (m.attachment_id && candidate.attachment_id && String(m.attachment_id) !== String(candidate.attachment_id)) return false;
              }
              const candidateAt = Number(candidate.timestamp_ms) || Date.parse(candidate.created_at || '') || 0;
              if (syncedAt && candidateAt && (syncedAt < candidateAt - 15000 || Math.abs(syncedAt - candidateAt) > 120000)) return false;
              return syncedIsMedia || String(candidate.content || '') === String(m.content || '');
              })
              .sort((left, right) => {
                const leftAt = Number(left.timestamp_ms) || Date.parse(left.created_at || '') || 0;
                const rightAt = Number(right.timestamp_ms) || Date.parse(right.created_at || '') || 0;
                return (leftAt - rightAt) || (Number(left.id) || 0) - (Number(right.id) || 0);
              })[0];
            if (optimistic) {
              const mergedAttId = m.attachment_id || optimistic.attachment_id;
              key = `client_${optimistic.client_message_id}`;
              reconciledOptimisticClients.add(String(optimistic.client_message_id));
              reconciledMessage = {
                ...optimistic,
                ...m,
                content: resolveMergedMessageContent(m, optimistic),
                attachment_id: mergedAttId,
                client_message_id: optimistic.client_message_id,
                local_media_path: mergedAttId ? null : (m.local_media_path || optimistic.local_media_path),
                media_url: optimistic.attachment_id
                  ? (optimistic.media_url || m.media_url)
                  : (m.media_url || optimistic.media_url),
                // An authoritative history snapshot owns the final Messenger
                // DOM position. Live confirmations still keep the optimistic
                // bubble stationary until that canonical snapshot arrives.
                sequence_order: authoritative ? m.sequence_order : (optimistic.sequence_order ?? m.sequence_order),
                timestamp_ms: authoritative ? m.timestamp_ms : (optimistic.timestamp_ms || m.timestamp_ms),
                created_at: authoritative ? m.created_at : (optimistic.created_at || m.created_at),
                order_anchor_ms: optimistic.order_anchor_ms,
                delivery_status: 'sent',
                status: 'sent'
              };
            }
          }
          mergedMap.set(key, { ...reconciledMessage, thread_key: m.thread_key || thread_key, account_id: m.account_id || account_id, status: 'sent' });
        });

        // Giữ lại các tin nhắn pending/failed/realtime chưa có trong bản sync
        existing.forEach(m => {
          const key = messageKey(m);
          const keepOptimistic = m.status === 'sending' || m.status === 'failed' || m.delivery_status === 'pending';
          if (!mergedMap.has(key) && (!authoritative || keepOptimistic)) {
            mergedMap.set(key, m);
          } else if ((m.status === 'sending' || m.status === 'failed') && !reconciledOptimisticClients.has(String(m.client_message_id || ''))) {
            const durable = mergedMap.get(key);
            const durableStatus = String(durable?.delivery_status || durable?.status || '').toLowerCase();
            if (!['sent', 'delivered', 'read'].includes(durableStatus)) {
              mergedMap.set(key, { ...durable, status: m.status, error: m.error });
            }
          }
        });

        const authoritativeSnapshot = reconcileOutgoingTextEchoes(Array.from(mergedMap.values()));
        // A user-requested older-history page is an authoritative DB snapshot.
        // The append-only merge below intentionally rejects rows older than the
        // visible tail to protect realtime replay, but that also hid every
        // valid historical message just fetched after CRM was scrolled up.
        // Render this complete snapshot in its durable server sequence instead.
        const mergedArray = authoritative
          ? sortMessagesChronologically(preserveOrderAnchors(authoritativeSnapshot, existing))
          : mergeMessagesWithoutReordering(existing, authoritativeSnapshot);

        return {
          ...prev,
          [tidStr]: mergedArray
        };
      });
    });

    socket.on('BULK_HISTORY_SYNC_PROGRESS', (progress) => {
      setBulkHistoryProgress(progress);
      if (progress?.status === 'completed') {
        loadThreadsRef.current();
        if (activeThreadId) {
          const threadId = String(activeThreadId);
          fetch(`/api/threads/${threadId}/messages`)
            .then((response) => response.json())
            .then((data) => {
              if (Array.isArray(data)) setMessages((previous) => ({ ...previous, [threadId]: reconcileOutgoingTextEchoes(mergeMessagesWithoutReordering(previous[threadId] || [], preserveOrderAnchors(data, previous[threadId] || []))) }));
            })
            .catch(() => {});
        }
      }
    });

    socket.on('EXTENSION_CONNECTION_CHANGED', ({ account_id, is_connected }) => {
      setAccounts(prev => prev.map(a => String(a.id) === String(account_id) ? { ...a, is_extension_connected: is_connected } : a));
      if (!is_connected) return;
      loadThreadsRef.current();
      setTimeout(() => {
        const currentThreadId = activeThreadIdRef.current;
        if (!currentThreadId) return;
        const currentThread = threadsRef.current.find((thread) => String(thread.id) === String(currentThreadId));
        if (currentThread && String(currentThread.account_id || '') !== String(account_id || '')) return;
        fetch(`/api/threads/${encodeURIComponent(String(currentThreadId))}/messages`)
          .then((response) => response.json())
          .then((data) => {
            if (!Array.isArray(data)) return;
            setMessages((previous) => ({ ...previous, [String(currentThreadId)]: reconcileOutgoingTextEchoes(mergeMessagesWithoutReordering(previous[String(currentThreadId)] || [], preserveOrderAnchors(data, previous[String(currentThreadId)] || []))) }));
          })
          .catch(() => {});
      }, 750);
    });

    socket.on('CONTACT_UPDATED', (contactUpdate = {}) => {
      const { thread_id, avatar_url, name, nickname, phone, phone_category, phone_category_label, email, tags, status_id, status_name, status_color, phone_source, phone_captured_at, profile_url } = contactUpdate;
      if (thread_id == null) return;
      const tidStr = String(thread_id);
      const hasEmailPatch = email !== undefined && (email === '' || (email !== null && String(email).trim() !== ''));
      const contactPatch = {
        ...(avatar_url ? { avatar_url } : {}),
        ...(profile_url ? { profile_url } : {}),
        ...(name ? { name } : {}),
        ...(nickname !== undefined ? { nickname } : {}),
        ...(phone ? { phone } : {}),
        ...(phone_category !== undefined ? { phone_category } : {}),
        ...(phone_category_label !== undefined ? { phone_category_label } : {}),
        ...(hasEmailPatch ? { email: String(email).trim() } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(status_id !== undefined ? { status_id, status_name: status_name || null, status_color: status_color || null } : {}),
        ...(phone_source !== undefined ? { phone_source } : {}),
        ...(phone_captured_at !== undefined ? { phone_captured_at } : {})
      };
      setThreads(prev => prev.map(t => String(t.id) === tidStr ? {
        ...t,
        ...(avatar_url ? { avatar_url } : {}),
        ...(profile_url ? { profile_url } : {}),
        ...(name ? { contact_name: name } : {}),
        ...(nickname !== undefined ? { nickname } : {}),
        ...(phone ? { phone } : {}),
        ...(phone_category !== undefined ? { phone_category } : {}),
        ...(phone_category_label !== undefined ? { phone_category_label } : {}),
        ...(hasEmailPatch ? { email: String(email).trim() } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(status_id !== undefined ? { status_id, status_name: status_name || null, status_color: status_color || null } : {})
      } : t));
      setContacts(prev => ({
        ...prev,
        [tidStr]: { ...prev[tidStr], thread_id: tidStr, ...contactPatch }
      }));
      if (tidStr === String(activeThreadIdRef.current || '') && phone === undefined) {
        fetch(`/api/contacts/${encodeURIComponent(tidStr)}`)
          .then((r) => (r.ok ? r.json().catch(() => null) : null))
          .then((data) => {
            if (!data) return;
            setContacts((prev) => ({ ...prev, [tidStr]: { thread_id: tidStr, ...data } }));
          })
          .catch(() => {});
      }
    });

    socket.on('PAGE_PROFILE_SCRAPE_FAILED', (payload = {}) => {
      try {
        window.dispatchEvent(new CustomEvent('crm:page-profile-scrape-failed', { detail: payload }));
      } catch (_) {}
    });

    socket.on('INBOX_SOURCES_UPDATED', (payload = {}) => {
      loadInboxSources();
      if (payload?.status === 'TOKEN_EXPIRED' && typeof onExpiredPagesAlert === 'function') {
        onExpiredPagesAlert(payload);
      }
      try {
        window.dispatchEvent(new CustomEvent('crm:refresh-capabilities', { detail: payload }));
      } catch (_) {}
    });

    socket.on('PAGE_TOKENS_EXPIRED_ALERT', (payload = {}) => {
      loadInboxSources();
      if (typeof onExpiredPagesAlert === 'function') {
        onExpiredPagesAlert(payload);
      }
    });

    // spec 035: merges the server's fully-resolved phone/provenance/candidate
    // view directly, regardless of which thread is currently active - keeps
    // the background cache correct for whenever the operator switches to it,
    // and never overwrites a manual/legacy value since the server itself
    // already refused to change `phone` in that case.
    socket.on('PHONE_CAPTURED', ({ thread_id, phone, phone_source, phone_captured_at, phone_category, phone_category_label, phone_capture, phone_candidates }) => {
      const tidStr = String(thread_id);
      setThreads(prev => prev.map(t => String(t.id) === tidStr ? {
        ...t,
        ...(phone ? { phone } : {}),
        ...(phone_category !== undefined ? { phone_category } : {}),
        ...(phone_category_label !== undefined ? { phone_category_label } : {}),
      } : t));
      setContacts(prev => ({
        ...prev,
        [tidStr]: {
          ...prev[tidStr],
          thread_id: tidStr,
          phone,
          phone_source,
          phone_captured_at,
          phone_category,
          phone_category_label,
          phone_capture,
          phone_candidates
        }
      }));
    });

    socket.on('MESSAGE_UNSENT', ({ fb_message_id }) => {
      setMessages(prev => {
        const updated = {};
        Object.entries(prev).forEach(([tid, msgs]) => {
          updated[tid] = msgs.map(m => m.fb_message_id === fb_message_id ? { ...m, is_unsent: true } : m);
        });
        return updated;
      });
    });

    socket.on('ACCOUNT_STATUS_CHANGED', ({ account_id, status, cookie_status }) => {
      if (status === 'CHECKPOINT' || cookie_status === 'DIE') setHasCheckpoint(true);
      if (status === 'ACTIVE' && account_id && typeof onAccountRestored === 'function') {
        onAccountRestored(String(account_id));
      }
      if (account_id && status) {
        setAccounts((prev) => prev.map((a) => (
          String(a.id) === String(account_id)
            ? { ...a, status, ...(cookie_status ? { cookie_status } : {}) }
            : a
        )));
      }
      loadAccounts();
    });

    socket.on('ACCOUNT_SESSION_LOGGED_OUT', (payload) => {
      if (!payload || !payload.account_id) return;
      const accId = String(payload.account_id);
      const nextStatus = payload.reason === 'checkpoint' ? 'CHECKPOINT' : 'DISCONNECTED';
      setHasCheckpoint(true);
      setAccounts((prev) => prev.map((a) => (
        String(a.id) === accId
          ? { ...a, status: nextStatus, cookie_status: 'DIE' }
          : a
      )));
      if (typeof onAccountLoggedOut === 'function') {
        onAccountLoggedOut(payload);
      }
      try {
        const electronApi = typeof window !== 'undefined' ? window.electronAPI : null;
        if (electronApi && typeof electronApi.notifyIncomingMessage === 'function') {
          const accName = payload.account_name || accId;
          electronApi.notifyIncomingMessage({
            threadId: '',
            title: payload.reason === 'checkpoint' ? `Checkpoint: ${accName}` : `Mất đăng nhập: ${accName}`,
            body: 'Tài khoản Facebook đã bị đăng xuất khỏi trình duyệt. Vui lòng đăng nhập lại để tiếp tục đồng bộ tin nhắn.',
            channelLabel: 'Cảnh báo tài khoản',
            avatarUrl: resolveNotificationAvatarUrl(payload.avatar_url),
          });
        }
      } catch (_) {}
      loadAccounts();
    });

    socket.on('INCOMING_DESKTOP_NOTIFY', (payload) => {
      if (!payload || !payload.thread_id) return;
      const tidStr = String(payload.thread_id);
      const previewBody = String(payload.body || '').trim();
      if (!previewBody) return;
      if (!shouldNotifyIncomingDesktopMessage(tidStr, payload, previewBody)) return;
      const matchedThread = (threadsRef.current || []).find((t) => String(t.id) === tidStr) || null;
      const title = matchedThread?.nickname
        || matchedThread?.contact_name
        || payload.contact_name
        || payload.sender_name
        || 'Tin nhắn mới';
      const senderPrefix = (payload.sender_name && String(payload.sender_name).trim().toLowerCase() !== String(title).trim().toLowerCase())
        ? `${String(payload.sender_name).trim()}: `
        : '';
      const body = `${senderPrefix}${previewBody}`.slice(0, 140);
      const isPageThread = Boolean(
        payload.is_page
        || matchedThread?.source_type === 'page_messenger'
        || String(matchedThread?.source_id || '').startsWith('src_page_')
      );
      const avatarUrl = resolveNotificationAvatarUrl(matchedThread?.avatar_url || payload.avatar_url);
      try { playMessageSound(); } catch (_) {}
      try {
        window.electronAPI?.notifyIncomingMessage?.({
          threadId: tidStr,
          title,
          body,
          avatarUrl,
          channelLabel: isPageThread ? 'Page' : 'Cá nhân',
        });
      } catch (_) {}
    });

    socket.on('ACCOUNT_COOKIE_STATUS_CHANGED', ({ account_id, cookie_status }) => {
      if (cookie_status === 'DIE') setHasCheckpoint(true);
      setAccounts((prev) => prev.map((a) => (
        String(a.id) === String(account_id)
          ? { ...a, cookie_status }
          : a
      )));
      loadAccounts();
    });

    socket.on('ACCOUNT_REMOVED', ({ account_id, removed_source_ids }) => {
      const removedAccountId = String(account_id || '');
      const removedSourceIdSet = new Set(
        Array.isArray(removed_source_ids) ? removed_source_ids.map((id) => String(id)) : [`src_personal_${removedAccountId}`]
      );
      const isRemovedThread = (thread) => (
        String(thread?.account_id || '') === removedAccountId
        || (thread?.source_id && removedSourceIdSet.has(String(thread.source_id)))
      );
      const removedThreadIds = new Set(
        threadsRef.current
          .filter(isRemovedThread)
          .map((thread) => String(thread.id))
      );
      setAccounts((previous) => {
        const nextAccounts = previous.filter((account) => String(account.id) !== removedAccountId);
        accountsRef.current = nextAccounts;
        return nextAccounts;
      });
      setThreads((previous) => previous.filter((thread) => !isRemovedThread(thread)));
      setMessages((previous) => Object.fromEntries(
        Object.entries(previous).filter(([threadId]) => !removedThreadIds.has(String(threadId)))
      ));
      setActiveThreadId((previous) => removedThreadIds.has(String(previous || '')) ? null : previous);
      loadInboxSources();
      loadThreadsRef.current();
      loadWaitingCount();
    });

    socket.on('FACEBOOK_SYNC_STARTED', ({ account_id, tab_count }) => {
      if (String(requestedFacebookSyncRef.current || '') !== String(account_id || '')) return;
      setAccountSyncing({ accountId: String(account_id), tabCount: Math.max(0, Number(tab_count) || 0) });
    });

    socket.on('AI_PAUSED', ({ thread_id, until }) => {
      const tidStr = String(thread_id);
      setThreads(prev => prev.map(t => String(t.id) === tidStr ? { ...t, ai_paused_until: until } : t));
    });
    socket.on('THREAD_ASSIGNED', () => loadThreadsRef.current());
    socket.on('THREAD_SEEN', (payload) => {
      const tid = String(payload?.thread_id || '');
      const mid = String(payload?.last_seen_message_id || '');
      if (!tid) return;
      setThreads((prev) => prev.map((t) => (String(t.id) === tid
        ? { ...t, last_seen_message_id: mid }
        : t)));
    });
    socket.on('THREAD_PIN_CHANGED', (payload) => {
      const tid = String(payload?.thread_id || '');
      const next = Number(payload?.pinned) === 1;
      if (!tid) return;
      const pinnedAt = typeof payload?.pinned_at === 'string' ? payload.pinned_at : null;
      setThreads((prev) => prev.map((t) => (String(t.id) === tid
        ? { ...t, pinned: next ? 1 : 0, pinned_at: next ? (pinnedAt || t.pinned_at) : null }
        : t)));
    });
    socket.on('THREAD_UNREAD_CHANGED', (payload) => {
      const tid = String(payload?.thread_id || '');
      const next = Number(payload?.is_unread) === 1;
      if (!tid) return;
      // Thread đang mở trong CRM thì không nhảy sang chưa đọc (người dùng
      // đang nhìn nó rồi); server-side sync sẽ tự hiệu chỉnh về sau.
      if (next && String(activeThreadIdRef.current) === tid) return;
      // Sort lại ngay: tin mới -> thread nhảy lên đầu nhóm chưa đọc,
      // đánh dấu đã đọc -> thread tụt về vị trí theo last_activity như Messenger.
      const nextActivity = typeof payload?.last_activity === 'string' ? payload.last_activity : null;
      setThreads((prev) => sortThreadsByActivity(prev.map((t) => (String(t.id) === tid
        ? { ...t, is_unread: next ? 1 : 0, unread_manual: payload?.unread_manual !== undefined ? Number(payload.unread_manual) : (next ? 0 : -1), unread_count: next ? (Number(t.unread_count) || 1) : 0, ...(nextActivity ? { last_activity: nextActivity, last_msg_ts: Math.max(Number(t.last_msg_ts) || 0, Date.parse(nextActivity) || 0) } : {}) }
        : t))));
    });
    const handleLeadTagsUpdated = () => {
      window.dispatchEvent(new CustomEvent('crm:lead-tags-updated'));
    };
    socket.on('LEAD_TAGS_UPDATED', handleLeadTagsUpdated);
    socket.on('THREAD_COMPLETED', () => loadThreadsRef.current());
    socket.on('INBOX_SOURCE_ADDED', () => { loadInboxSources(); loadThreadsRef.current(); });
    socket.on('INBOX_SOURCE_REMOVED', () => { loadInboxSources(); loadThreadsRef.current(); });
    socket.on('INBOX_SOURCE_STATUS_CHANGED', () => { loadInboxSources(); loadThreadsRef.current(); });
    socket.on('INBOX_SOURCE_UPDATED', () => { loadInboxSources(); loadThreadsRef.current(); });

    const handleCampaignEvent = (event) => {
      if (activeCampaignId && String(event?.campaign_id) === String(activeCampaignId)) setCampaignRefreshVersion((version) => version + 1);
    };
    socket.on('CAMPAIGN_UPDATED', handleCampaignEvent);
    socket.on('CAMPAIGN_RECIPIENT_UPDATED', handleCampaignEvent);
    socket.on('CAMPAIGN_AUDIT_EVENT', handleCampaignEvent);
    socket.on('THREADS_SYNCED', ({ account_id, threads: syncedThreads }) => {
      if (!syncedThreads || !Array.isArray(syncedThreads)) return;
      if (String(requestedFacebookSyncRef.current || '') === String(account_id || '')) {
        requestedFacebookSyncRef.current = null;
        setAccountSyncing(null);
      }
      if (!accountsRef.current.some((account) => String(account.id) === String(account_id))) return;
      loadWaitingCount();
      setThreads(prev => {
        const waitingTabActive = activeTabRef.current === 'WAITING';
        const belongsToCurrentTab = (thread) => {
          const isRequest = ['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE']
            .includes(String(thread?.inbox_folder || 'INBOX'));
          return waitingTabActive ? isRequest : !isRequest;
        };
        const relevantSyncedThreads = syncedThreads.filter(belongsToCurrentTab);
        const currentTabThreads = prev.filter(belongsToCurrentTab);
        if (relevantSyncedThreads.length === 0) {
          return currentTabThreads.length === prev.length ? prev : currentTabThreads;
        }
        const accIdStr = String(account_id || '');
        const updatedThreads = [...currentTabThreads];

        for (const synced of relevantSyncedThreads) {
          const syncedIdStr = String(synced.id || synced.thread_id || '');
          const syncedAccStr = String(synced.account_id || account_id || '');

          const idx = updatedThreads.findIndex(t => 
            String(t.id || t.thread_id || '') === syncedIdStr && String(t.account_id || accIdStr) === syncedAccStr
          );

          if (idx >= 0) {
            updatedThreads[idx] = {
              ...updatedThreads[idx],
              ...synced,
              thread_key: synced.thread_key || updatedThreads[idx].thread_key || (syncedAccStr ? `${syncedAccStr}:${syncedIdStr}` : syncedIdStr),
              contact_name: synced.contact_name || synced.name || updatedThreads[idx].contact_name,
              avatar_url: synced.avatar_url || updatedThreads[idx].avatar_url,
              phone: synced.phone || updatedThreads[idx].phone,
              email: synced.email || updatedThreads[idx].email,
              ...(String(syncedIdStr) === String(activeThreadIdRef.current) || (Number(synced.unread_manual) !== 1 && Number(updatedThreads[idx].unread_manual) === -1 && !(Number(synced.last_msg_ts || 0) > Number(updatedThreads[idx].last_msg_ts || 0)))
                ? { is_unread: 0, unread_manual: -1, unread_count: 0 }
                : {})
            };
          } else {
            updatedThreads.push({
              ...synced,
              thread_key: synced.thread_key || (syncedAccStr || accIdStr ? `${syncedAccStr || accIdStr}:${syncedIdStr}` : syncedIdStr),
              account_id: syncedAccStr || accIdStr
            });
          }
        }

        return sortThreadsByActivity(updatedThreads);
      });
    });

    socket.on('THREAD_HISTORY_COMPLETED', ({ thread_id }) => {
      const tid = String(thread_id || '');
      setThreads((prev) => prev.map((t) => String(t.id) === tid ? { ...t, history_completed: 1 } : t));
    });

    socket.on('THREAD_HISTORY_RESET', ({ thread_id }) => {
      const tid = String(thread_id || '');
      setThreads((prev) => prev.map((t) => String(t.id) === tid ? { ...t, history_completed: 0 } : t));
    });

    return () => {
      socket.off('NEW_MESSAGE');
      socket.off('THREAD_LIST_UPDATED');
      socket.off('MESSAGE_SENT');
      socket.off('THREAD_INBOX_FOLDER_CHANGED');
      socket.off('MESSAGE_REQUEST_REMOVED');
      socket.off('MESSAGE_SEND_FAILED');
      socket.off('MESSAGE_SEND_ACCEPTED');
      socket.off('MESSAGE_SEND_STATUS');
      socket.off('SEND_ERROR');
      socket.off('THREAD_MESSAGES_UPDATED');
      socket.off('THREAD_HISTORY_COMPLETED');
      socket.off('THREAD_HISTORY_RESET');
      socket.off('BULK_HISTORY_SYNC_PROGRESS');
      socket.off('EXTENSION_CONNECTION_CHANGED');
      socket.off('MESSAGE_UNSENT');
      socket.off('ACCOUNT_STATUS_CHANGED');
      socket.off('ACCOUNT_SESSION_LOGGED_OUT');
      socket.off('INCOMING_DESKTOP_NOTIFY');
      socket.off('ACCOUNT_COOKIE_STATUS_CHANGED');
      socket.off('ACCOUNT_REMOVED');
      socket.off('FACEBOOK_SYNC_STARTED');
      socket.off('AI_PAUSED');
      socket.off('THREAD_ASSIGNED');
      socket.off('LEAD_TAGS_UPDATED', handleLeadTagsUpdated);
      socket.off('THREAD_COMPLETED');
      socket.off('THREADS_SYNCED');
      socket.off('INBOX_SOURCE_ADDED');
      socket.off('INBOX_SOURCE_REMOVED');
      socket.off('INBOX_SOURCE_STATUS_CHANGED');
      socket.off('INBOX_SOURCE_UPDATED');
      socket.off('INBOX_SOURCES_UPDATED');
      socket.off('PAGE_TOKENS_EXPIRED_ALERT');
      socket.off('CAMPAIGN_UPDATED', handleCampaignEvent);
      socket.off('CAMPAIGN_RECIPIENT_UPDATED', handleCampaignEvent);
      socket.off('CAMPAIGN_AUDIT_EVENT', handleCampaignEvent);
    };
  }, [socket, loadAccounts, loadInboxSources, loadWaitingCount, activeCampaignId]);

}
