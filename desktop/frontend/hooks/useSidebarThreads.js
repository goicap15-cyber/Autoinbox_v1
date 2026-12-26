import { useState, useEffect, useCallback, useRef } from 'react';
import {
  sortThreadsByActivity,
  isPlaceholderContactName,
  getVerifiedContactName,
  messageSnapshotSignature,
  preserveOrderAnchors,
} from '../models/index.js';
import { crmApi } from '../services/crmApi.service.js';
import { useReminderBellController, useIncomingCallController } from '../controllers/index.js';
import {
  mergeMessagesWithoutReordering,
  mergeSnapshotSelfHealing,
  reconcileOutgoingTextEchoes,
} from '../utils/messageStateHelpers.js';

function isSameThreadRow(a, b) {
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.thread_key === b.thread_key &&
    a.last_msg_ts === b.last_msg_ts &&
    a.last_activity === b.last_activity &&
    a.last_message === b.last_message &&
    a.is_unread === b.is_unread &&
    a.unread_manual === b.unread_manual &&
    a.unread_count === b.unread_count &&
    a.pinned === b.pinned &&
    a.pinned_at === b.pinned_at &&
    a.status === b.status &&
    a.status_id === b.status_id &&
    a.status_name === b.status_name &&
    a.status_color === b.status_color &&
    a.phone === b.phone &&
    a.phone_msg_ts === b.phone_msg_ts &&
    a.contact_name === b.contact_name &&
    a.nickname === b.nickname &&
    a.avatar_url === b.avatar_url &&
    a.reminder_due_at === b.reminder_due_at &&
    a.reminder_status === b.reminder_status &&
    a.archived_at === b.archived_at &&
    a.inbox_folder === b.inbox_folder &&
    a.tags === b.tags
  );
}

const WAITING_REQUEST_REFRESH_MS = 15000;

export function useSidebarThreads({
  sessionUser,
  sessionUserIdRef,
  licenseStatus,
  socket,
  isConnected,
  isMobile,
  threads,
  setThreads,
  threadsRef,
  accounts,
  setAccounts,
  accountsRef,
  setInboxSources,
  setLeadStatuses,
  activeThreadId,
  setActiveThreadId,
  activeThreadIdRef,
  activeTab,
  setActiveTab,
  activeTabRef,
  threadListRequestVersionRef,
  setWaitingCount,
  setMessages,
  setContacts,
  contactRequestVersionRef,
  setHasCheckpoint,
  setRichCapabilities,
  setHistorySyncingThreadId,
  historySyncTimeoutRef,
  sidebarSyncUntil,
  setSidebarSyncUntil,
  sidebarSyncClock,
  setSidebarSyncClock,
}) {
  const loadInboxSources = useCallback(async () => {
    try {
      const res = await fetch('/api/inbox-sources');
      if (!res.ok) return;
      const data = await res.json();
      const safe = Array.isArray(data) ? data : [];
      setInboxSources(safe);
      try { localStorage.setItem('crm_cached_sources_v1', JSON.stringify(safe)); } catch (_) {}
    } catch (e) {
      console.warn('Failed to load inbox sources:', e);
    }
  }, []);

  const loadLeadStatuses = useCallback(async () => {
    try {
      const res = await fetch('/api/lead-statuses');
      const data = await res.json();
      setLeadStatuses(Array.isArray(data) ? data : []);
    } catch (e) {
      console.warn('Failed to load lead statuses:', e);
      setLeadStatuses([]);
    }
  }, []);

  const handleCreateLeadStatus = useCallback(async (name, color) => {
    try {
      const created = await crmApi.createLeadStatus(name, color);
      if (created?.id != null) {
        setLeadStatuses((prev) => (prev.some((s) => s.id === created.id) ? prev : [...prev, created]));
      }
      return created;
    } catch (e) {
      console.warn('Failed to create lead status:', e);
      return null;
    }
  }, []);

  const handleDeleteLeadStatus = useCallback(async (id) => {
    try {
      await crmApi.deleteLeadStatus(id);
      setLeadStatuses((prev) => prev.filter((s) => s.id !== id));
      setThreads((prev) => prev.map((t) => (t.status_id === id ? { ...t, status_id: null, status_name: null, status_color: null } : t)));
      setContacts((prev) => {
        const next = { ...prev };
        Object.keys(next).forEach((tid) => {
          if (next[tid]?.status_id === id) next[tid] = { ...next[tid], status_id: null };
        });
        return next;
      });
      return true;
    } catch (e) {
      console.warn('Failed to delete lead status:', e);
      return false;
    }
  }, []);

  const loadAccounts = useCallback(async () => {
    try {
      const accountList = await crmApi.fetchAccounts();
      const safeList = Array.isArray(accountList) ? accountList : [];
      setAccounts(safeList);
      accountsRef.current = safeList;
      setHasCheckpoint(safeList.some((a) => a.status === 'CHECKPOINT' || a.cookie_status === 'DIE'));
      try { localStorage.setItem('crm_cached_accounts_v1', JSON.stringify(safeList)); } catch (_) {}
    } catch (e) {
      console.warn('Failed to load accounts:', e);
    }
  }, []);

  const loadThreads = useCallback(async () => {
    if (!sessionUser) return;
    const requestedUserId = sessionUser.id;
    const requestedTab = activeTab;
    const requestVersion = ++threadListRequestVersionRef.current;
    try {
      const res = await fetch(`/api/threads?tab=${requestedTab}`);
      const data = await res.json();
      if (sessionUserIdRef.current !== requestedUserId
        || activeTabRef.current !== requestedTab
        || threadListRequestVersionRef.current !== requestVersion) return;
      const rawThreadList = Array.isArray(data) ? data : [];
      const threadList = rawThreadList.filter((t) => {
        const isReq = !(t?.source_type === 'page_messenger' || String(t?.source_id || '').startsWith('src_page_'))
          && ['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(String(t?.inbox_folder || 'INBOX'));
        return requestedTab === 'WAITING' ? isReq : !isReq;
      });
      setThreads((prev) => {
        const prevMap = new Map();
        for (const item of prev) {
          prevMap.set(String(item.thread_key || item.id), item);
          prevMap.set(`id:${String(item.id)}`, item);
        }
        let anyChanged = prev.length !== threadList.length;
        const normalized = threadList.map((t) => {
          const tidStr = String(t.id);
          const recentReadAt = (typeof window !== 'undefined' && window.__CRM_RECENT_READ_THREADS__)
            ? (window.__CRM_RECENT_READ_THREADS__.get(tidStr) || 0)
            : 0;
          const forceRead = tidStr === String(activeThreadIdRef.current || '')
            || (recentReadAt > 0 && Number(t.last_read_ts || 0) < recentReadAt && Number(t.last_msg_ts || 0) <= recentReadAt && (Date.now() - recentReadAt) < 60000);
          const withKey = {
            ...t,
            ...(forceRead ? { is_unread: 0, unread_manual: -1, unread_count: 0 } : {}),
            thread_key: t.thread_key || (t.account_id ? `${t.account_id}:${t.id}` : String(t.id)),
          };
          const existing = prevMap.get(String(withKey.thread_key))
            || (!withKey.account_id ? prevMap.get(`id:${String(withKey.id)}`) : null);
          if (existing && isSameThreadRow(existing, withKey)) {
            return existing;
          }
          anyChanged = true;
          return withKey;
        });
        const sorted = sortThreadsByActivity(normalized);
        if (requestedTab === 'ALL') {
          try {
            localStorage.setItem('crm_cached_threads_v1', JSON.stringify(sorted.slice(0, 45)));
          } catch (_) {}
        }
        if (!anyChanged && sorted.length === prev.length && sorted.every((item, idx) => item === prev[idx])) {
          return prev;
        }
        return sorted;
      });
    } catch {
      // Giữ nguyên danh sách hiện tại trên máy yếu nếu 1 nhịp fetch bị nghẽn/timeout thay vì xóa trắng màn hình.
    }
  }, [activeTab, sessionUser]);

  const loadWaitingCount = useCallback(async () => {
    if (!sessionUser) return;
    const requestedUserId = sessionUser.id;
    try {
      const response = await fetch('/api/threads/waiting-count');
      const data = await response.json();
      if (sessionUserIdRef.current !== requestedUserId) return;
      setWaitingCount(Math.max(0, Number(data?.count) || 0));
    } catch {
      if (sessionUserIdRef.current === requestedUserId) setWaitingCount(0);
    }
  }, [sessionUser]);

  const loadThreadsRef = useRef(loadThreads);
  useEffect(() => { loadThreadsRef.current = loadThreads; }, [loadThreads]);

  const { reminderBellMuted, handleToggleReminderBell } = useReminderBellController(threads);
  const handleAnswerIncomingCall = useIncomingCallController(socket);

  const threadListRefreshTimerRef = useRef(null);
  const refreshThreadListThrottled = useCallback(() => {
    if (threadListRefreshTimerRef.current) return;
    threadListRefreshTimerRef.current = setTimeout(() => {
      threadListRefreshTimerRef.current = null;
      loadThreadsRef.current();
    }, 2500);
  }, []);

  const handleToggleThreadPinned = useCallback(async (thread, nextPinned) => {
    const threadId = String(thread?.id || '');
    if (!threadId) return;
    setThreads((prev) => sortThreadsByActivity(prev.map((t) => (String(t.id) === threadId
      ? { ...t, pinned: nextPinned ? 1 : 0, pinned_at: nextPinned ? new Date().toISOString() : null }
      : t))));
    try {
      await crmApi.setThreadPinned(threadId, nextPinned);
    } catch (_) {
      loadThreadsRef.current();
    }
  }, []);

  const handleToggleThreadUnread = useCallback(async (thread, nextUnread) => {
    const threadId = String(thread?.id || '');
    if (!threadId) return;
    setThreads((prev) => sortThreadsByActivity(prev.map((t) => (String(t.id) === threadId
      ? { ...t, is_unread: nextUnread ? 1 : 0, unread_manual: nextUnread ? 1 : -1 }
      : t))));
    try {
      await crmApi.setThreadUnread(threadId, nextUnread);
    } catch (_) {
      loadThreadsRef.current();
    }
  }, []);
  useEffect(() => {
    if (sessionUser && licenseStatus?.isLicensed) {
      loadThreads(); loadWaitingCount(); loadAccounts(); loadInboxSources(); loadLeadStatuses();
    }
  }, [sessionUser, licenseStatus?.isLicensed, loadThreads, loadWaitingCount, loadAccounts, loadInboxSources, loadLeadStatuses]);

  useEffect(() => {
    if (!isMobile && !activeThreadId && threads.length > 0) {
      const firstMatching = threads.find((t) => {
        const isReq = !(t?.source_type === 'page_messenger' || String(t?.source_id || '').startsWith('src_page_'))
          && ['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(String(t?.inbox_folder || 'INBOX'));
        return activeTab === 'WAITING' ? isReq : !isReq;
      });
      if (firstMatching) setActiveThreadId(firstMatching.id);
    }
  }, [isMobile, activeThreadId, activeTab, threads]);
  useEffect(() => { threadsRef.current = threads; }, [threads]);
  useEffect(() => { activeThreadIdRef.current = activeThreadId; }, [activeThreadId]);
  useEffect(() => { activeTabRef.current = activeTab; }, [activeTab]);

  const sidebarSyncActive = isConnected && sidebarSyncUntil > sidebarSyncClock;
  const sidebarSyncSecondsRemaining = sidebarSyncActive
    ? Math.max(1, Math.ceil((sidebarSyncUntil - sidebarSyncClock) / 1000))
    : 0;

  useEffect(() => {
    if (!sidebarSyncUntil) return undefined;
    const updateClock = () => {
      const now = Date.now();
      setSidebarSyncClock(now);
      if (now >= sidebarSyncUntil) setSidebarSyncUntil(0);
    };
    updateClock();
    const timer = setInterval(updateClock, 1000);
    return () => clearInterval(timer);
  }, [sidebarSyncUntil]);

  const [facebookSyncInfo, setFacebookSyncInfo] = useState(null);
  const fbSyncClearTimerRef = useRef(null);

  useEffect(() => {
    if (!socket) return undefined;
    const handleSyncWindowState = ({ enabled, expires_at } = {}) => {
      const nextUntil = enabled ? Number(expires_at || 0) : 0;
      setSidebarSyncUntil(nextUntil > Date.now() ? nextUntil : 0);
      setSidebarSyncClock(Date.now());
      if (!enabled) {
        setFacebookSyncInfo(null);
      }
    };
    const handleFacebookSyncStatus = ({ account_id, status, count } = {}) => {
      if (fbSyncClearTimerRef.current) {
        clearTimeout(fbSyncClearTimerRef.current);
        fbSyncClearTimerRef.current = null;
      }
      if (status === 'running') {
        setFacebookSyncInfo((prev) => ({
          account_id,
          status: 'running',
          count: Math.max(Number(count || 0), Number(prev?.count || 0)),
        }));
      } else if (status === 'completed' || status === 'paused') {
        setFacebookSyncInfo((prev) => ({
          account_id,
          status,
          count: Math.max(Number(count || 0), Number(prev?.count || 0)),
        }));
        fbSyncClearTimerRef.current = setTimeout(() => {
          setFacebookSyncInfo(null);
          fbSyncClearTimerRef.current = null;
        }, 8000);
      } else if (status === 'cancelled') {
        setFacebookSyncInfo(null);
      }
    };
    socket.on('SIDEBAR_SYNC_WINDOW_STATE', handleSyncWindowState);
    socket.on('FACEBOOK_SYNC_STATUS', handleFacebookSyncStatus);
    return () => {
      socket.off('SIDEBAR_SYNC_WINDOW_STATE', handleSyncWindowState);
      socket.off('FACEBOOK_SYNC_STATUS', handleFacebookSyncStatus);
      if (fbSyncClearTimerRef.current) clearTimeout(fbSyncClearTimerRef.current);
    };
  }, [socket]);

  const handleToggleSidebarSync = useCallback(() => {
    if (!socket || !isConnected) return;
    const enable = !sidebarSyncActive;
    socket.emit('SET_SIDEBAR_SYNC_WINDOW', {
      enabled: enable,
      duration_ms: 1800000,
      account_ids: accountsRef.current.map((account) => account.id).filter(Boolean)
    });
    // Optimistic feedback keeps the button responsive while the server starts
    // or closes the two background Messenger surfaces.
    const now = Date.now();
    setSidebarSyncClock(now);
    setSidebarSyncUntil(enable ? now + 120000 : 0);
  }, [socket, isConnected, sidebarSyncActive]);

  const handleContinueFacebookSync = useCallback(() => {
    if (!socket || !isConnected) return;
    const accountIds = accountsRef.current.map((account) => account.id).filter(Boolean);
    socket.emit('CONTINUE_FACEBOOK_SYNC', { account_ids: accountIds });
    const now = Date.now();
    setSidebarSyncClock(now);
    setSidebarSyncUntil(now + 120000);
  }, [socket, isConnected]);

  const handleCancelFacebookSync = useCallback(() => {
    if (!socket || !isConnected) return;
    const accountIds = accountsRef.current.map((account) => account.id).filter(Boolean);
    socket.emit('CANCEL_FACEBOOK_SYNC', { account_ids: accountIds });
    setSidebarSyncClock(Date.now());
    setSidebarSyncUntil(0);
  }, [socket, isConnected]);

  const requestThreadNavigation = useCallback((thread) => {
    if (!thread) return;
    setActiveThreadId(thread.id);
  }, []);

  const handleConversationTabChange = useCallback((nextTab) => {
    const normalizedTab = nextTab === 'WAITING' ? 'WAITING' : 'ALL';
    if (activeTabRef.current === normalizedTab) return;
    // Clear the previous tab's selected chat in the same render as the list
    // switch. Keeping that stale row while async WAITING data arrived made
    // the old chat alternate between mounted/unmounted on realtime updates.
    activeTabRef.current = normalizedTab;
    threadListRequestVersionRef.current += 1;
    setActiveThreadId(null);
    setThreads([]);
    setActiveTab(normalizedTab);
    if (normalizedTab === 'WAITING' && sidebarSyncActive && socket && isConnected) {
      for (const account of accountsRef.current) {
        if (!account?.id) continue;
        socket.emit('REQUEST_SYNC_MESSAGE_REQUESTS', { account_id: account.id });
      }
    }
  }, [socket, isConnected, sidebarSyncActive]);

  // Message Requests live on a separate Facebook surface. Keep asking for
  // that dedicated scan while WAITING is visible, including after a socket
  // reconnect or when accounts finish loading after the user opened the tab.
  useEffect(() => {
    if (activeTab !== 'WAITING' || !sidebarSyncActive || !socket || !isConnected) return undefined;
    const requestWaitingThreads = () => {
      for (const account of accountsRef.current) {
        if (!account?.id) continue;
        socket.emit('REQUEST_SYNC_MESSAGE_REQUESTS', { account_id: account.id });
      }
    };
    requestWaitingThreads();
    const refreshTimer = setInterval(requestWaitingThreads, WAITING_REQUEST_REFRESH_MS);
    return () => clearInterval(refreshTimer);
  }, [activeTab, sidebarSyncActive, socket, isConnected, accounts]);

  const requestThreadMessageSync = useCallback((threadId, direction = 'initial', scrollDelta = 0) => {
    if (!socket || !isConnected || !threadId) return;
    const targetThread = threadsRef.current.find((t) => String(t.id) === String(threadId));
    const isPageInitialOpen = targetThread?.source_type === 'page_messenger' && direction === 'initial';
    if (!isPageInitialOpen) {
      setHistorySyncingThreadId(String(threadId));
      if (historySyncTimeoutRef.current) clearTimeout(historySyncTimeoutRef.current);
      historySyncTimeoutRef.current = setTimeout(() => {
        setHistorySyncingThreadId((current) => String(current || '') === String(threadId) ? null : current);
        historySyncTimeoutRef.current = null;
      }, 15000);
    } else {
      setHistorySyncingThreadId((current) => String(current || '') === String(threadId) ? null : current);
    }
    socket.emit('REQUEST_SYNC_THREAD_MESSAGES', {
      thread_id: String(threadId),
      direction,
      scroll_delta: ['viewport', 'older'].includes(direction) ? Number(scrollDelta) || 0 : 0
    });
  }, [socket, isConnected]);

  useEffect(() => {
    if (!activeThreadId) return;
    const threadIdStr = String(activeThreadId);
    fetch(`/api/threads/${threadIdStr}/messages`)
      .then(r => r.json())
      .then(data => {
        if (Array.isArray(data)) {
          setMessages(prev => ({ ...prev, [threadIdStr]: reconcileOutgoingTextEchoes(mergeMessagesWithoutReordering(prev[threadIdStr] || [], preserveOrderAnchors(data, prev[threadIdStr] || []))) }));
        }
      })
      .catch(() => {});

  }, [activeThreadId]);

  // Socket events are the fast path; REST remains a low-frequency recovery
  // path for history writes that finish after the last socket burst. Avoid
  // rebuilding App state when the persisted snapshot has not changed.
  useEffect(() => {
    if (!activeThreadId) return undefined;
    const threadIdStr = String(activeThreadId);
    let stopped = false;
    let requestPending = false;
    const controller = new AbortController();
    const reconcileFromDatabase = () => {
      if (stopped || requestPending) return;
      const curThread = threadsRef.current.find((t) => String(t.id) === threadIdStr);
      if (isConnected && (curThread?.source_type === 'page_messenger' || String(curThread?.source_id || '').startsWith('src_page_'))) {
        return;
      }
      requestPending = true;
      fetch(`/api/threads/${encodeURIComponent(threadIdStr)}/messages`, { signal: controller.signal })
        .then((response) => response.json())
        .then((data) => {
          if (stopped || !Array.isArray(data)) return;
          setMessages((previous) => {
            const existing = previous[threadIdStr] || [];
            const merged = reconcileOutgoingTextEchoes(mergeSnapshotSelfHealing(existing, preserveOrderAnchors(data, existing)));
            if (messageSnapshotSignature(existing) === messageSnapshotSignature(merged)) return previous;
            return { ...previous, [threadIdStr]: merged };
          });
        })
        .catch(() => {})
        .finally(() => { requestPending = false; });
    };
    const timer = setInterval(reconcileFromDatabase, 12000);
    return () => { stopped = true; clearInterval(timer); controller.abort(); };
  }, [activeThreadId, isConnected]);

  useEffect(() => {
    if (!activeThreadId || !isConnected) return;
    requestThreadMessageSync(activeThreadId, 'initial');
  }, [activeThreadId, isConnected, requestThreadMessageSync]);

  useEffect(() => {
    if (!activeThreadId) return;
    const threadIdStr = String(activeThreadId);
    const requestVersion = (contactRequestVersionRef.current.get(threadIdStr) || 0) + 1;
    contactRequestVersionRef.current.set(threadIdStr, requestVersion);
    fetch(`/api/contacts/${encodeURIComponent(threadIdStr)}`)
      .then(async (r) => (r.ok ? r.json().catch(() => null) : null))
      .then(data => {
        if (!data || contactRequestVersionRef.current.get(threadIdStr) !== requestVersion) return;
        setContacts(prev => ({ ...prev, [threadIdStr]: { thread_id: threadIdStr, ...data } }));
        // The thread list can arrive before the contact/avatar lookup. Promote
        // the durable contact avatar into the active thread as soon as it is
        // available so ChatHeader/MessageBubble do not fall back to a letter.
        if (data?.avatar_url) {
          setThreads(prev => prev.map((thread) => (
            String(thread.id) === threadIdStr
              ? { ...thread, avatar_url: data.avatar_url }
              : thread
          )));
        }
        const verifiedName = getVerifiedContactName(data);
        if (verifiedName) {
          setThreads(prev => prev.map((thread) => {
            if (String(thread.id) !== threadIdStr) return thread;
            const currentName = thread.contact_name || thread.name;
            return isPlaceholderContactName(currentName)
              ? { ...thread, contact_name: verifiedName }
              : thread;
          }));
        }
      })
      .catch(() => {});
  }, [activeThreadId]);

  const connectedAccountsKey = accounts
    .map((a) => `${a.id}:${a.is_extension_connected ? 1 : 0}:${a.status || ''}`)
    .join('|');
  const prevCapabilitiesThreadRef = useRef(null);

  const [capRefreshTick, setCapRefreshTick] = useState(0);

  useEffect(() => {
    const onRefreshCapabilities = () => {
      setCapRefreshTick((n) => n + 1);
      loadInboxSources().catch(() => {});
    };
    window.addEventListener('crm:refresh-capabilities', onRefreshCapabilities);
    return () => window.removeEventListener('crm:refresh-capabilities', onRefreshCapabilities);
  }, [loadInboxSources]);

  useEffect(() => {
    if (!activeThreadId) {
      prevCapabilitiesThreadRef.current = null;
      setRichCapabilities(null);
      return;
    }
    const threadId = String(activeThreadId);
    const controller = new AbortController();
    if (prevCapabilitiesThreadRef.current !== threadId) {
      prevCapabilitiesThreadRef.current = threadId;
      setRichCapabilities(null);
    }
    fetch('/api/threads/' + encodeURIComponent(threadId) + '/rich-message-capabilities', {
      signal: controller.signal
    })
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Không tải được khả năng gửi.');
        return data;
      })
      .then(setRichCapabilities)
      .catch((error) => {
        if (error.name !== 'AbortError') {
          setRichCapabilities({
            text: { enabled: false },
            image: { enabled: false, mime_types: [] },
            file: { enabled: false, mime_types: [] },
            disabled_reason: error.message
          });
        }
      });
    return () => controller.abort();
  }, [activeThreadId, isConnected, connectedAccountsKey, capRefreshTick]);

  return {
    loadInboxSources,
    loadLeadStatuses,
    handleCreateLeadStatus,
    handleDeleteLeadStatus,
    loadAccounts,
    loadThreads,
    loadThreadsRef,
    loadWaitingCount,
    reminderBellMuted,
    handleToggleReminderBell,
    handleAnswerIncomingCall,
    refreshThreadListThrottled,
    handleToggleThreadPinned,
    handleToggleThreadUnread,
    sidebarSyncActive,
    sidebarSyncSecondsRemaining,
    facebookSyncInfo,
    handleToggleSidebarSync,
    handleContinueFacebookSync,
    handleCancelFacebookSync,
    requestThreadNavigation,
    handleConversationTabChange,
    requestThreadMessageSync,
  };
}
