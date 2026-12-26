import { useCallback } from 'react';
import {
  sortThreadsByActivity,
  isPlaceholderContactName,
  getVerifiedContactName,
} from '../models/index.js';
import { crmApi } from '../services/crmApi.service.js';
import { reconcileOutgoingTextEchoes } from '../utils/messageStateHelpers.js';

export function useThreadActions({
  socket,
  isConnected,
  sessionUser,
  setSessionUser,
  setLicenseStatus,
  activeThreadId,
  setActiveThreadId,
  selectedThread,
  threads,
  setThreads,
  setAccounts,
  setWaitingCount,
  setMessages,
  setContacts,
  contactRequestVersionRef,
  leadStatuses,
  loadThreads,
  requestThreadNavigation,
  requestThreadMessageSync,
  setActiveModal,
  setCampaignSelectionMode,
  setSelectedCampaignThreadIds,
  setActiveCampaignId,
  setDateRange,
  setDateFilterIds,
  bulkHistoryProgress,
  setBulkHistoryProgress,
}) {
  const handleStageAttachment = useCallback(async (file) => {
    if (!activeThreadId) throw new Error('Chưa chọn hội thoại.');
    return crmApi.stageOutboundAttachment(activeThreadId, file);
  }, [activeThreadId]);

  const handleDiscardAttachment = useCallback(async (attachmentId) => {
    if (!activeThreadId) throw new Error('Chưa chọn hội thoại.');
    return crmApi.discardOutboundAttachment(activeThreadId, attachmentId);
  }, [activeThreadId]);

  const handleSendMessage = async (payloadOrText, legacyClientMessageId = null) => {
    if (!activeThreadId) return;
    const threadIdStr = String(activeThreadId);
    const payload = typeof payloadOrText === 'string'
      ? {
          contract_version: 2,
          content: payloadOrText,
          client_message_id: legacyClientMessageId ||
            ('client_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)),
          attachment_id: null
        }
      : {
          contract_version: 2,
          content: payloadOrText?.content || '',
          client_message_id: payloadOrText?.client_message_id,
          attachment_id: payloadOrText?.attachment_id || null,
          attachment: payloadOrText?.attachment || null,
          mentions: Array.isArray(payloadOrText?.mentions) ? payloadOrText.mentions : []
        };
    if (!payload.client_message_id) throw new Error('Thiếu mã tin nhắn phía CRM.');
    const hasAttachment = Boolean(payload.attachment_id || payload.attachment?.media_type || payload.attachment?.preview_url);
    // Preserve caption/text when attachment is present
    const outboundContent = String(payload.content || '').trim();
    // Do not create a phantom CRM bubble for an empty transport event.
    // Real video/image sends always carry an attachment identity.
    if (!outboundContent && !hasAttachment) return;

    const newMsg = {
      client_message_id: payload.client_message_id,
      content: outboundContent,
      attachment_id: payload.attachment_id,
      attachment: payload.attachment,
      media_type: payload.attachment?.media_type || 'text',
      media_url: payload.attachment?.preview_url || null,
      media_name: payload.attachment?.safe_name || payload.attachment?.original_name || null,
      media_mime_type: payload.attachment?.mime_type || null,
      media_size: payload.attachment?.byte_size || null,
      is_outgoing: true,
      direction_status: 'confirmed',
      // Attachment transport runs independently in the extension. This key
      // and lock belong only to the CRM view and are never replaced by queue,
      // database or Messenger confirmation identifiers.
      ui_render_key: `crm_${payload.client_message_id}`,
      ui_position_locked: Boolean(payload.attachment_id || payload.attachment),
      // Stable UI position assigned before the upload starts.
      order_anchor_ms: Date.now(),
      created_at: new Date().toISOString(),
      status: 'sending',
      delivery_status: 'pending'
    };

    setMessages((prev) => {
      const currentList = prev[threadIdStr] || [];
      const maxSequence = currentList.reduce((max, m) => Math.max(max, Number(m?.sequence_order ?? m?.id) || 0), 0);
      const optimisticMsg = {
        ...newMsg,
        sequence_order: maxSequence + 1
      };
      return {
        ...prev,
        // Reconcile after optimistic append: history can insert an incoming echo just before CRM adds its outgoing bubble.
        [threadIdStr]: reconcileOutgoingTextEchoes([...currentList, optimisticMsg])
      };
    });

    // Socket.IO buffers outbound events during a short reconnect. The
    // extension worker is deliberately refreshed after desktop startup, and
    // treating that small window as a hard failure drops the operator text
    // before it ever reaches the backend. Emit whenever the socket instance
    // exists and let its reconnect queue preserve the message.
    if (socket) {
      socket.emit('SEND_MESSAGE', {
        // Plain text uses the low-latency direct Messenger path. Rich-message
        // queueing is reserved for attachments, which need integrity tracking.
        contract_version: payload.attachment_id || payload.attachment ? 2 : 1,
        thread_id: threadIdStr,
        client_message_id: payload.client_message_id,
        content: outboundContent,
        attachment_id: payload.attachment_id,
        ...(payload.mentions?.length ? { mentions: payload.mentions } : {})
      });
      return;
    }

    setMessages((prev) => ({
      ...prev,
      [threadIdStr]: (prev[threadIdStr] || []).map((message) => (
        message.client_message_id === payload.client_message_id
          ? {
              ...message,
              status: 'failed',
              delivery_status: 'failed',
              error: { code: 'SOCKET_DISCONNECTED', message: 'CRM chưa kết nối backend.' }
            }
          : message
      ))
    }));
  };

  const handleRetryMessage = (msg) => {
    if (!msg) return;
    if (msg.attachment_id && socket) {
      socket.emit('RETRY_MESSAGE', { thread_id: String(activeThreadId), message_id: msg.id, expected_latest_attempt_id: msg.latest_attempt_id || msg.attempt_id || null });
      return;
    }
    if (msg.content) {
      if (activeThreadId && msg.client_message_id) {
        const tid = String(activeThreadId);
        setMessages((prev) => ({
          ...prev,
          [tid]: (prev[tid] || []).filter((m) => m.client_message_id !== msg.client_message_id)
        }));
      }
      handleSendMessage(msg.content, 'retry_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
    }
  };

  const handleAssignStaff = async (threadId) => {
    const threadIdStr = String(threadId);
    try {
      await crmApi.assignThread(threadIdStr);
      setThreads((prev) => prev.map((t) => (String(t.id) === threadIdStr ? { ...t, status: 'ASSIGNED', assigned_user_id: sessionUser.id } : t)));
    } catch (e) { console.error('Assign error:', e); }
  };

  const handleCompleteThread = async (threadId) => {
    const threadIdStr = String(threadId);
    await crmApi.completeThread(threadIdStr);
    setThreads((prev) => prev.map((t) => (String(t.id) === threadIdStr ? { ...t, status: 'COMPLETED' } : t)));
  };

  const handlePauseAi = async (threadId) => {
    const threadIdStr = String(threadId);
    const data = await crmApi.pauseThreadAi(threadIdStr);
    setThreads((prev) => prev.map((t) => (String(t.id) === threadIdStr ? { ...t, ai_paused_until: data.until } : t)));
  };

  const handleResumeAi = async (threadId) => {
    const threadIdStr = String(threadId);
    await crmApi.resumeThreadAi(threadIdStr);
    setThreads((prev) => prev.map((t) => (String(t.id) === threadIdStr ? { ...t, ai_paused_until: null } : t)));
  };

  const handleResyncThread = async (threadId) => {
    if (!threadId) return;
    const threadIdStr = String(threadId);
    try {
      const { ok, data } = await crmApi.resyncThread(threadIdStr);
      if (ok && data?.success) {
        setThreads((prev) => prev.map((t) => (String(t.id) === threadIdStr ? { ...t, history_completed: 0 } : t)));
        requestThreadMessageSync(threadIdStr, 'older', -500);
      }
    } catch (e) {
      console.error('Lỗi khi đồng bộ lại hội thoại:', e);
    }
  };

  const handleSetReminder = async (threadId, dueAt, note) => {
    const data = await crmApi.setReminder(threadId, dueAt, note);
    await loadThreads();
    return data;
  };
  const handleCompleteReminder = async (threadId) => { await crmApi.completeReminder(threadId); await loadThreads(); };
  const handleCancelReminder = async (threadId) => { await crmApi.cancelReminder(threadId); await loadThreads(); };
  const handleArchiveThread = async (threadId, restore = false) => { await crmApi.archiveThread(threadId, restore); await loadThreads(); };

  const handleSaveContact = async (updatedContact) => {
    const contactThreadId = String(updatedContact.thread_id);
    const responsePayload = await crmApi.updateContact(contactThreadId, updatedContact);
    const persistedContact = { ...updatedContact, ...(responsePayload.contact || {}) };

    contactRequestVersionRef.current.set(
      contactThreadId,
      (contactRequestVersionRef.current.get(contactThreadId) || 0) + 1
    );
    setContacts((prev) => ({ ...prev, [contactThreadId]: persistedContact }));
    setThreads((prev) => prev.map((thread) => (String(thread.id) === contactThreadId
      ? {
          ...thread,
          nickname: persistedContact.nickname || null,
          ...(persistedContact.tags !== undefined ? { tags: persistedContact.tags } : {}),
          ...(persistedContact.email !== undefined ? { email: persistedContact.email } : {}),
          ...(persistedContact.phone !== undefined ? { phone: persistedContact.phone } : {}),
        }
      : thread)));
    const verifiedName = getVerifiedContactName(persistedContact);
    if (verifiedName) {
      setThreads((prev) => prev.map((thread) => (
        String(thread.id) === contactThreadId && isPlaceholderContactName(thread.contact_name || thread.name)
          ? { ...thread, contact_name: verifiedName }
          : thread
      )));
    }
    if ('status_id' in persistedContact) {
      const matchedStatus = leadStatuses.find((s) => s.id === persistedContact.status_id) || null;
      setThreads((prev) => prev.map((t) => (String(t.id) === contactThreadId
        ? { ...t, status_id: persistedContact.status_id ?? null, status_name: matchedStatus?.name ?? null, status_color: matchedStatus?.color ?? null }
        : t)));
    }
  };

  const handleExportLeads = async (format = 'excel') => {
    await crmApi.exportLeads(format);
  };

  const startCampaignSelection = useCallback(() => {
    setActiveModal(null);
    setCampaignSelectionMode(true);
  }, []);

  const cancelCampaignSelection = useCallback(() => {
    setCampaignSelectionMode(false);
    setSelectedCampaignThreadIds([]);
  }, []);

  const toggleCampaignThread = useCallback((threadId) => {
    setSelectedCampaignThreadIds((current) => (
      current.some((item) => String(item) === String(threadId))
        ? current.filter((item) => String(item) !== String(threadId))
        : [...current, threadId]
    ));
  }, []);

  const openCampaign = (campaignId) => {
    setActiveCampaignId(campaignId);
    setActiveModal('campaignDetail');
  };

  const handleCampaignCreated = (campaign) => {
    cancelCampaignSelection();
    openCampaign(campaign.id);
  };

  const handleOpenModal = (modalName) => {
    setActiveModal(modalName);
  };

  const handleLogout = async () => {
    try { await crmApi.logout(); }
    catch (error) { window.alert(error.message); return; }
    setSessionUser(null);
    setLicenseStatus(null);
    setThreads([]);
    setAccounts([]);
    setWaitingCount(0);
    setActiveThreadId(null);
  };

  const handleSelectThread = useCallback((threadId) => {
    const clickedThread = threads.find((thread) => String(thread.id) === String(threadId));
    const tidStr = String(clickedThread?.id || threadId || '');
    if (tidStr) {
      if (typeof window !== 'undefined') {
        if (!window.__CRM_RECENT_READ_THREADS__) window.__CRM_RECENT_READ_THREADS__ = new Map();
        window.__CRM_RECENT_READ_THREADS__.set(tidStr, Date.now());
      }
      setThreads((prev) => sortThreadsByActivity(prev.map((t) => (String(t.id) === tidStr
        ? { ...t, last_read_ts: Math.max(Number(t.last_read_ts) || 0, Date.now()), is_unread: 0, unread_manual: -1, unread_count: 0 }
        : t))));
      fetch('/api/threads/' + encodeURIComponent(tidStr) + '/unread', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unread: 0 })
      }).catch(() => {});
    }
    if (clickedThread) {
      requestThreadNavigation(clickedThread);
    }
  }, [threads, requestThreadNavigation]);

  const handleStartCall = useCallback((callType = 'audio') => {
    if (!activeThreadId || !selectedThread) return;
    if (!socket || !isConnected) {
      alert('Chưa kết nối đến Server WebSocket!');
      return;
    }
    socket.emit('TRIGGER_CALL', {
      thread_id: selectedThread.id,
      account_id: selectedThread.account_id,
      call_type: callType,
      call_request_id: globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`
    });
  }, [activeThreadId, selectedThread, socket, isConnected]);

  const handleDateRangeChange = useCallback((range) => {
    setDateRange({ from: range?.from || '', to: range?.to || '' });
    setDateFilterIds(null);
  }, []);

  const handleBulkHistorySync = useCallback(() => {
    if (!socket || !isConnected || bulkHistoryProgress?.status === 'running') return;
    const personalThreads = threads.filter((thread) => thread.source_type !== 'page_messenger');
    const jobId = globalThis.crypto?.randomUUID?.() || `bulk_${Date.now()}`;
    setBulkHistoryProgress({ job_id: jobId, status: 'running', total: personalThreads.length, completed: 0, failed: 0 });
    socket.emit('REQUEST_BULK_HISTORY_SYNC', {
      job_id: jobId,
      threads: personalThreads.map((thread) => ({
        thread_id: String(thread.id),
        thread_url: thread.thread_url || null,
        contact_name: thread.contact_name || thread.name || null
      }))
    });
  }, [socket, isConnected, threads, bulkHistoryProgress?.status]);

  return {
    handleStageAttachment,
    handleDiscardAttachment,
    handleSendMessage,
    handleRetryMessage,
    handleAssignStaff,
    handleCompleteThread,
    handlePauseAi,
    handleResumeAi,
    handleResyncThread,
    handleSetReminder,
    handleCompleteReminder,
    handleCancelReminder,
    handleArchiveThread,
    handleSaveContact,
    handleExportLeads,
    startCampaignSelection,
    cancelCampaignSelection,
    toggleCampaignThread,
    openCampaign,
    handleCampaignCreated,
    handleOpenModal,
    handleLogout,
    handleSelectThread,
    handleStartCall,
    handleDateRangeChange,
    handleBulkHistorySync,
  };
}
