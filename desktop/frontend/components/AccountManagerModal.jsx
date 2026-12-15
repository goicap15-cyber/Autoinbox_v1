import React, { useEffect, useRef, useState } from 'react';
import { X, ExternalLink, ShieldAlert, RefreshCw, PlusCircle, Trash2, Monitor, Layers, DownloadCloud, CheckCircle2 } from 'lucide-react';
import ConfirmModal from './ConfirmModal';
import PageSelectorModal from './PageSelectorModal';
import VietSeedingImportPanel from './accountManager/VietSeedingImportPanel.jsx';
import ConnectedPagesSection from './accountManager/ConnectedPagesSection.jsx';
import AccountCardList from './accountManager/AccountCardList.jsx';
import PerformanceModePanel from './accountManager/PerformanceModePanel.jsx';

function readCachedArray(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [];
  }
}

export default function AccountManagerModal({
  onClose,
  onSourcesChanged,
  onFacebookSyncStart,
  socket,
  sessionUser,
  initialAccounts = [],
  initialInboxSources = [],
}) {
  const isCompanyAdmin = sessionUser?.company_role === 'ADMIN';
  const [accounts, setAccounts] = useState(() => (
    Array.isArray(initialAccounts) && initialAccounts.length > 0
      ? initialAccounts
      : readCachedArray('crm_cached_accounts_v1')
  ));
  const genericPageName = /^Page \d+$/i;
  const [loading, setLoading] = useState(() => (
    !(Array.isArray(initialAccounts) && initialAccounts.length > 0)
    && readCachedArray('crm_cached_accounts_v1').length === 0
  ));
  const [startingId, setStartingId] = useState(null);
  const [refreshingCookieId, setRefreshingCookieId] = useState(null);
  const [displayActionId, setDisplayActionId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const [accountToDelete, setAccountToDelete] = useState(null);
  const [accountActionError, setAccountActionError] = useState('');
  const [addingSession, setAddingSession] = useState(false);
  const [pendingKey, setPendingKey] = useState(null);
  const [inboxSources, setInboxSources] = useState(() => (
    Array.isArray(initialInboxSources) && initialInboxSources.length > 0
      ? initialInboxSources
      : readCachedArray('crm_cached_sources_v1')
  ));
  const [selectedAccountForPages, setSelectedAccountForPages] = useState(null);
  const [pageToken, setPageToken] = useState('');
  const [pageOwnerAccountId, setPageOwnerAccountId] = useState('');
  const [pageConnectError, setPageConnectError] = useState('');
  const [pageConnectLoading, setPageConnectLoading] = useState(false);
  const [initialAccountIds, setInitialAccountIds] = useState(null);
  const [initialDisconnectedAccountIds, setInitialDisconnectedAccountIds] = useState(null);
  const [vsConfig, setVsConfig] = useState(null);
  const [vsKeyInput, setVsKeyInput] = useState('');
  const [vsLimit, setVsLimit] = useState(10);
  const [vsBusy, setVsBusy] = useState(false);
  const [vsJob, setVsJob] = useState(null);
  const [vsError, setVsError] = useState('');
  const [vsList, setVsList] = useState(null);
  const [vsListBusy, setVsListBusy] = useState(false);
  const [vsSelected, setVsSelected] = useState(() => new Set());
  const [vsDeadSkipped, setVsDeadSkipped] = useState(0);
  const [sessionOpen, setSessionOpen] = useState(false);
  const [sessionText, setSessionText] = useState('');
  const [sessionProxy, setSessionProxy] = useState('');
  const [sessionBusy, setSessionBusy] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const [sessionSuccess, setSessionSuccess] = useState('');

  const handleImportSessionBundle = async () => {
    if (!sessionText.trim() || sessionBusy) return;
    setSessionBusy(true);
    setSessionError('');
    setSessionSuccess('');
    try {
      const res = await fetch('/api/accounts/import-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: sessionText.trim(), proxy: sessionProxy.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || `Nhập phiên thất bại (HTTP ${res.status})`);
      }
      setSessionText('');
      setSessionProxy('');
      setSessionSuccess(
        `Đã đăng nhập thành công: ${data.name || data.uid} (${data.cookie_count || 0} cookie${data.has_proxy ? ' · đã gắn Proxy' : ''}).`
      );
      await loadAccounts();
      await loadInboxSources();
      if (onSourcesChangedRef.current) onSourcesChangedRef.current();
    } catch (err) {
      setSessionError(err?.message || 'Không thể nhập bằng Mã Phiên / Cookie.');
    } finally {
      setSessionBusy(false);
    }
  };

  const handleSessionFileUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const txt = await file.text();
      setSessionText(txt.trim());
      setSessionError('');
    } catch (_) {
      setSessionError('Không đọc được file phiên (.json).');
    } finally {
      e.target.value = '';
    }
  };

  // App re-render mỗi giây (đồng hồ + reconcile 1s) làm prop arrow-inline đổi
  // identity liên tục — nếu đưa thẳng vào deps của effect có setInterval thì
  // interval bị reset mỗi giây và KHÔNG BAO GIỜ fire (poll import-status chết
  // đói, spinner treo vĩnh viễn). Giữ callback qua ref để interval ổn định.
  const onSourcesChangedRef = useRef(onSourcesChanged);
  useEffect(() => { onSourcesChangedRef.current = onSourcesChanged; }, [onSourcesChanged]);

  const accountsFetchInFlightRef = useRef(false);
  const sourcesFetchInFlightRef = useRef(false);

  useEffect(() => {
    if (Array.isArray(initialAccounts) && initialAccounts.length > 0) {
      setAccounts((prev) => (prev.length === 0 ? initialAccounts : prev));
      setLoading(false);
    }
  }, [initialAccounts]);

  const loadInboxSources = async () => {
    if (sourcesFetchInFlightRef.current) return;
    sourcesFetchInFlightRef.current = true;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch('/api/inbox-sources', { signal: ctrl.signal });
      if (!res.ok) return;
      const data = await res.json();
      const safe = Array.isArray(data) ? data : [];
      setInboxSources(safe);
      try { localStorage.setItem('crm_cached_sources_v1', JSON.stringify(safe)); } catch (_) {}
    } catch {
      // Giữ nguyên dữ liệu hiện có trên máy yếu khi mạng/CPU bận
    } finally {
      clearTimeout(timer);
      sourcesFetchInFlightRef.current = false;
    }
  };

  const loadAccounts = async () => {
    if (accountsFetchInFlightRef.current) return accounts;
    accountsFetchInFlightRef.current = true;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const res = await fetch('/api/accounts', { signal: ctrl.signal });
      if (!res.ok) return accounts;
      const data = await res.json();
      const safe = Array.isArray(data) ? data : [];
      setAccounts(safe);
      try { localStorage.setItem('crm_cached_accounts_v1', JSON.stringify(safe)); } catch (_) {}
      return safe;
    } catch {
      return accounts;
    } finally {
      clearTimeout(timer);
      accountsFetchInFlightRef.current = false;
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAccounts();
    loadInboxSources();
    const interval = setInterval(() => { loadAccounts(); loadInboxSources(); }, 4000);
    return () => clearInterval(interval);
  }, []);

  // Lắng nghe ACCOUNT_STATUS_CHANGED từ socket để biết ngay khi tài khoản mới được đăng ký
  useEffect(() => {
    if (!socket) return;
    const handleAccountStatus = (data) => {
      const belongsToCurrentSetup = Boolean(
        addingSession && pendingKey && data?.pending_key === pendingKey
      );
      const isNewAccount = Boolean(
        addingSession && initialAccountIds && !initialAccountIds.has(data?.account_id)
      );
      if (belongsToCurrentSetup || isNewAccount) {
        // Tài khoản mới đã được backend xác nhận
        setAddingSession(false);
        setPendingKey(null);
        setInitialAccountIds(null);
        loadAccounts();
        onSourcesChanged?.();
      } else {
        loadAccounts();
      }
    };
    const handleExtensionConnection = ({ account_id, is_connected }) => {
      setAccounts((currentAccounts) => currentAccounts.map((account) => (
        String(account.id) === String(account_id)
          ? { ...account, is_extension_connected: is_connected === true }
          : account
      )));
      if (
        addingSession
        && is_connected === true
        && initialDisconnectedAccountIds?.has(String(account_id))
      ) {
        setAddingSession(false);
        setPendingKey(null);
        setInitialAccountIds(null);
        setInitialDisconnectedAccountIds(null);
        loadAccounts();
        onSourcesChanged?.();
      }
    };
    const handleAccountLinkFailed = (data) => {
      if (!pendingKey || data?.pending_key !== pendingKey) return;
      setAccountActionError(data.error || 'Không thể liên kết tài khoản Facebook');
      setAddingSession(false);
      setPendingKey(null);
      setInitialAccountIds(null);
    };
    const handleCookieStatus = () => {
      loadAccounts();
    };
    const handlePinStatus = () => {
      loadAccounts();
    };
    socket.on('ACCOUNT_STATUS_CHANGED', handleAccountStatus);
    socket.on('ACCOUNT_COOKIE_STATUS_CHANGED', handleCookieStatus);
    socket.on('ACCOUNT_PIN_STATUS_UPDATED', handlePinStatus);
    socket.on('EXTENSION_CONNECTION_CHANGED', handleExtensionConnection);
    socket.on('ACCOUNT_LINK_FAILED', handleAccountLinkFailed);
    return () => {
      socket.off('ACCOUNT_STATUS_CHANGED', handleAccountStatus);
      socket.off('ACCOUNT_COOKIE_STATUS_CHANGED', handleCookieStatus);
      socket.off('ACCOUNT_PIN_STATUS_UPDATED', handlePinStatus);
      socket.off('EXTENSION_CONNECTION_CHANGED', handleExtensionConnection);
      socket.off('ACCOUNT_LINK_FAILED', handleAccountLinkFailed);
    };
  }, [socket, addingSession, pendingKey, initialAccountIds, initialDisconnectedAccountIds, onSourcesChanged]);

  // Socket events can arrive before the POST /new-session response updates
  // pendingKey. Polling already refreshes accounts, so use that data as a
  // reliable fallback when an existing disconnected account reconnects.
  useEffect(() => {
    if (!addingSession || !initialDisconnectedAccountIds) return;
    const reconnected = accounts.some((account) => (
      account.is_extension_connected === true
      && initialDisconnectedAccountIds.has(String(account.id))
    ));
    if (!reconnected) return;
    setAddingSession(false);
    setPendingKey(null);
    setInitialAccountIds(null);
    setInitialDisconnectedAccountIds(null);
    onSourcesChanged?.();
  }, [accounts, addingSession, initialDisconnectedAccountIds, onSourcesChanged]);

  useEffect(() => {
    if (!addingSession || !pendingKey) return;
    let stopped = false;
    const checkCompletion = async () => {
      try {
        const res = await fetch(`/api/facebook-setup/${encodeURIComponent(pendingKey)}/status`);
        const data = await res.json();
        if (stopped || !res.ok || data?.completed !== true) return;
        setAddingSession(false);
        setPendingKey(null);
        setInitialAccountIds(null);
        setInitialDisconnectedAccountIds(null);
        await loadAccounts();
        onSourcesChanged?.();
      } catch (_) {}
    };
    checkCompletion();
    const timer = setInterval(checkCompletion, 1500);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [addingSession, pendingKey, onSourcesChanged]);

  // ── Viet Seeding: config + tiến trình nhập ──
  useEffect(() => {
    if (!isCompanyAdmin) return;
    let stopped = false;
    (async () => {
      try {
        const res = await fetch('/api/accounts/vietseeding/config');
        const data = await res.json();
        if (!stopped && res.ok) setVsConfig({ configured: Boolean(data.configured), api_key_masked: data.api_key_masked });
      } catch (_) {}
      try {
        const res = await fetch('/api/accounts/vietseeding/import-status');
        const data = await res.json();
        if (!stopped && data?.job) setVsJob(data.job);
      } catch (_) {}
    })();
    return () => { stopped = true; };
  }, [isCompanyAdmin]);

  useEffect(() => {
    if (!vsJob || vsJob.status !== 'RUNNING') return;
    let stopped = false;
    let failCount = 0;
    const endLocalJob = (error) => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      setVsJob((j) => (j && j.status === 'RUNNING' ? { ...j, status: 'FAILED', error } : j));
    };
    const timer = setInterval(async () => {
      try {
        const res = await fetch('/api/accounts/vietseeding/import-status');
        const data = await res.json().catch(() => ({}));
        if (stopped) return;
        if (!res.ok || !data?.job) {
          // Server không còn job nào trong lúc local đang RUNNING: app đã restart
          // hoặc đợt nhập mất — kết thúc spinner thay vì quay vô hạn.
          failCount += 1;
          if (failCount >= 3) endLocalJob('Mất liên lạc với đợt nhập (app có thể đã khởi động lại). Kiểm tra danh sách tài khoản.');
          return;
        }
        failCount = 0;
        setVsJob(data.job);
        if (data.job.status !== 'RUNNING') {
          loadAccounts();
          onSourcesChangedRef.current?.();
        }
      } catch (_) {
        failCount += 1;
        if (failCount >= 5) endLocalJob('Không truy vấn được tiến trình nhập — kiểm tra kết nối rồi thử lại.');
      }
    }, 2000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [vsJob?.id, vsJob?.status]);

  const handleSaveVsKey = async () => {
    setVsError('');
    if (!vsKeyInput.trim()) {
      setVsError('Nhập API key trước khi lưu.');
      return;
    }
    setVsBusy(true);
    try {
      const res = await fetch('/api/accounts/vietseeding/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ api_key: vsKeyInput.trim() })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không lưu được API key');
      setVsConfig({ configured: true, api_key_masked: data.api_key_masked });
      setVsKeyInput('');
    } catch (err) {
      setVsError(err.message);
    } finally {
      setVsBusy(false);
    }
  };

  const handleVsFetchList = async () => {
    setVsError('');
    setVsListBusy(true);
    try {
      const res = await fetch('/api/accounts/vietseeding/list-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: Math.max(1, Math.min(100, Number(vsLimit) || 10)) })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không lấy được danh sách tài khoản');
      setVsList(data.accounts || []);
      setVsDeadSkipped(data.dead_skipped || 0);
      setVsSelected(new Set());
    } catch (err) {
      setVsError(err.message);
    } finally {
      setVsListBusy(false);
    }
  };

  const toggleVsSelected = (identifier) => {
    setVsSelected((prev) => {
      const next = new Set(prev);
      if (next.has(identifier)) next.delete(identifier);
      else next.add(identifier);
      return next;
    });
  };

  const toggleVsAll = () => {
    setVsSelected((prev) => {
      // "Chọn tất cả" chỉ tick các tk CHƯA có trong CRM — tk đã có sẵn server
      // cũng bỏ qua (EXISTS) nên tick vào chỉ gây nhiễu kết quả.
      const importableIds = (vsList || [])
        .filter((a) => !accounts.some((acc) => String(acc.id) === String(a.identifier)))
        .map((a) => a.identifier);
      const allSelected = importableIds.length > 0 && importableIds.every((id) => prev.has(id));
      return allSelected ? new Set() : new Set(importableIds);
    });
  };

  const handleVsImport = async () => {
    const selected = [...vsSelected];
    if (!selected.length) {
      setVsError('Chọn ít nhất một tài khoản trong danh sách trước khi nhập.');
      return;
    }
    setVsError('');
    setVsBusy(true);
    try {
      const res = await fetch('/api/accounts/vietseeding/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifiers: selected })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không bắt đầu được đợt nhập');
      setVsJob({
        id: data.job_id,
        status: 'RUNNING',
        total: 0,
        processed: 0,
        imported: 0,
        skipped: 0,
        failed: 0,
        current: null,
        results: [],
        note: null,
        error: null
      });
    } catch (err) {
      setVsError(err.message);
    } finally {
      setVsBusy(false);
    }
  };

  const handleAddNewAccount = async () => {
    setAccountActionError('');
    const currentAccounts = await loadAccounts();
    const currentIds = new Set(currentAccounts.map((a) => a.id));
    const disconnectedIds = new Set(
      currentAccounts
        .filter((account) => account.is_extension_connected !== true)
        .map((account) => String(account.id))
    );
    setInitialAccountIds(currentIds);
    setInitialDisconnectedAccountIds(disconnectedIds);
    setAddingSession(true);
    try {
      const res = await fetch('/api/accounts/new-session', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        setPendingKey(data.pending_key);
      } else {
        setAccountActionError(data.error || 'Không thể mở Chrome để thêm tài khoản Facebook');
        setAddingSession(false);
        setInitialAccountIds(null);
        setInitialDisconnectedAccountIds(null);
      }
    } catch (e) {
      console.error(e);
      setAccountActionError(e.message || 'Không thể kết nối backend để thêm tài khoản');
      setAddingSession(false);
      setInitialAccountIds(null);
      setInitialDisconnectedAccountIds(null);
    }
  };

  const handleStartChrome = async (accountId) => {
    setStartingId(accountId);
    setAccountActionError('');
    onFacebookSyncStart?.(accountId, true);
    try {
      const res = await fetch(`/api/accounts/${accountId}/start`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || 'Không thể kết nối tài khoản');
      await loadAccounts();
    } catch (error) {
      onFacebookSyncStart?.(accountId, false);
      setAccountActionError(error.message || 'Không thể kết nối tài khoản');
    } finally {
      setStartingId(null);
    }
  };

  const handleRefreshCookie = async (accountId) => {
    setRefreshingCookieId(accountId);
    setAccountActionError('');
    onFacebookSyncStart?.(accountId, true);
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/refresh-cookie`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || 'Không thể mở Chrome để lấy cookie mới');
      await loadAccounts();
    } catch (error) {
      onFacebookSyncStart?.(accountId, false);
      setAccountActionError(error.message || 'Không thể mở Chrome để lấy cookie mới');
    } finally {
      setRefreshingCookieId(null);
    }
  };

  const handleChromeDisplayChange = async (account, nextVisible) => {
    const accountId = String(account.id);
    const shouldStartChrome = nextVisible && account.is_chrome_running !== true;
    setAccountActionError('');
    setDisplayActionId(accountId);
    setAccounts((current) => current.map((item) => (
      String(item.id) === accountId
        ? {
            ...item,
            is_chrome_running: nextVisible ? true : item.is_chrome_running,
            chrome_display_mode: nextVisible ? 'VISIBLE' : 'BACKGROUND'
          }
        : item
    )));
    if (shouldStartChrome) onFacebookSyncStart?.(accountId, true);
    try {
      if (shouldStartChrome) {
        const startRes = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/start`, { method: 'POST' });
        const startData = await startRes.json().catch(() => ({}));
        if (!startRes.ok || !startData.success) throw new Error(startData.error || 'Không thể khởi động Chrome');
      }
      const action = nextVisible ? 'open' : 'background';
      const res = await fetch(`/api/accounts/${encodeURIComponent(accountId)}/${action}`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || 'Không thể đổi chế độ hiển thị Chrome');
      await loadAccounts();
    } catch (error) {
      if (shouldStartChrome) onFacebookSyncStart?.(accountId, false);
      await loadAccounts();
      setAccountActionError(error.message || 'Không thể đổi chế độ hiển thị Chrome');
    } finally {
      setDisplayActionId(null);
    }
  };
  const handleDeleteAccount = (account) => {
    setAccountToDelete(account);
  };

  const executeDeleteAccount = async () => {
    if (!accountToDelete) return;
    const account = accountToDelete;
    setAccountActionError('');
    setDeletingId(account.id);
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Không thể xóa tài khoản');
      }
      setAccounts((currentAccounts) => currentAccounts.filter(
        (currentAccount) => String(currentAccount.id) !== String(account.id)
      ));
      await loadInboxSources();
      onSourcesChanged?.();
      setAccountToDelete(null);
    } catch (error) {
      setAccountActionError(error.message || 'Không thể xóa tài khoản');
    } finally {
      setDeletingId(null);
    }
  };

  const handleConnectPage = async () => {
    setPageConnectError('');
    if (!pageToken.trim()) {
      setPageConnectError('Thiếu Page access token');
      return;
    }
    setPageConnectLoading(true);
    try {
      const res = await fetch('/api/inbox-sources/page', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ page_access_token: pageToken.trim(), owner_account_id: pageOwnerAccountId || null })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Không kết nối được Page');
      setPageToken('');
      await loadInboxSources();
      onSourcesChanged?.();
    } catch (err) {
      setPageConnectError(err.message);
    } finally {
      setPageConnectLoading(false);
    }
  };

  const handleDisconnectSource = async (sourceId) => {
    if (!window.confirm('Ngắt nguồn này? CRM sẽ ngừng nhận tin nhắn mới từ Fanpage (tin cũ vẫn giữ).')) return;
    try {
      const res = await fetch(`/api/inbox-sources/${sourceId}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Không ngắt được nguồn');
      await loadInboxSources();
      onSourcesChanged?.();
    } catch (err) {
      window.alert('Ngắt nguồn thất bại: ' + err.message);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={onClose}>
      <div className="w-full max-w-lg bg-slate-900 border border-slate-800 rounded-xl shadow-2xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <ShieldAlert size={18} className="text-slate-300" />
            <h3 className="text-xs font-semibold text-slate-100 uppercase tracking-wider">Quản lý Tài khoản Facebook &amp; Checkpoint</h3>
          </div>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300 p-1">
            <X size={16} />
          </button>
        </div>

        {/* Content */}
        <div className="p-5 space-y-4 max-h-[70vh] overflow-y-auto">
          <div className={'flex items-center justify-between gap-3 ' + (!isCompanyAdmin ? 'hidden' : '')}>
            <p className="text-xs text-slate-400 leading-relaxed flex-1">
              Mở cửa sổ Chrome Portable để kết nối tài khoản mới hoặc xử lý Checkpoint/OTP 2FA.
            </p>
            <button
              onClick={handleAddNewAccount}
              disabled={addingSession}
              className="px-3 py-2 bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] disabled:opacity-50 text-[var(--color-text-on-accent)] rounded-xl text-xs font-bold flex items-center gap-1.5 shrink-0 transition-colors shadow-sm"
            >
              {addingSession ? (
                <>
                  <RefreshCw size={14} className="animate-spin" />
                  <span>{pendingKey ? 'Đang chờ đăng nhập...' : 'Đang mở Chrome...'}</span>
                </>
              ) : (
                <>
                  <PlusCircle size={15} />
                  <span>+ Thêm tài khoản Facebook</span>
                </>
              )}
            </button>
          </div>

          {addingSession && pendingKey && (
            <div className="p-3 bg-sky-950/40 border border-sky-500/30 rounded-xl flex items-center justify-between gap-2.5 text-xs text-sky-200">
              <div className="flex items-start gap-2.5">
                <RefreshCw size={15} className="animate-spin text-sky-400 shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-sky-300">Đang chờ đăng nhập Facebook...</p>
                  <p className="text-[11px] text-sky-300/80 mt-0.5">
                    Tiện ích đã được cài tự động. Hãy đăng nhập và nhập PIN; CRM sẽ tự nhận tài khoản khi hoàn tất.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => { setAddingSession(false); setPendingKey(null); setInitialAccountIds(null); }}
                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded text-[11px] font-medium shrink-0 border border-slate-700/60 transition-colors"
              >
                Hủy
              </button>
            </div>
          )}

          <PerformanceModePanel accounts={accounts} />

            {isCompanyAdmin && (
              <div className="border-t border-slate-800 pt-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setSessionOpen((v) => !v)}
                    className="text-xs font-semibold text-slate-100 uppercase tracking-wider flex items-center gap-1.5 hover:text-sky-300 transition-colors cursor-pointer"
                  >
                    <Monitor size={14} className="text-sky-400" />
                    <span>Đăng nhập nhanh bằng Mã Phiên Chrome / Cookie</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSessionOpen((v) => !v)}
                    className="text-[11px] text-sky-400 hover:underline cursor-pointer"
                  >
                    {sessionOpen ? 'Thu gọn' : 'Mở ô dán'}
                  </button>
                </div>
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  Cài tiện ích <span className="text-slate-300 font-medium">tools/easychat-session-exporter</span> lên Chrome thường → bấm <span className="text-slate-300 font-medium">Sao chép Mã Phiên</span> rồi dán vào đây. Tự khớp User-Agent, múi giờ, ngôn ngữ và vào thẳng Facebook không cần gõ mật khẩu.
                </p>

                {sessionOpen && (
                  <div className="space-y-2.5 rounded-xl border border-slate-800 bg-slate-900/60 p-3">
                    <textarea
                      rows={3}
                      value={sessionText}
                      onChange={(e) => setSessionText(e.target.value)}
                      disabled={sessionBusy}
                      placeholder="Dán mã EASYCHAT_SESSION_V1:... hoặc chuỗi Cookie (c_user=...; xs=...) hoặc JSON..."
                      className="w-full rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:border-sky-500 focus:outline-none font-mono"
                    />
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={sessionProxy}
                        onChange={(e) => setSessionProxy(e.target.value)}
                        disabled={sessionBusy}
                        placeholder="Proxy riêng (tùy chọn): host:port hoặc host:port:user:pass"
                        className="flex-1 rounded-lg border border-slate-700 bg-slate-950/80 px-3 py-2 text-xs text-slate-100 placeholder-slate-500 focus:border-sky-500 focus:outline-none font-mono"
                      />
                      <label className="inline-flex items-center justify-center rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 px-3 py-2 text-xs font-medium text-slate-200 cursor-pointer shrink-0 transition-colors">
                        <span>Chọn file .json</span>
                        <input type="file" accept=".json,.txt" onChange={handleSessionFileUpload} className="hidden" disabled={sessionBusy} />
                      </label>
                    </div>

                    {sessionError && (
                      <div className="rounded-lg border border-red-500/30 bg-red-950/40 px-3 py-2 text-xs text-red-300">
                        {sessionError}
                      </div>
                    )}
                    {sessionSuccess && (
                      <div className="rounded-lg border border-emerald-500/30 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-300 flex items-center gap-1.5">
                        <CheckCircle2 size={14} className="shrink-0" />
                        <span>{sessionSuccess}</span>
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={handleImportSessionBundle}
                      disabled={sessionBusy || !sessionText.trim()}
                      className="w-full py-2.5 px-3 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center justify-center gap-2 transition-colors cursor-pointer"
                    >
                      {sessionBusy ? (
                        <>
                          <RefreshCw size={14} className="animate-spin" />
                          <span>Đang mở Chrome &amp; đăng nhập bằng Cookie...</span>
                        </>
                      ) : (
                        <>
                          <PlusCircle size={14} />
                          <span>Đăng nhập bằng Mã Phiên / Cookie</span>
                        </>
                      )}
                    </button>
                  </div>
                )}
              </div>
            )}

            <VietSeedingImportPanel
              accounts={accounts}
              handleSaveVsKey={handleSaveVsKey}
              handleVsFetchList={handleVsFetchList}
              handleVsImport={handleVsImport}
              isCompanyAdmin={isCompanyAdmin}
              setVsJob={setVsJob}
              setVsKeyInput={setVsKeyInput}
              setVsLimit={setVsLimit}
              toggleVsAll={toggleVsAll}
              toggleVsSelected={toggleVsSelected}
              vsBusy={vsBusy}
              vsConfig={vsConfig}
              vsDeadSkipped={vsDeadSkipped}
              vsError={vsError}
              vsJob={vsJob}
              vsKeyInput={vsKeyInput}
              vsLimit={vsLimit}
              vsList={vsList}
              vsListBusy={vsListBusy}
              vsSelected={vsSelected}
            />

            <AccountCardList
              accountActionError={accountActionError}
              accounts={accounts}
              deletingId={deletingId}
              displayActionId={displayActionId}
              handleChromeDisplayChange={handleChromeDisplayChange}
              handleDeleteAccount={handleDeleteAccount}
              handleRefreshCookie={handleRefreshCookie}
              handleStartChrome={handleStartChrome}
              inboxSources={inboxSources}
              isCompanyAdmin={isCompanyAdmin}
              loading={loading}
              onAccountsUpdated={loadAccounts}
              refreshingCookieId={refreshingCookieId}
              setSelectedAccountForPages={setSelectedAccountForPages}
              startingId={startingId}
            />
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/40 text-right">
          <button
            onClick={onClose}
            className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-xs font-medium transition-colors border border-slate-700/60"
          >
            Đóng
          </button>
        </div>
      </div>

      <ConfirmModal
        isOpen={Boolean(accountToDelete)}
        title="Xóa tài khoản Facebook"
        message={
          accountToDelete
            ? `Bạn có chắc chắn muốn xóa tài khoản "${accountToDelete.name || accountToDelete.id}" khỏi CRM?\n\n` +
              '• Hội thoại, tin nhắn và cấu hình riêng của tài khoản này sẽ bị xóa vĩnh viễn.\n' +
              '• Thư mục Chrome profile của tài khoản cũng sẽ được dọn dẹp khỏi máy tính.'
            : ''
        }
        confirmText="Xóa tài khoản"
        cancelText="Hủy"
        variant="danger"
        isLoading={Boolean(deletingId)}
        onConfirm={executeDeleteAccount}
        onClose={() => !deletingId && setAccountToDelete(null)}
      />

      {selectedAccountForPages && (
        <PageSelectorModal
          account={selectedAccountForPages}
          onClose={() => {
            setSelectedAccountForPages(null);
            loadInboxSources();
            loadAccounts();
          }}
          onSourcesChanged={onSourcesChanged}
          socket={socket}
        />
      )}
    </div>
  );
}

