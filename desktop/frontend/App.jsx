import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import AppSidebar from './components/AppSidebar.jsx';
import ConversationSidebar from './components/ConversationSidebar.jsx';
import ChatHeader from './components/ChatHeader.jsx';
import MessageList from './components/MessageList.jsx';
import MessageComposer from './components/MessageComposer.jsx';
import MessageRequestActions from './components/MessageRequestActions.jsx';
import EmptyState from './components/EmptyState.jsx';
import CommentLeadsView from './components/CommentLeadsView.jsx';
import LicenseLockScreen from './components/LicenseLockScreen.jsx';
import LicenseExpiryBanner, { computeLicenseDaysLeft, formatLicenseExpiryDate } from './components/LicenseExpiryBanner.jsx';
import SupportTelegramButton from './components/SupportTelegramButton.jsx';
import AuthScreen from './components/AuthScreen.jsx';
import EmployeeManagementModal from './components/EmployeeManagementModal.jsx';
import { MessageSquare, AlertTriangle, ExternalLink, X } from 'lucide-react';
import {
  PERMISSIONS,
  hasPermission,
  isCompanyAdmin as checkCompanyAdmin,
} from './models/index.js';
import {
  LeadPanelWorkspaceView,
  AppModalsView,
} from './views/index.js';
import { useAuthAndLicense } from './hooks/useAuthAndLicense.js';
import { useSidebarThreads } from './hooks/useSidebarThreads.js';
import { useCrmSocketEvents } from './hooks/useCrmSocketEvents.js';
import { useThreadActions } from './hooks/useThreadActions.js';
import { isThreadActiveToday } from './utils/threadActivity.js';

const THEME_VERSION = 'chat-redesign-v1';

export default function App() {
  const [theme, setTheme] = useState(() => {
    if (localStorage.getItem('app_theme_version') !== THEME_VERSION) return 'light';
    return localStorage.getItem('app_theme') || 'light';
  });
  const [leadPanelCollapsed, setLeadPanelCollapsed] = useState(false);
  const [showLeadDrawer, setShowLeadDrawer] = useState(false);
  // Mention nhóm: TOÀN BỘ thành viên quét từ panel "Thành viên trong đoạn chat".
  const [threadMembers, setThreadMembers] = useState({ threadId: null, list: [] });
  const [leadTags, setLeadTags] = useState([]);

  // Responsive detection
  const [isNarrow, setIsNarrow] = useState(typeof window !== 'undefined' && window.innerWidth < 1200);
  const [isMobile, setIsMobile] = useState(typeof window !== 'undefined' && window.innerWidth < 900);

  useEffect(() => {
    const handleResize = () => {
      setIsNarrow(window.innerWidth < 1200);
      setIsMobile(window.innerWidth < 900);
      if (window.innerWidth >= 1200) setShowLeadDrawer(false);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Keyboard handler for Escape key on drawer
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && showLeadDrawer) {
        setShowLeadDrawer(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showLeadDrawer]);

  useEffect(() => {
    localStorage.setItem('app_theme_version', THEME_VERSION);
    localStorage.setItem('app_theme', theme);
    document.documentElement.classList.toggle('light-theme', theme === 'light');
  }, [theme]);

  const toggleTheme = () => setTheme(prev => (prev === 'dark' ? 'light' : 'dark'));

  const readLocalJsonArray = (storageKey) => {
    try {
      const raw = localStorage.getItem(storageKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  };

  const [activeView, setActiveView] = useState('chat');
  const [threads, setThreads] = useState(() => readLocalJsonArray('crm_cached_threads_v1'));
  const [accounts, setAccounts] = useState(() => readLocalJsonArray('crm_cached_accounts_v1'));
  const [inboxSources, setInboxSources] = useState(() => readLocalJsonArray('crm_cached_sources_v1'));
  const [leadStatuses, setLeadStatuses] = useState([]);
  const [activeThreadId, setActiveThreadId] = useState(null);
  const activeThreadIdRef = useRef(null);
  const [activeTab, setActiveTab] = useState('ALL');
  const activeTabRef = useRef('ALL');
  const threadListRequestVersionRef = useRef(0);
  const [waitingCount, setWaitingCount] = useState(0);
  const [searchQuery, setSearchQuery] = useState('');
  const [messages, setMessages] = useState({});
  const [contacts, setContacts] = useState({});
  const contactRequestVersionRef = useRef(new Map());
  const [hasCheckpoint, setHasCheckpoint] = useState(false);
  const [loggedOutAlerts, setLoggedOutAlerts] = useState([]);
  const [reopeningLoggedOutId, setReopeningLoggedOutId] = useState(null);
  const [activeModal, setActiveModal] = useState(null);
  const [richCapabilities, setRichCapabilities] = useState(null);
  const [bulkHistoryProgress, setBulkHistoryProgress] = useState(null);
  // Bộ lọc khoảng ngày: dateRange = {from, to} 'YYYY-MM-DD' (một trong hai
  // có thể trống), dateFilterIds = tập thread id có tin nhắn trong khoảng đó
  // (từ /api/threads/active-on - nguồn messages).
  const [dateRange, setDateRange] = useState({ from: '', to: '' });
  const [dateFilterIds, setDateFilterIds] = useState(null);
  const [accountSyncing, setAccountSyncing] = useState(null);
  const [historySyncingThreadId, setHistorySyncingThreadId] = useState(null);
  const historySyncTimeoutRef = useRef(null);
  const requestedFacebookSyncRef = useRef(null);
  const [sidebarSyncUntil, setSidebarSyncUntil] = useState(0);
  const [sidebarSyncClock, setSidebarSyncClock] = useState(() => Date.now());

  const [campaignSelectionMode, setCampaignSelectionMode] = useState(false);
  const [selectedCampaignThreadIds, setSelectedCampaignThreadIds] = useState([]);
  const [activeCampaignId, setActiveCampaignId] = useState(null);
  const [campaignRefreshVersion, setCampaignRefreshVersion] = useState(0);
  const [incomingCallInfo, setIncomingCallInfo] = useState(null);
  const [expiredPagesAlertList, setExpiredPagesAlertList] = useState([]);
  const [showExpiredPagesModal, setShowExpiredPagesModal] = useState(false);
  const [quickPageSelectorAccount, setQuickPageSelectorAccount] = useState(null);
  const dismissedExpiredPageIdsRef = useRef(new Set());
  const accountsRef = useRef([]);
  const threadsRef = useRef(threads);

  const applyExpiredPagesList = useCallback((pages) => {
    const safeList = Array.isArray(pages) ? pages : [];
    setExpiredPagesAlertList(safeList);
    const activeExpiredIds = new Set(safeList.map((p) => String(p.page_id || p.external_id || '')).filter(Boolean));
    for (const oldId of [...dismissedExpiredPageIdsRef.current]) {
      if (!activeExpiredIds.has(oldId)) {
        dismissedExpiredPageIdsRef.current.delete(oldId);
      }
    }
    if (safeList.length === 0) {
      setShowExpiredPagesModal(false);
      return;
    }
    const hasUnseenExpired = safeList.some((p) => {
      const pid = String(p.page_id || p.external_id || '');
      return pid && !dismissedExpiredPageIdsRef.current.has(pid);
    });
    if (hasUnseenExpired) {
      setShowExpiredPagesModal(true);
    }
  }, []);

  const refreshExpiredPagesCheck = useCallback(async () => {
    try {
      const res = await fetch('/api/page-api/expired-pages');
      if (!res.ok) return;
      const data = await res.json().catch(() => null);
      if (data?.success && Array.isArray(data.expired_pages)) {
        applyExpiredPagesList(data.expired_pages);
      }
    } catch (_) {}
  }, [applyExpiredPagesList]);

  const handleDismissExpiredPagesModal = useCallback(() => {
    for (const p of expiredPagesAlertList) {
      const pid = String(p.page_id || p.external_id || '');
      if (pid) dismissedExpiredPageIdsRef.current.add(pid);
    }
    setShowExpiredPagesModal(false);
  }, [expiredPagesAlertList]);

  const resetWorkspaceOnUserChange = useCallback(() => {
    try {
      localStorage.removeItem('crm_cached_threads_v1');
      localStorage.removeItem('crm_cached_accounts_v1');
      localStorage.removeItem('crm_cached_sources_v1');
    } catch (_) {}
    setThreads([]);
    setAccounts([]);
    accountsRef.current = [];
    setInboxSources([]);
    setMessages({});
    setContacts({});
    setActiveThreadId(null);
    setWaitingCount(0);
    setSelectedCampaignThreadIds([]);
    setCampaignSelectionMode(false);
    setActiveCampaignId(null);
    setExpiredPagesAlertList([]);
    setShowExpiredPagesModal(false);
    setQuickPageSelectorAccount(null);
    dismissedExpiredPageIdsRef.current.clear();
  }, []);

  const {
    sessionUser,
    setSessionUser,
    sessionUserIdRef,
    authLoading,
    licenseStatus,
    setLicenseStatus,
    licenseBannerDismissed,
    setLicenseBannerDismissed,
    checkLicenseStatus,
    appUpdateStatus,
    setAppUpdateStatus,
    updateBannerDismissedVersion,
    setUpdateBannerDismissedVersion,
    socket,
    isConnected,
  } = useAuthAndLicense({ onUserChanged: resetWorkspaceOnUserChange });

  useEffect(() => {
    let mounted = true;
    const applyPerf = (profile) => {
      try {
        document.documentElement.classList.toggle('perf-ultra-low', Boolean(profile?.ui?.reduceEffects));
      } catch (_) {}
    };
    if (sessionUser) {
      fetch('/api/settings/performance-mode')
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => { if (mounted && data) applyPerf(data); })
        .catch(() => {});
    }
    const onPerfUpdated = (profile) => applyPerf(profile);
    socket?.on?.('PERFORMANCE_MODE_UPDATED', onPerfUpdated);
    return () => {
      mounted = false;
      socket?.off?.('PERFORMANCE_MODE_UPDATED', onPerfUpdated);
    };
  }, [sessionUser?.id, socket]);

  const {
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
  } = useSidebarThreads({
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
  });

  useCrmSocketEvents({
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
    onExpiredPagesAlert: () => {
      refreshExpiredPagesCheck();
    },
    onAccountLoggedOut: (payload) => {
      if (!payload?.account_id) return;
      const accId = String(payload.account_id);
      setLoggedOutAlerts((prev) => {
        const filtered = prev.filter((item) => String(item.account_id) !== accId);
        return [{ ...payload, account_id: accId }, ...filtered];
      });
    },
    onAccountRestored: (restoredAccountId) => {
      const accId = String(restoredAccountId || '');
      if (!accId) return;
      setLoggedOutAlerts((prev) => prev.filter((item) => String(item.account_id) !== accId));
    },
  });

  useEffect(() => {
    if (!sessionUser || !licenseStatus?.isLicensed) return undefined;
    const timer = setTimeout(() => {
      refreshExpiredPagesCheck();
    }, 2800);
    return () => clearTimeout(timer);
  }, [sessionUser, licenseStatus?.isLicensed, refreshExpiredPagesCheck]);

  useEffect(() => {
    const handler = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'k') { e.preventDefault(); setActiveModal('search'); }
      if (e.key === 'Escape') { setActiveModal(null); }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  const selectedCampaignThreads = useMemo(() => (
    selectedCampaignThreadIds.length === 0
      ? []
      : threads.filter((thread) => (
          selectedCampaignThreadIds.some((threadId) => String(threadId) === String(thread.id))
        ))
  ), [threads, selectedCampaignThreadIds]);

  const selectedThreadFromList = useMemo(() => (
    activeThreadId
      ? (threads.find(t => String(t.id) === String(activeThreadId)) || threads.find(t => t.id === activeThreadId))
      : null
  ), [threads, activeThreadId]);
  const selectedThreadContact = activeThreadId ? contacts[String(activeThreadId)] : null;
  // Contact data is the durable avatar source. A later sidebar/thread refresh
  // must never replace it with an empty value and make the UI fall back to L.
  const selectedThread = useMemo(() => (
    selectedThreadFromList ? {
      ...selectedThreadFromList,
      ...(selectedThreadContact?.avatar_url ? { avatar_url: selectedThreadContact.avatar_url } : {})
    } : null
  ), [selectedThreadFromList, selectedThreadContact?.avatar_url]);
  const activeMessages = activeThreadId ? (messages[String(activeThreadId)] || []) : [];

  const {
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
    handleLogout,
    handleSelectThread,
    handleStartCall,
    handleDateRangeChange,
    handleBulkHistorySync,
  } = useThreadActions({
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
  });

  const openSearchModal = useCallback(() => setActiveModal('search'), []);
  const openCampaignModal = useCallback(() => setActiveModal('campaigns'), []);

  // Sync unread count to Windows taskbar overlay badge & tray tooltip (like Zalo)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.electronAPI?.setUnreadCount !== 'function') return;
    const unreadTotal = (threads || []).reduce((acc, thread) => {
      if (!thread) return acc;
      const isManuallyRead = Number(thread.unread_manual) === -1;
      if (isManuallyRead || !Number(thread.is_unread)) return acc;
      const visible = isThreadActiveToday(thread) || Number(thread.unread_manual) === 1;
      return visible ? acc + 1 : acc;
    }, 0);
    window.electronAPI.setUnreadCount(unreadTotal);
  }, [threads]);

  // Clicking a Zalo-style desktop popup opens that exact conversation
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.electronAPI?.onOpenThread !== 'function') return undefined;
    return window.electronAPI.onOpenThread((threadId) => {
      if (!threadId) return;
      setActiveView('chat');
      handleSelectThread(String(threadId));
    });
  }, [handleSelectThread]);
  const currentAccount = selectedThread ? accounts.find(a => String(a.id) === String(selectedThread.account_id)) : null;
  const currentInboxSource = selectedThread ? inboxSources.find((source) => String(source.id) === String(selectedThread.source_id)) : null;
  const currentSenderIdentity = selectedThread ? {
    name: selectedThread.source_type === 'page_messenger'
      ? (selectedThread.source_name || currentInboxSource?.display_name || selectedThread.source_external_id || 'Facebook Page')
      : (currentAccount?.name || selectedThread.source_name || selectedThread.account_id || 'Tài khoản Facebook'),
    id: selectedThread.source_type === 'page_messenger'
      ? (selectedThread.source_external_id || currentInboxSource?.external_id || selectedThread.source_id)
      : selectedThread.account_id,
    type: selectedThread.source_type || 'personal_messenger',
    avatar_url: selectedThread.source_type === 'page_messenger'
      ? (currentInboxSource?.avatar_url || null)
      : (currentAccount?.avatar_url || currentInboxSource?.avatar_url || null)
  } : null;
  const storedContact = activeThreadId ? (contacts[String(activeThreadId)] || {}) : {};
  const isPlaceholderNameLocal = (val) => {
    const norm = String(val || '').trim().toLocaleLowerCase('vi-VN');
    return !norm || norm === 'khách hàng' || norm.startsWith('khách hàng (') || norm === 'customer' || norm === 'người dùng facebook' || norm === 'facebook user';
  };
  const resolvedActiveContactName = selectedThread ? (
    !isPlaceholderNameLocal(selectedThread.contact_name)
      ? selectedThread.contact_name
      : (!isPlaceholderNameLocal(storedContact.name)
        ? storedContact.name
        : (!isPlaceholderNameLocal(selectedThread.name)
          ? selectedThread.name
          : (selectedThread.contact_name || storedContact.name || selectedThread.name || 'Khách hàng')))
  ) : 'Khách hàng';
  const activeContact = activeThreadId && selectedThread ? {
    thread_id: String(activeThreadId),
    source_type: selectedThread.source_type || 'personal_messenger',
    ...storedContact,
    phone: storedContact.phone || selectedThread.phone || null,
    phone_source: storedContact.phone_source || selectedThread.phone_source || null,
    phone_captured_at: storedContact.phone_captured_at || selectedThread.phone_captured_at || null,
    email: storedContact.email || selectedThread.email || null,
    address: storedContact.address || selectedThread.address || null,
    tags: storedContact.tags !== undefined ? storedContact.tags : selectedThread.tags,
    status_id: storedContact.status_id !== undefined && storedContact.status_id !== null
      ? storedContact.status_id
      : (selectedThread.status_id ?? null),
    lead_captured: storedContact.lead_captured !== undefined ? storedContact.lead_captured : (selectedThread.lead_captured ?? 0),
    profile_url: storedContact.profile_url || selectedThread.profile_url || null,
    name: resolvedActiveContactName,
    contact_name: resolvedActiveContactName,
    nickname: storedContact.nickname || selectedThread.nickname || null,
    avatar_url: selectedThread.avatar_url || storedContact.avatar_url,
    status: selectedThread.status,
    account_id: selectedThread.account_id,
    account_name: currentAccount ? (currentAccount.name || currentAccount.id) : selectedThread.account_id,
    archived_at: selectedThread.archived_at,
    reminder_due_at: selectedThread.reminder_due_at,
    reminder_note: selectedThread.reminder_note,
  } : null;

  useEffect(() => {
    if (!sessionUser) { setLeadTags([]); return; }
    let cancelled = false;
    const loadLeadTags = () => {
      fetch('/api/lead-tags')
        .then((r) => (r.ok ? r.json() : []))
        .then((rows) => {
          if (!cancelled && Array.isArray(rows)) setLeadTags(rows);
        })
        .catch(() => {});
    };
    loadLeadTags();
    window.addEventListener('crm:lead-tags-updated', loadLeadTags);
    return () => {
      cancelled = true;
      window.removeEventListener('crm:lead-tags-updated', loadLeadTags);
    };
  }, [sessionUser]);

  // Vào hội thoại cá nhân/nhóm: tải list thành viên nhóm đã lưu + nhờ extension quét panel
  // (bỏ qua hoàn toàn với hội thoại Fanpage 1-1 để tránh tốn request & đánh thức Chrome thừa).
  useEffect(() => {
    const tid = String(activeThreadId || '');
    if (!tid) { setThreadMembers({ threadId: null, list: [] }); return; }
    const curThread = threadsRef.current.find((t) => String(t.id) === tid);
    if (curThread?.source_type === 'page_messenger' || String(curThread?.source_id || '').startsWith('src_page_')) {
      setThreadMembers({ threadId: tid, list: [] });
      return;
    }
    let cancelled = false;
    setThreadMembers({ threadId: tid, list: [] });
    fetch('/api/threads/' + encodeURIComponent(tid) + '/members')
      .then(async (res) => (res.ok ? res.json().catch(() => null) : null))
      .then((data) => {
        if (!cancelled && data?.success && tid === String(activeThreadIdRef.current || '')) {
          setThreadMembers({ threadId: tid, list: Array.isArray(data.members) ? data.members : [] });
        }
      })
      .catch(() => {});
    fetch('/api/threads/' + encodeURIComponent(tid) + '/sync-members', { method: 'POST' }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeThreadId]);

  const isCurrentExtensionDisconnected = currentAccount ? currentAccount.is_extension_connected === false : false;
  // Thread PAGE gửi qua Graph API (page token) — KHÔNG phụ thuộc extension:
  // lỗi thật (hết token, quá hạn 24h...) sẽ trả về từ Send API và hiện bong
  // bóng lỗi, thay vì khóa ô soạn thảo vô căn cứ.
  const isCurrentSendDisabled = selectedThread?.source_type === 'page_messenger'
    ? false
    : isCurrentExtensionDisconnected;
  // Thread page: ưu tiên lý do THẬT từ server (rich-message-capabilities) —
  // trước đây luôn hiện câu cứng "chưa có Page Access Token" dù lý do thật
  // có thể là nguồn không hoạt động (báo lỗi 2026-10-10).
  const currentSendDisabledReason = selectedThread?.source_type === 'page_messenger'
    ? (richCapabilities?.disabled_reason || 'Page chưa sẵn sàng gửi tin (chưa có Page Access Token). Hãy mở Quản lý → Fanpage → bấm "Lấy token".')
    : 'Tài khoản Facebook chưa được kết nối. Vui lòng vào Quản lý và bấm Kết nối Facebook.';

  const pageViewClass = activeView === 'employees' ? ' employee-view' : activeView === 'commentLeads' ? ' comment-leads-view' : '';
  const gridClass = `${leadPanelCollapsed ? 'app-grid-collapsed' : 'app-grid'}${pageViewClass}`;

  // Lấy danh sách hội thoại có tin nhắn trong khoảng ngày đang lọc
  useEffect(() => {
    const hasRange = Boolean(dateRange.from || dateRange.to);
    if (!hasRange || !socket || !isConnected) { setDateFilterIds(null); return; }
    let cancelled = false;
    const params = new URLSearchParams();
    if (dateRange.from) params.set('from', dateRange.from);
    if (dateRange.to) params.set('to', dateRange.to);
    const load = async () => {
      try {
        const res = await fetch('/api/threads/active-on?' + params.toString());
        const data = await res.json();
        if (!cancelled && data?.success) setDateFilterIds(new Set((data.thread_ids || []).map(String)));
      } catch (_) {}
    };
    load();
    const timer = setInterval(load, 15000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [dateRange, socket, isConnected, accounts]);

  if (authLoading) {
    return <div className="min-h-screen bg-slate-950 text-slate-400 flex items-center justify-center">Đang kiểm tra phiên đăng nhập...</div>;
  }

  // Preview banner hết hạn license (?_licensePreviewDays=3) — chỉ có hiệu lực trên Vite dev
  // server (import.meta.env.DEV); build production không chứa nhánh này.
  const licensePreviewDays = import.meta.env.DEV
    ? Number.parseInt(new URLSearchParams(window.location.search).get('_licensePreviewDays') || '', 10)
    : null;
  if (Number.isFinite(licensePreviewDays)) {
    return (
      <div className="min-h-screen bg-slate-950">
        <LicenseExpiryBanner
          daysLeft={licensePreviewDays}
          expiresAtLabel={formatLicenseExpiryDate(new Date(Date.now() + licensePreviewDays * 86400000).toISOString())}
          onOpenPayment={() => {}}
          onDismiss={() => {}}
        />
      </div>
    );
  }

  if (!sessionUser) {
    return <AuthScreen onAuthenticated={setSessionUser} />;
  }

  if (licenseStatus === null) {
    return <div className="min-h-screen bg-slate-950 text-slate-400 flex items-center justify-center">Đang kiểm tra bản quyền...</div>;
  }

  const licenseDaysLeft = licenseStatus?.isLicensed ? computeLicenseDaysLeft(licenseStatus.expiresAt) : null;
  const licenseExpiryLabel = formatLicenseExpiryDate(licenseStatus?.expiresAt);

  return (
    <div className={gridClass}>
      {!licenseBannerDismissed && licenseDaysLeft !== null && licenseExpiryLabel && (
        <LicenseExpiryBanner
          daysLeft={licenseDaysLeft}
          expiresAtLabel={licenseExpiryLabel}
          onOpenPayment={() => setActiveModal('payment')}
          onDismiss={() => setLicenseBannerDismissed(true)}
        />
      )}
      <SupportTelegramButton />
      {/* Column 1: Sidebar Navigation - 48px */}
      <AppSidebar
        activeView={activeView}
        onSelectView={(viewId) => {
          setActiveModal(null);
          setActiveView(viewId);
        }}
        onOpenModal={setActiveModal}
        theme={theme} onToggleTheme={toggleTheme}
        hasCheckpoint={hasCheckpoint} collapsed={leadPanelCollapsed}
        onToggleCollapse={() => setLeadPanelCollapsed(!leadPanelCollapsed)}
        sessionUser={sessionUser} onLogout={handleLogout}
        updateStatus={appUpdateStatus}
      />

      {activeView === 'employees' && checkCompanyAdmin(sessionUser) && <EmployeeManagementModal />}
      {activeView === 'commentLeads' && hasPermission(sessionUser, PERMISSIONS.COMMENT_LEADS_USE) && (
        <CommentLeadsView
          socket={socket}
          accounts={accounts}
          canExport={hasPermission(sessionUser, PERMISSIONS.EXPORT_EXCEL)}
          onOpenThread={(tid) => { setActiveThreadId(tid); setActiveView('chat'); }}
        />
      )}

      {/* Column 2: Conversation List */}
      <ConversationSidebar
        dateRange={dateRange}
        dateFilterIds={dateFilterIds}
        onDateRangeChange={handleDateRangeChange}
        threads={threads} activeThreadId={activeThreadId}
        reminderBellMuted={reminderBellMuted} onToggleReminderBell={handleToggleReminderBell}
        onCompleteReminder={handleCompleteReminder} onCancelReminder={handleCancelReminder}
        onSelectThread={handleSelectThread}
        activeTab={activeTab} onTabChange={handleConversationTabChange}
        waitingCount={waitingCount}
        searchQuery={searchQuery} onSearchChange={setSearchQuery}
        isConnected={isConnected} onOpenSearch={hasPermission(sessionUser, PERMISSIONS.SEARCH_USE) ? openSearchModal : null}
        sidebarSyncActive={sidebarSyncActive}
        sidebarSyncSecondsRemaining={sidebarSyncSecondsRemaining}
        facebookSyncInfo={facebookSyncInfo}
        onToggleSidebarSync={handleToggleSidebarSync}
        accounts={accounts}
        inboxSources={inboxSources}
        leadStatuses={leadStatuses}
        leadTags={leadTags}
        campaignSelectionMode={campaignSelectionMode}
        selectedCampaignThreadIds={selectedCampaignThreadIds}
        onToggleCampaignThread={toggleCampaignThread}
        onStartCampaignSelection={hasPermission(sessionUser, PERMISSIONS.CAMPAIGNS_MANAGE) ? startCampaignSelection : null}
        onCancelCampaignSelection={cancelCampaignSelection}
        onCreateCampaign={hasPermission(sessionUser, PERMISSIONS.CAMPAIGNS_MANAGE) ? openCampaignModal : null}
        onOpenCommentLeads={hasPermission(sessionUser, PERMISSIONS.COMMENT_LEADS_USE) ? () => { setActiveModal(null); setActiveView('commentLeads'); } : null}
        onBulkHistorySync={handleBulkHistorySync}
        onContinueFacebookSync={handleContinueFacebookSync}
        onCancelFacebookSync={handleCancelFacebookSync}
        onToggleUnread={handleToggleThreadUnread}
        onTogglePin={handleToggleThreadPinned}
        bulkHistoryProgress={bulkHistoryProgress}
      />

      {/* Column 3: Chat Area */}
      <div className="chat-area bg-[var(--color-bg-app)] flex flex-col h-full">
        {activeThreadId && selectedThread ? (
          <div
            className="chat-thread flex flex-col h-full flex-1 min-h-0 relative"
            data-active-thread-id={String(activeThreadId)}
          >
            <ChatHeader
              activeThread={selectedThread}
              accounts={accounts}
              inboxSources={inboxSources}
              onAssignStaff={handleAssignStaff} onCompleteThread={handleCompleteThread}
              onPauseAi={handlePauseAi} onResumeAi={handleResumeAi}
              onOpenSearch={hasPermission(sessionUser, PERMISSIONS.SEARCH_USE) ? () => setActiveModal('search') : null}
              onShowLeadPanel={() => setShowLeadDrawer(true)}
              onStartCall={handleStartCall}
              onResyncThread={handleResyncThread}
              showBackButton={isMobile}
              onGoBack={() => { setActiveThreadId(null); }}
            />
            <MessageList
              // Reset scroll/debounce/in-flight state for every conversation.
              // Without a React key, a prior thread can leave its older-page
              // request locked and the next clicked user cannot mirror scroll.
              key={String(activeThreadId)}
              messages={activeMessages}
              jumpToRange={(dateRange.from || dateRange.to) ? dateRange : null}
              activeThread={selectedThread}
              // Keep automatic first-open sync as the primary path, and expose
              // the existing manual retry control when Facebook confirms an
              // actually empty viewport.
              onSyncThread={() => requestThreadMessageSync(activeThreadId, 'initial')}
              onRetryMessage={handleRetryMessage}
              historySyncing={String(historySyncingThreadId || '') === String(activeThreadId)}
              onViewportScroll={(scrollDelta) => {
                requestThreadMessageSync(
                  activeThreadId,
                  Number(scrollDelta) < 0 ? 'older' : 'viewport',
                  scrollDelta
                );
              }}
            />
            {['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(selectedThread.inbox_folder) ? (
              <MessageRequestActions
                key={String(activeThreadId)}
                thread={selectedThread}
                socket={socket}
                isConnected={isConnected}
              />
            ) : (
              <MessageComposer
                onSendMessage={handleSendMessage}
                onStageAttachment={handleStageAttachment}
                onDiscardAttachment={handleDiscardAttachment}
                activeContact={activeContact}
                onSaveContact={handleSaveContact}
                capabilities={richCapabilities}
                senderIdentity={currentSenderIdentity}
                groupMembers={threadMembers.threadId === String(activeThreadId) ? threadMembers.list : []}
                disabled={!!isCurrentSendDisabled || richCapabilities?.text?.enabled === false}
                disabledReason={currentSendDisabledReason}
              />
            )}
          </div>
        ) : (
          <EmptyState icon={MessageSquare} title="Chọn một hội thoại để bắt đầu nhắn tin" description="Tin nhắn và thông tin khách hàng sẽ xuất hiện tại đây." />
        )}
      </div>

      <LeadPanelWorkspaceView
        sessionUser={sessionUser}
        leadPanelCollapsed={leadPanelCollapsed}
        isNarrow={isNarrow}
        showLeadDrawer={showLeadDrawer}
        setShowLeadDrawer={setShowLeadDrawer}
        activeContact={activeContact}
        onSaveContact={handleSaveContact}
        onExportLeads={handleExportLeads}
        leadStatuses={leadStatuses}
        onCreateLeadStatus={handleCreateLeadStatus}
        onDeleteLeadStatus={handleDeleteLeadStatus}
        onSetReminder={handleSetReminder}
        onCompleteReminder={handleCompleteReminder}
        onCancelReminder={handleCancelReminder}
        onArchiveThread={handleArchiveThread}
      />

      <AppModalsView
        activeModal={activeModal}
        setActiveModal={setActiveModal}
        sessionUser={sessionUser}
        socket={socket}
        setActiveThreadId={setActiveThreadId}
        loadAccounts={loadAccounts}
        loadInboxSources={loadInboxSources}
        loadThreads={loadThreads}
        requestedFacebookSyncRef={requestedFacebookSyncRef}
        setAccountSyncing={setAccountSyncing}
        selectedCampaignThreads={selectedCampaignThreads}
        startCampaignSelection={startCampaignSelection}
        handleCampaignCreated={handleCampaignCreated}
        openCampaign={openCampaign}
        leadStatuses={leadStatuses}
        activeCampaignId={activeCampaignId}
        setActiveCampaignId={setActiveCampaignId}
        campaignRefreshVersion={campaignRefreshVersion}
        checkLicenseStatus={checkLicenseStatus}
        licenseStatus={licenseStatus}
        appUpdateStatus={appUpdateStatus}
        setAppUpdateStatus={setAppUpdateStatus}
        updateBannerDismissedVersion={updateBannerDismissedVersion}
        setUpdateBannerDismissedVersion={setUpdateBannerDismissedVersion}
        incomingCallInfo={incomingCallInfo}
        setIncomingCallInfo={setIncomingCallInfo}
        onAnswerIncomingCall={handleAnswerIncomingCall}
        accounts={accounts}
        inboxSources={inboxSources}
        expiredPagesAlertList={expiredPagesAlertList}
        showExpiredPagesModal={showExpiredPagesModal}
        onDismissExpiredPagesModal={handleDismissExpiredPagesModal}
        quickPageSelectorAccount={quickPageSelectorAccount}
        setQuickPageSelectorAccount={setQuickPageSelectorAccount}
        onRefreshExpiredPagesCheck={refreshExpiredPagesCheck}
      />

      {/* POPUP CẢNH BÁO TÀI KHOẢN FACEBOOK BỊ ĐĂNG XUẤT / CHECKPOINT */}
      {loggedOutAlerts.length > 0 && (
        <div className="fixed inset-0 z-[95] flex items-center justify-center bg-black/50 backdrop-blur-[2px] p-4">
          <div className="w-full max-w-md rounded-2xl border border-red-200 dark:border-red-900/60 bg-[var(--color-bg-panel)] shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
            <div className="flex items-start justify-between gap-3 px-5 py-4 bg-red-50/90 dark:bg-red-950/40 border-b border-red-200/70 dark:border-red-900/50">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-red-100 dark:bg-red-900/60 text-red-600 dark:text-red-300 flex items-center justify-center shrink-0">
                  <AlertTriangle size={20} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-red-700 dark:text-red-300">
                    {loggedOutAlerts[0]?.reason === 'checkpoint'
                      ? 'Tài khoản Facebook gặp Checkpoint'
                      : 'Tài khoản Facebook đã bị đăng xuất'}
                  </h3>
                  <p className="text-xs text-red-600/80 dark:text-red-300/80 mt-0.5">
                    Trạng thái đã chuyển sang Ngắt kết nối
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setLoggedOutAlerts([])}
                className="p-1 rounded-lg text-[var(--color-text-muted)] hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                aria-label="Đóng thông báo"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-5 space-y-3">
              <p className="text-xs leading-relaxed text-[var(--color-text-secondary)]">
                Phiên đăng nhập Facebook trên trình duyệt đã hết hạn hoặc bị đăng xuất. Vui lòng mở trình duyệt đăng nhập lại để tiếp tục đồng bộ và gửi tin nhắn.
              </p>

              <div className="space-y-2 max-h-48 overflow-y-auto">
                {loggedOutAlerts.map((item) => (
                  <div
                    key={item.account_id}
                    className="flex items-center justify-between gap-3 p-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-app)]"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-[var(--color-text-primary)] truncate">
                        {item.account_name || item.account_id}
                      </div>
                      <div className="text-[11px] text-[var(--color-text-muted)] font-mono truncate">
                        ID: {item.account_id} • {item.reason === 'checkpoint' ? 'Checkpoint' : 'Đã đăng xuất'}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={reopeningLoggedOutId === item.account_id}
                      onClick={async () => {
                        setReopeningLoggedOutId(item.account_id);
                        try {
                          await fetch(`/api/accounts/${encodeURIComponent(item.account_id)}/open`, {
                            method: 'POST',
                            credentials: 'include',
                          });
                        } catch (_) {} finally {
                          setReopeningLoggedOutId(null);
                        }
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white shrink-0 transition-colors"
                    >
                      <ExternalLink size={13} />
                      {reopeningLoggedOutId === item.account_id ? 'Đang mở...' : 'Mở Chrome'}
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-5 py-3 bg-[var(--color-bg-app)] border-t border-[var(--color-border)]">
              <button
                type="button"
                onClick={() => {
                  setLoggedOutAlerts([]);
                  setActiveModal('accounts');
                }}
                className="px-3.5 py-1.5 rounded-lg text-xs font-medium border border-[var(--color-border)] text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] transition-colors"
              >
                Quản lý tài khoản
              </button>
              <button
                type="button"
                onClick={() => setLoggedOutAlerts([])}
                className="px-3.5 py-1.5 rounded-lg text-xs font-semibold bg-[var(--color-text-primary)] text-[var(--color-bg-panel)] hover:opacity-90 transition-opacity"
              >
                Đã hiểu
              </button>
            </div>
          </div>
        </div>
      )}

      {/* FULL LOCK OVERLAY IF NOT LICENSED */}
      {licenseStatus && !licenseStatus.isLicensed && activeModal !== 'payment' && (
        <LicenseLockScreen
          status={licenseStatus}
          sessionUser={sessionUser}
          onOpenPayment={() => setActiveModal('payment')}
          onBackToLogin={handleLogout}
        />
      )}
    </div>
  );
}
