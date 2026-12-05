import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  X, RefreshCw, Check, Search, Layers, AlertCircle, CheckCircle2,
  Rocket, KeyRound, Database, Lock, Send, Trash2, Copy, ClipboardPaste, FolderSync
} from 'lucide-react';
import ConfirmModal from './ConfirmModal';
import PageBridgeConfigBar from './pageSelector/PageBridgeConfigBar.jsx';
import PageAppAutomationBar from './pageSelector/PageAppAutomationBar.jsx';
import PageListTable from './pageSelector/PageListTable.jsx';
import PageTokenToolsPanel from './pageSelector/PageTokenToolsPanel.jsx';

// Modal Fanpage — chạy bằng Messenger Platform chính thức của Meta:
// "Tạo app & Webhook" (tự động hóa trên developers.facebook.com) → page token →
// nhận/gửi tin nhắn qua Graph API + cầu nối webhook.php trên hosting.
// Đường cũ (quét/mở tab Business Suite qua extension) đã ngừng sử dụng.
export default function PageSelectorModal({ account, onClose, onSourcesChanged, socket }) {
  const accountId = String(account?.id || '');
  const [pages, setPages] = useState([]);
  const [app, setApp] = useState(null);
  const [apps, setApps] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Cấu hình cầu nối hosting + verify token
  const [bridgeUrl, setBridgeUrl] = useState('');
  const [verifyToken, setVerifyToken] = useState('');
  const [savingBridge, setSavingBridge] = useState(false);

  // Trạng thái job tự động hóa
  const [job, setJob] = useState(null); // {sync_id, status, message, error, kind}
  const [busy, setBusy] = useState(false);
  const [needsBackendRestart, setNeedsBackendRestart] = useState(false);

  // Popup mật khẩu (Facebook re-auth) + popup đăng ký developer
  const [pwd, setPwd] = useState('');
  const [regInfo, setRegInfo] = useState({ country: 'Việt Nam', phone: '' });
  const [regCode, setRegCode] = useState('');
  const [needEmail, setNeedEmail] = useState('');

  // Popup khai báo Tên ứng dụng + Email liên hệ trước khi tạo
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [createName, setCreateName] = useState('CRM Page');
  const [createEmail, setCreateEmail] = useState('');

  // Popup chọn app trước khi đồng bộ page — bấm Đồng ý mới chạy với app đã chọn
  const [showAppPicker, setShowAppPicker] = useState(false);
  const [pickerAppId, setPickerAppId] = useState('');

  // Xóa app Facebook (kèm dọn token page của account) — lưu cả OBJECT app đang
  // chọn xóa vì giờ popup liệt kê ĐỦ các app, không chỉ app mới nhất
  const [appToDelete, setAppToDelete] = useState(null);
  const [deletingApp, setDeletingApp] = useState(false);

  // Token tools: copy token từng page + dán token NGOÀI để nhận diện & đồng bộ
  const [copiedPageId, setCopiedPageId] = useState('');
  const [importText, setImportText] = useState('');
  const [importing, setImporting] = useState(false);
  const [importResults, setImportResults] = useState(null);
  const [appsCollapsed, setAppsCollapsed] = useState(false);
  const [tokenToolCollapsed, setTokenToolCollapsed] = useState(false);

  const jobRef = useRef(null);
  jobRef.current = job;

  const loadPages = async () => {
    if (!accountId) return;
    try {
      const res = await fetch(`/api/page-api/accounts/${encodeURIComponent(accountId)}/pages`);
      const data = await res.json();
      if (res.ok && data.success) {
        setPages(data.pages || []);
        setApp(data.app || null);
        setApps(data.apps || (data.app ? [data.app] : []));
        const pre = new Set();
        (data.pages || []).forEach((p) => { if (p.has_token) pre.add(String(p.page_id)); });
        setSelectedIds(pre);
      } else {
        setErrorMsg(data.error || 'Không thể tải danh sách Fanpage');
      }
    } catch (err) {
      setErrorMsg(err.message || 'Lỗi kết nối khi tải danh sách Fanpage');
    } finally {
      setLoading(false);
    }
  };

  const handleCopyPageToken = async (page) => {
    try {
      await navigator.clipboard.writeText(String(page.token || ''));
      setCopiedPageId(String(page.page_id));
      setTimeout(() => setCopiedPageId((cur) => (cur === String(page.page_id) ? '' : cur)), 1600);
    } catch (_) {}
  };

  const handleImportTokens = async () => {
    const text = importText.trim();
    if (!text || importing) return;
    setImporting(true);
    setImportResults(null);
    try {
      const res = await fetch('/api/page-api/import-tokens', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tokens: text, account_id: accountId }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
      setImportResults(data.results || []);
      await loadPages();
      if (onSourcesChanged) onSourcesChanged();
    } catch (e) {
      setImportResults([{ token: '', status: 'error', error: e.message }]);
    } finally {
      setImporting(false);
    }
  };

  const loadConfig = async () => {
    try {
      const res = await fetch('/api/page-api/config');
      const data = await res.json();
      if (res.ok && data.success) {
        setBridgeUrl(data.bridge_url || '');
        setVerifyToken(data.verify_token || '');
      }
    } catch (_) { /* im lặng — hiển thị rỗng */ }
  };

  const pollStatus = async () => {
    try {
      const curSyncId = jobRef.current?.sync_id || '';
      const qs = curSyncId ? `?sync_id=${encodeURIComponent(curSyncId)}` : '';
      const res = await fetch(`/api/page-api/sync-status${qs}`);
      const data = await res.json();
      if (res.ok && data.success) {
        const j = data.job;
        if (!j) { setJob(null); return null; }
        if (j.account_id && String(j.account_id) !== accountId) { return null; }
        setJob(j);
        if (['success', 'error'].includes(j.status)) {
          loadPages();
          onSourcesChanged?.();
          if (j.status === 'success') setSuccessMsg(j.message || 'Hoàn tất.');
          if (j.status === 'error') setErrorMsg(j.error || j.message || 'Lỗi không rõ.');
          setTimeout(() => setJob(null), 4000);
        }
        return j;
      }
    } catch (_) {}
    return null;
  };

  useEffect(() => {
    loadPages();
    loadConfig();
    fetch('/api/health')
      .then((r) => r.json())
      .then((d) => {
        const rv = String(d?.runtime_version || '').trim();
        if (!rv) {
          setNeedsBackendRestart(true);
          return;
        }
        const parts = rv.split('.').map((n) => parseInt(n, 10) || 0);
        const target = [1, 0, 33];
        for (let i = 0; i < 3; i++) {
          if ((parts[i] || 0) > target[i]) { setNeedsBackendRestart(false); return; }
          if ((parts[i] || 0) < target[i]) { setNeedsBackendRestart(true); return; }
        }
        setNeedsBackendRestart(false);
      })
      .catch(() => {});
  }, [accountId]);

  // Realtime: trạng thái job từ socket.io + fallback poll khi job đang chạy
  useEffect(() => {
    if (!socket) return;
    const onStatus = (data) => {
      if (!data || (data.account_id && String(data.account_id) !== accountId)) return;
      setJob(data);
      if (['success', 'error'].includes(data.status)) {
        loadPages();
        onSourcesChanged?.();
        if (data.status === 'success') setSuccessMsg(data.message || 'Hoàn tất.');
        if (data.status === 'error') setErrorMsg(data.error || data.message || 'Lỗi không rõ.');
        setTimeout(() => setJob(null), 4000);
      }
    };
    socket.on('PAGE_API_SETUP_STATUS', onStatus);
    return () => socket.off('PAGE_API_SETUP_STATUS', onStatus);
  }, [socket, accountId]);

  useEffect(() => {
    if (!job || ['success', 'error'].includes(job.status)) return;
    const t = setInterval(pollStatus, 3000);
    return () => clearInterval(t);
  }, [job?.sync_id, job?.status]);

  // Thông báo thành công tự tắt sau 8s (yêu cầu 2026-10-08: hiện xong đừng
  // đứng mãi trong modal) — muốn tắt sớm thì bấm dấu X trên banner.
  useEffect(() => {
    if (!successMsg) return;
    const t = setTimeout(() => setSuccessMsg(''), 8000);
    return () => clearTimeout(t);
  }, [successMsg]);

  // Bấm "Tạo app & Webhook" → mở popup khai báo tên + email
  const handleCreateApp = () => {
    setErrorMsg(''); setSuccessMsg('');
    setShowCreateForm(true);
  };

  // Trong popup: bấm "Bắt đầu tạo" → gọi backend chạy tự động hóa
  const submitCreateApp = async () => {
    const appName = createName.trim();
    if (!appName) { setErrorMsg('Nhập Tên ứng dụng trước.'); return; }
    setErrorMsg('');
    setBusy(true);
    try {
      const res = await fetch(`/api/page-api/accounts/${encodeURIComponent(accountId)}/create-app`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appName, email: createEmail.trim() })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không thể bắt đầu tạo app');
      setShowCreateForm(false);
      setJob({ sync_id: data.sync_id, status: 'starting', message: 'Đang mở Chrome tự động hóa…' });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  // "Đồng bộ" — mở popup chọn app muốn dùng để đồng bộ page (mặc định chọn sẵn
  // app đang dùng). Chốt chọn rồi mới gọi backend quét page trong ĐÚNG app đó.
  const handleSyncPages = () => {
    setErrorMsg(''); setSuccessMsg('');
    setPickerAppId(app?.app_id ? String(app.app_id) : '');
    setShowAppPicker(true);
  };

  const confirmSyncPages = async () => {
    if (!pickerAppId) { setErrorMsg('Hãy chọn một app trước.'); return; }
    setErrorMsg(''); setSuccessMsg('');
    setBusy(true);
    try {
      const res = await fetch(`/api/page-api/accounts/${encodeURIComponent(accountId)}/sync-pages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: pickerAppId })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không thể bắt đầu đồng bộ page');
      setShowAppPicker(false);
      setJob({ sync_id: data.sync_id, kind: 'sync-pages', status: 'starting', message: 'Đang mở Chrome quét danh sách page…' });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  // "Đồng bộ app": mở developers.facebook.com/apps/ quét MỌI app của tài khoản
  // (kể cả app tạo ngoài CRM) → gộp vào box "App đã tạo" của modal
  const handleSyncApps = async () => {
    setErrorMsg(''); setSuccessMsg('');
    setBusy(true);
    try {
      const res = await fetch(`/api/page-api/accounts/${encodeURIComponent(accountId)}/sync-apps`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không thể bắt đầu đồng bộ app');
      setJob({ sync_id: data.sync_id, kind: 'sync-apps', status: 'starting', message: 'Đang mở Chrome quét danh sách app…' });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Bấm "Lấy token & Đăng ký" cho app hiện có (chọn page nào thì xử lý page đó, không chọn = tất cả)
  const handlePageSetup = async () => {
    setErrorMsg(''); setSuccessMsg('');
    setBusy(true);
    try {
      const res = await fetch(`/api/page-api/accounts/${encodeURIComponent(accountId)}/page-setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: app?.app_id, pageIds: Array.from(selectedIds) })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không thể bắt đầu lấy token');
      setJob({ sync_id: data.sync_id, status: 'starting', message: 'Đang mở Chrome tự động hóa…' });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Lấy hội thoại cũ về CRM (bằng page token, qua Graph API)
  const handleBackfill = async () => {
    setErrorMsg(''); setSuccessMsg('');
    setBusy(true);
    try {
      const res = await fetch(`/api/page-api/accounts/${encodeURIComponent(accountId)}/backfill`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Backfill thất bại');
      const okCount = (data.results || []).filter((r) => r.ok).length;
      setSuccessMsg(`Đã đồng bộ hội thoại cho ${okCount}/${(data.results || []).length} page.`);
      onSourcesChanged?.();
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  // Xóa app Facebook qua Chrome tự động hóa (menu ⋯ → Gỡ ứng dụng)
  const handleDeleteApp = async () => {
    setErrorMsg(''); setSuccessMsg('');
    setDeletingApp(true);
    try {
      const res = await fetch(`/api/page-api/accounts/${encodeURIComponent(accountId)}/delete-app`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: appToDelete?.app_id || app?.app_id })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không thể bắt đầu xóa app');
      setAppToDelete(null);
      setJob({ sync_id: data.sync_id, status: 'starting', message: 'Đang mở Chrome để gỡ ứng dụng…' });
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setDeletingApp(false);
    }
  };

  const handleSaveBridge = async () => {
    setErrorMsg(''); setSuccessMsg('');
    setSavingBridge(true);
    try {
      const res = await fetch('/api/page-api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bridge_url: bridgeUrl })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Không lưu được URL');
      setBridgeUrl(data.bridge_url || '');
      setSuccessMsg('Đã lưu URL cầu nối hosting.');
    } catch (err) {
      setErrorMsg(err.message);
    } finally {
      setSavingBridge(false);
    }
  };

  const submitPassword = async () => {
    if (!job?.sync_id || !pwd) return;
    await fetch('/api/page-api/submit-password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_id: job.sync_id, password: pwd })
    });
    setPwd('');
  };

  const submitRegister = async (type, value) => {
    if (!job?.sync_id) return;
    await fetch('/api/page-api/register-input', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_id: job.sync_id, type, value })
    });
  };

  const resendSms = async () => {
    if (!job?.sync_id) return;
    await fetch('/api/page-api/resend-sms', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_id: job.sync_id })
    });
  };

  const cancelJob = async () => {
    if (!job?.sync_id) return;
    await fetch('/api/page-api/sync-cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sync_id: job.sync_id })
    });
    setJob(null);
  };

  // Toggle chọn 1 page
  const handleToggleSelect = (pageId) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(pageId)) next.delete(pageId); else next.add(pageId);
      return next;
    });
  };

  const filteredPages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return pages;
    return pages.filter((p) =>
      String(p.name || '').toLowerCase().includes(q) ||
      String(p.page_id || '').toLowerCase().includes(q)
    );
  }, [pages, searchQuery]);

  const allFilteredSelected = useMemo(() => {
    if (filteredPages.length === 0) return false;
    return filteredPages.every((p) => selectedIds.has(String(p.page_id)));
  }, [filteredPages, selectedIds]);

  const handleToggleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) filteredPages.forEach((p) => next.delete(String(p.page_id)));
      else filteredPages.forEach((p) => next.add(String(p.page_id)));
      return next;
    });
  };

  // Click nền đen ngoài modal: chỉ cho đóng khi KHÔNG có popup/job đang chạy
  // (trước đây bấm nhầm là tắt mất popup tạo app giữa chừng — báo lỗi 2026-10-05)
  const handleBackdrop = () => {
    if (jobRunning || showCreateForm || showAppPicker || busy) return;
    onClose();
  };

  // App được chọn để đồng bộ page lần gần nhất (lastPageSyncAt mới nhất) —
  // vẽ viền nhận biết trong box "App đã tạo"
  const pageSyncAppId = useMemo(() => {
    let best = null;
    let bestT = '';
    for (const a of apps) {
      const t = String(a.last_page_sync_at || '');
      if (t && t > bestT) { bestT = t; best = String(a.app_id); }
    }
    return best;
  }, [apps]);

  const jobRunning = job && !['success', 'error'].includes(job.status);
  const tokenedCount = pages.filter((p) => p.has_token).length;

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4 backdrop-blur-sm" onClick={handleBackdrop}>
      <div
        className="w-full max-w-5xl h-[90vh] max-h-[860px] bg-[var(--color-bg-panel,#0f1b2b)] border border-[var(--color-border,#284057)] rounded-2xl shadow-2xl overflow-hidden flex flex-col animate-in fade-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--color-border,#284057)] bg-[var(--color-bg-surface,#132235)]">
          <div className="flex items-center gap-3 min-w-0">
            <div className="relative w-9 h-9 shrink-0 overflow-hidden rounded-full bg-[var(--color-bg-elevated,#172b42)] border border-[var(--color-border,#284057)] flex items-center justify-center text-xs font-bold text-[var(--color-text-primary,#f8fafc)]">
              {(account?.name || 'F').charAt(0).toUpperCase()}
              {account?.avatar_url && (
                <img src={account.avatar_url} alt="" className="absolute inset-0 h-full w-full object-cover"
                  onError={(e) => { e.currentTarget.style.display = 'none'; }} />
              )}
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold text-[var(--color-text-primary,#f8fafc)] truncate">
                Fanpage của {account?.name || 'tài khoản Facebook'}
              </h3>
              <p className="text-[11px] text-[var(--color-text-muted,#7f95aa)] truncate mt-0.5">
                Kết nối qua Messenger Platform — app & webhook tự tạo, tin nhắn chạy API chính thức
              </p>
            </div>
          </div>
          <button onClick={onClose}
            className="text-[var(--color-text-muted,#7f95aa)] hover:text-[var(--color-text-primary,#f8fafc)] p-1.5 rounded-lg hover:bg-[var(--color-bg-elevated,#172b42)] transition-colors">
            <X size={18} />
          </button>
        </div>

          <PageBridgeConfigBar
            bridgeUrl={bridgeUrl}
            handleSaveBridge={handleSaveBridge}
            savingBridge={savingBridge}
            setBridgeUrl={setBridgeUrl}
            verifyToken={verifyToken}
          />

          <PageAppAutomationBar
            app={app}
            apps={apps}
            bridgeUrl={bridgeUrl}
            busy={busy}
            cancelJob={cancelJob}
            confirmSyncPages={confirmSyncPages}
            createEmail={createEmail}
            createName={createName}
            errorMsg={errorMsg}
            handleCreateApp={handleCreateApp}
            handlePageSetup={handlePageSetup}
            handleSyncApps={handleSyncApps}
            handleSyncPages={handleSyncPages}
            job={job}
            jobRunning={jobRunning}
            needEmail={needEmail}
            needsBackendRestart={needsBackendRestart}
            pageSyncAppId={pageSyncAppId}
            pickerAppId={pickerAppId}
            pwd={pwd}
            regCode={regCode}
            regInfo={regInfo}
            resendSms={resendSms}
            searchQuery={searchQuery}
            setAppToDelete={setAppToDelete}
            setCreateEmail={setCreateEmail}
            setCreateName={setCreateName}
            setErrorMsg={setErrorMsg}
            setNeedEmail={setNeedEmail}
            setPickerAppId={setPickerAppId}
            setPwd={setPwd}
            setRegCode={setRegCode}
            setRegInfo={setRegInfo}
            setSearchQuery={setSearchQuery}
            setShowAppPicker={setShowAppPicker}
            setShowCreateForm={setShowCreateForm}
            setSuccessMsg={setSuccessMsg}
            showAppPicker={showAppPicker}
            showCreateForm={showCreateForm}
            submitCreateApp={submitCreateApp}
            submitPassword={submitPassword}
            submitRegister={submitRegister}
            successMsg={successMsg}
          />

        {/* Bố cục 2 cột rộng rãi: Cột trái (7/12) dành trọn 100% chiều cao cho Kho chứa Fanpage, Cột phải (5/12) chứa App đã tạo & Nhập token */}
        <div className="flex-1 min-h-0 px-5 py-3 grid grid-cols-1 md:grid-cols-12 gap-4 overflow-hidden">
          <div className="md:col-span-7 flex flex-col min-h-[280px] h-full bg-[var(--color-bg-surface,#132235)]/35 border border-[var(--color-border,#284057)] rounded-2xl overflow-hidden">
            <PageListTable
              allFilteredSelected={allFilteredSelected}
              copiedPageId={copiedPageId}
              filteredPages={filteredPages}
              handleCopyPageToken={handleCopyPageToken}
              handleToggleSelect={handleToggleSelect}
              handleToggleSelectAll={handleToggleSelectAll}
              loading={loading}
              pages={pages}
              searchQuery={searchQuery}
              selectedIds={selectedIds}
              tokenedCount={tokenedCount}
            />
          </div>

          <div className="md:col-span-5 flex flex-col gap-3 min-h-0 h-full overflow-y-auto pr-0.5">
            {apps.length > 0 && (
              <div className="p-3 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-2xl text-[11px] text-[var(--color-text-muted,#7f95aa)] flex flex-col min-h-0">
                <div
                  onClick={() => setAppsCollapsed((prev) => !prev)}
                  className="flex items-center justify-between gap-2 cursor-pointer select-none"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Database size={14} className="shrink-0 text-[var(--color-accent,#0ea5e9)]" />
                    <span className="font-bold text-[var(--color-text-primary,#f8fafc)] truncate">
                      App đã tạo ({apps.length})
                    </span>
                  </div>
                  <button
                    type="button"
                    className="shrink-0 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-[var(--color-bg-elevated,#172b42)] text-[var(--color-text-secondary,#cbd5e1)] hover:text-[var(--color-text-primary,#f8fafc)] border border-[var(--color-border,#284057)] transition-colors"
                  >
                    {appsCollapsed ? 'Mở rộng' : 'Thu gọn'}
                  </button>
                </div>
                {!appsCollapsed && (
                  <>
                    <p className="text-[10px] text-[var(--color-text-muted,#7f95aa)] mt-1">
                      App đầu là app đang dùng, viền xanh = app vừa dùng đồng bộ page
                    </p>
                    <div className="space-y-1.5 mt-2 max-h-48 overflow-y-auto pr-1">
                      {apps.map((a, i) => (
                        <div key={a.app_id || i}
                          className={`flex items-center gap-2 min-w-0 rounded-xl p-2 border transition-all ${
                            String(a.app_id) === pageSyncAppId
                              ? 'border-emerald-400/60 bg-emerald-500/10'
                              : 'border-[var(--color-border,#284057)]/60 bg-[var(--color-bg-elevated,#172b42)]/50'
                          }`}>
                          <span className="shrink-0 w-4 text-center font-mono text-[10px] opacity-70">{i + 1}</span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <strong className="text-[var(--color-text-primary,#f8fafc)] text-xs">{a.name || 'CRM'}</strong>
                              {String(a.app_id) === pageSyncAppId && (
                                <span className="text-[9px] px-1.5 py-0.5 rounded-full font-medium bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                                  Đang dùng đồng bộ
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-[var(--color-text-muted,#7f95aa)] truncate mt-0.5">
                              ID: <span className="font-mono">{a.app_id}</span>
                              {a.mode ? ` • ${a.mode}` : ''}
                              {a.status === 'error' ? ' • Lỗi' : ''}
                              {a.source === 'scan' ? ' • Quét từ FB' : ''}
                            </div>
                          </div>
                          <button type="button" onClick={() => setAppToDelete(a)} disabled={jobRunning}
                            className="shrink-0 p-1.5 rounded-lg text-red-400 hover:bg-red-500/10 border border-transparent hover:border-red-500/30 transition-colors disabled:opacity-40"
                            title={`Xóa app "${a.name || a.app_id}" trên Facebook và dọn token page trong CRM`}>
                            <Trash2 size={13} />
                          </button>
                        </div>
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}

            <PageTokenToolsPanel
              handleImportTokens={handleImportTokens}
              importResults={importResults}
              importText={importText}
              importing={importing}
              setImportResults={setImportResults}
              setImportText={setImportText}
              tokenToolCollapsed={tokenToolCollapsed}
              setTokenToolCollapsed={setTokenToolCollapsed}
            />
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[var(--color-border,#284057)] bg-[var(--color-bg-surface,#132235)] flex items-center justify-between gap-3">
          <button type="button" onClick={onClose} disabled={busy}
            className="px-4 py-2 bg-[var(--color-bg-elevated,#172b42)] hover:bg-[var(--color-bg-panel,#0f1b2b)] text-[var(--color-text-secondary,#cbd5e1)] rounded-xl text-xs font-semibold transition-colors border border-[var(--color-border,#284057)]">
            Đóng
          </button>

          <button type="button" onClick={handleBackfill}
            disabled={busy || jobRunning || tokenedCount === 0}
            className="px-4 py-2 bg-[var(--color-accent,#0ea5e9)] hover:bg-[var(--color-accent-hover,#38bdf8)] disabled:opacity-50 text-white rounded-xl text-xs font-bold flex items-center gap-2 transition-all shadow-md active:scale-98"
            title="Đăng ký webhook cho page (để nhận tin khách) + đồng bộ hội thoại gần đây về CRM">
            <RefreshCw size={14} className={busy ? 'animate-spin' : ''} />
            <span>Lấy hội thoại</span>
          </button>
        </div>
      </div>

      <ConfirmModal
        isOpen={!!appToDelete}
        title="Xóa ứng dụng Facebook"
        message={
          `Chrome sẽ tự động mở developers.facebook.com và gỡ app "${appToDelete?.name || ''}" (App ID: ${appToDelete?.app_id}).\n\n` +
          '• Danh sách Fanpage và hội thoại của các page thuộc account này sẽ bị xóa khỏi CRM.\n' +
          '• Muốn dùng lại, hãy tạo app mới rồi bấm "Đồng bộ" + "Lấy token".'
        }
        confirmText="Xóa app"
        cancelText="Hủy"
        variant="danger"
        isLoading={deletingApp}
        onConfirm={handleDeleteApp}
        onClose={() => !deletingApp && setAppToDelete(null)}
      />
    </div>
  );
}

