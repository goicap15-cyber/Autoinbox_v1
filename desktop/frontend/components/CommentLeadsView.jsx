import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { ScanSearch, RefreshCw, Send, AlertCircle, CheckCircle2, Download, Trash2, RotateCcw, Search } from 'lucide-react';

const STATUS_META = {
  new: { label: 'Chờ đưa vào', cls: 'bg-[var(--color-bg-surface)] text-[var(--color-text-secondary)]' },
  queued: { label: 'Đang chờ gửi', cls: 'bg-[var(--color-warning-subtle)] text-[var(--color-warning)]' },
  sent: { label: 'Đã gửi', cls: 'bg-[var(--color-accent-subtle)] text-[var(--color-accent)]' },
  failed: { label: 'Lỗi gửi', cls: 'bg-[var(--color-danger-subtle)] text-[var(--color-danger)]' },
  replied: { label: 'Đã trả lời', cls: 'bg-[var(--color-success-subtle)] text-[var(--color-success)]' }
};

const TAB_DEFS = [
  { id: 'all', label: 'Tất cả' },
  { id: 'new', label: 'Chờ đưa vào' },
  { id: 'queued', label: 'Đang chờ gửi' },
  { id: 'sent', label: 'Đã gửi' },
  { id: 'failed', label: 'Lỗi gửi' },
  { id: 'replied', label: 'Đã trả lời' }
];

const DEFAULT_CONTENT = 'Chào {ten}! Mình thấy bạn vừa bình luận bên bài viết của shop. Bạn đang quan tâm sản phẩm nào ạ?';
const STORAGE_KEY = 'commentLeads:lastPostUrl';

function StatusBadge({ status }) {
  const meta = STATUS_META[status] || STATUS_META.new;
  return <span className={'inline-flex px-2 py-0.5 rounded-full text-[10px] font-semibold whitespace-nowrap ' + meta.cls}>{meta.label}</span>;
}

function StatusChip({ status, count }) {
  const meta = STATUS_META[status] || STATUS_META.new;
  return <span className={'inline-flex px-1.5 py-0.5 rounded text-[10px] font-semibold whitespace-nowrap ' + meta.cls}>{meta.label} {count}</span>;
}

function formatDbTime(value) {
  if (!value) return '';
  const iso = String(value).includes('T') ? String(value) : String(value).replace(' ', 'T') + 'Z';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
}

function shortUrl(url) {
  return String(url || '').replace(/^https?:\/\/(www\.)?facebook\.com\//i, '').replace(/^https?:\/\//i, '') || '(link)';
}

export default function CommentLeadsView({ socket, accounts = [], onOpenThread, canExport = true }) {
  const [config, setConfig] = useState(null);
  const [data, setData] = useState({ posts: [], leads: [] });
  const [scanUrl, setScanUrl] = useState('');
  const [selectedPostUrl, setSelectedPostUrl] = useState(() => {
    try { return localStorage.getItem(STORAGE_KEY) || ''; } catch (_) { return ''; }
  });
  const [statusTab, setStatusTab] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [accountId, setAccountId] = useState('');
  const [content, setContent] = useState(DEFAULT_CONTENT);
  const [selectedLeadIds, setSelectedLeadIds] = useState(() => new Set());
  const [scanState, setScanState] = useState(null);
  const [notice, setNotice] = useState(null);
  const [busy, setBusy] = useState(false);
  const [enqueuing, setEnqueuing] = useState(false);
  const [toasts, setToasts] = useState([]);
  const pollTimerRef = useRef(null);
  const refreshTimerRef = useRef(null);
  const pollStopRef = useRef(false);

  const loadLeads = useCallback(async () => {
    try {
      const res = await fetch('/api/comment-leads');
      const json = await res.json();
      if (json.success) {
        const posts = json.posts || [];
        setData({ posts, leads: json.leads || [] });
        setSelectedPostUrl((current) => {
          if (current && posts.some((p) => p.post_url === current)) return current;
          return posts[0]?.post_url || '';
        });
      }
    } catch (_) { /* poll best-effort */ }
  }, []);

  useEffect(() => {
    fetch('/api/comment-leads/config').then((r) => r.json()).then((json) => setConfig(json)).catch(() => setConfig({ success: false }));
    loadLeads();
    refreshTimerRef.current = setInterval(loadLeads, 20000);
    return () => {
      clearInterval(refreshTimerRef.current);
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      pollStopRef.current = true;
    };
  }, [loadLeads]);

  // Ghi nhớ bài đang chọn — mở lại app quay về đúng bài.
  useEffect(() => {
    try {
      if (selectedPostUrl) localStorage.setItem(STORAGE_KEY, selectedPostUrl);
      else localStorage.removeItem(STORAGE_KEY);
    } catch (_) { /* storage có thể bị chặn */ }
  }, [selectedPostUrl]);

  useEffect(() => {
    if (!socket) return undefined;
    const pushToast = (text) => {
      const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      setToasts((current) => [...current.slice(-3), { id, text }]);
      setTimeout(() => setToasts((current) => current.filter((t) => t.id !== id)), 6000);
    };
    const repliedHandler = (payload) => {
      const names = (payload?.leads || []).map((l) => l.author_name || l.thread_id).filter(Boolean);
      pushToast(names.length ? `Khách ${names.join(', ')} vừa trả lời tin nhắn chờ!` : 'Có khách vừa trả lời tin nhắn chờ!');
      loadLeads();
    };
    const updatedHandler = () => { loadLeads(); };
    socket.on('COMMENT_LEAD_REPLIED', repliedHandler);
    socket.on('COMMENT_LEAD_UPDATED', updatedHandler);
    return () => {
      socket.off('COMMENT_LEAD_REPLIED', repliedHandler);
      socket.off('COMMENT_LEAD_UPDATED', updatedHandler);
    };
  }, [socket, loadLeads]);

  const autoEnqueue = useCallback(async (url, leadIds = null) => {
    try {
      const res = await fetch('/api/comment-leads/enqueue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          post_url: leadIds ? undefined : (url || undefined),
          lead_ids: leadIds || undefined,
          account_id: accountId || undefined,
          content: content.trim() || undefined
        })
      });
      const json = await res.json();
      if (!json.success) {
        setNotice({ kind: 'err', text: json.error || 'Không đưa được khách vào hàng chờ.' });
      } else if (json.queued > 0) {
        setNotice({ kind: 'ok', text: `Đã đưa ${json.queued} khách vào hàng chờ, hàng đợi tự gửi dần.` });
        setSelectedLeadIds(new Set());
      } else {
        setNotice({ kind: 'ok', text: 'Không có khách mới nào chưa được đưa vào hàng chờ.' });
      }
      loadLeads();
    } catch (err) {
      setNotice({ kind: 'err', text: err.message });
    }
  }, [accountId, content, loadLeads]);

  const startPolling = useCallback((url) => {
    if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    pollStopRef.current = false;
    let ticks = 0;
    pollTimerRef.current = setInterval(async () => {
      if (pollStopRef.current) return;
      ticks += 1;
      if (ticks > 75) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
        setScanState({ kind: 'err', text: 'Quét quá lâu (hơn 10 phút). Thử bấm Quét lại sau.' });
        setBusy(false);
        return;
      }
      try {
        const res = await fetch('/api/comment-leads/fetch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ post_url: url })
        });
        const json = await res.json();
        if (!json.success) {
          clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setScanState({ kind: 'err', text: json.error || 'Lấy kết quả quét thất bại.' });
          setBusy(false);
          return;
        }
        if (json.state === 'idle') {
          clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setBusy(false);
          if (Number(json.total) > 0) {
            setScanState({ kind: 'ok', text: json.message || 'Quét xong.' });
            await autoEnqueue(url);
          } else {
            // API đôi khi báo idle sớm khi máy quét chưa kịp ghi kết quả — hỏi lại đúng 1 lần
            setScanState({ kind: 'busy', text: 'Chưa thấy bình luận nào, hỏi lại sau 15s…' });
            await new Promise((resolve) => setTimeout(resolve, 15000));
            try {
              const again = await fetch('/api/comment-leads/fetch', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ post_url: url })
              });
              const againJson = await again.json();
              if (againJson.success && againJson.state === 'idle' && Number(againJson.total) > 0) {
                setScanState({ kind: 'ok', text: againJson.message || 'Quét xong.' });
                await autoEnqueue(url);
              } else {
                setScanState({ kind: 'err', text: 'API không trả về bình luận nào cho bài này (bài reel/video đôi khi không quét được user).' });
                setNotice({ kind: 'err', text: 'Không lấy được user từ API — thử quét lại hoặc dán link bài chuẩn (trạng thái bài viết).' });
              }
            } catch (_) {
              setNotice({ kind: 'err', text: 'Không hỏi lại được kết quả quét.' });
            }
          }
        } else if (json.state === 'error') {
          clearInterval(pollTimerRef.current);
          pollTimerRef.current = null;
          setScanState({ kind: 'err', text: json.message || 'Bài quét lỗi — cần quét lại.' });
          setBusy(false);
        } else {
          setScanState({ kind: 'busy', text: json.message || 'Đang quét bình luận…' });
        }
      } catch (_) { /* giữ vòng poll, lần sau thử lại */ }
    }, 8000);
  }, [autoEnqueue]);

  const runScan = useCallback(async (url) => {
    if (!url || busy) return;
    setBusy(true);
    setNotice(null);
    setScanState({ kind: 'busy', text: 'Đang gửi yêu cầu quét…' });
    setSelectedPostUrl(url);
    try {
      const res = await fetch('/api/comment-leads/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ post_url: url })
      });
      const json = await res.json();
      if (!json.success) {
        setScanState({ kind: 'err', text: json.error || 'Quét thất bại.' });
        setBusy(false);
        return;
      }
      setScanState({ kind: 'busy', text: json.message || 'Đã tiếp nhận yêu cầu quét.' });
      startPolling(url);
    } catch (err) {
      setScanState({ kind: 'err', text: err.message });
      setBusy(false);
    }
  }, [busy, startPolling]);

  const selectPost = (url) => {
    setSelectedPostUrl(url);
    setStatusTab('all');
    setSearchQuery('');
    setSelectedLeadIds(new Set());
  };

  const handleEnqueue = async () => {
    if (enqueuing) return;
    const ids = [...selectedLeadIds];
    if (!ids.length && !selectedPostUrl) {
      setNotice({ kind: 'err', text: 'Chưa chọn bài viết hoặc khách nào.' });
      return;
    }
    setEnqueuing(true);
    setNotice(null);
    await autoEnqueue(ids.length ? null : selectedPostUrl, ids.length ? ids : null);
    setEnqueuing(false);
  };

  const handleRetry = async (lead) => {
    if (enqueuing) return;
    setEnqueuing(true);
    setNotice(null);
    await autoEnqueue(null, [String(lead.id)]);
    setEnqueuing(false);
  };

  const handleDeleteLead = async (lead) => {
    const label = lead.author_name || lead.author_uid;
    if (!window.confirm(`Xóa khách "${label}" khỏi danh sách bình luận?`)) return;
    try {
      const res = await fetch(`/api/comment-leads/leads/${lead.id}`, { method: 'DELETE' });
      const json = await res.json();
      if (!json.success) {
        setNotice({ kind: 'err', text: json.error || 'Không xóa được khách.' });
        return;
      }
      setSelectedLeadIds((current) => {
        const next = new Set(current);
        next.delete(String(lead.id));
        return next;
      });
      setNotice({ kind: 'ok', text: 'Đã xóa khách khỏi danh sách.' });
      loadLeads();
    } catch (err) {
      setNotice({ kind: 'err', text: err.message });
    }
  };

  const handleDeletePost = async (post) => {
    if (!window.confirm('Xóa bài viết này khỏi danh sách? Toàn bộ khách của bài (trừ khách đang chờ gửi) sẽ bị gỡ — quét lại bài sẽ lấy lại khách bình luận.')) return;
    try {
      const res = await fetch('/api/comment-leads/posts?url=' + encodeURIComponent(post.post_url), { method: 'DELETE' });
      const json = await res.json();
      if (!json.success) {
        setNotice({ kind: 'err', text: json.error || 'Không xóa được bài.' });
        return;
      }
      setNotice({ kind: 'ok', text: json.kept_queued > 0 ? `Đã xóa bài (${json.deleted} khách), giữ ${json.kept_queued} khách đang chờ gửi.` : `Đã xóa bài và ${json.deleted} khách.` });
      if (selectedPostUrl === post.post_url) setSelectedPostUrl('');
      loadLeads();
    } catch (err) {
      setNotice({ kind: 'err', text: err.message });
    }
  };

  const handleExport = async () => {
    try {
      const params = selectedPostUrl ? `?url=${encodeURIComponent(selectedPostUrl)}` : '';
      const res = await fetch('/api/comment-leads/export' + params);
      if (!res.ok) {
        let message = 'Xuất CSV thất bại.';
        try { message = (await res.json()).error || message; } catch (_) { /* giữ message mặc định */ }
        setNotice({ kind: 'err', text: message });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `khach-binh-luan${selectedPostUrl ? '' : '-tat-ca'}-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setNotice({ kind: 'err', text: err.message });
    }
  };

  const selectedPost = (data.posts || []).find((p) => p.post_url === selectedPostUrl) || null;
  const postLeads = useMemo(
    () => (selectedPostUrl ? (data.leads || []).filter((l) => l.post_url === selectedPostUrl) : []),
    [data.leads, selectedPostUrl]
  );
  const counts = useMemo(() => {
    const base = { all: postLeads.length, new: 0, queued: 0, sent: 0, failed: 0, replied: 0 };
    for (const lead of postLeads) {
      if (base[lead.status] !== undefined) base[lead.status] += 1;
    }
    return base;
  }, [postLeads]);
  const filteredLeads = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return postLeads.filter((lead) => {
      if (statusTab !== 'all' && lead.status !== statusTab) return false;
      if (!q) return true;
      return String(lead.author_name || '').toLowerCase().includes(q) || String(lead.author_uid || '').includes(q);
    });
  }, [postLeads, statusTab, searchQuery]);
  const selectableLeads = useMemo(() => filteredLeads.filter((l) => l.status === 'new' || l.status === 'failed'), [filteredLeads]);
  const allSelectableChecked = selectableLeads.length > 0 && selectableLeads.every((l) => selectedLeadIds.has(String(l.id)));

  const toggleLead = (lead) => {
    const id = String(lead.id);
    setSelectedLeadIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllSelectable = () => {
    setSelectedLeadIds((current) => {
      const next = new Set(current);
      for (const lead of selectableLeads) {
        if (allSelectableChecked) next.delete(String(lead.id));
        else next.add(String(lead.id));
      }
      return next;
    });
  };

  const posts = data.posts || [];

  return (
    <main className="comment-leads-page h-full min-h-0 flex flex-col bg-[var(--color-bg-app)] text-[var(--color-text-primary)]">
      <header className="flex items-center gap-3 px-5 py-3 border-b border-[var(--color-border)] bg-[var(--color-bg-panel)] shrink-0">
        <span className="grid h-10 w-10 place-items-center rounded-xl bg-[var(--color-accent-subtle)] text-[var(--color-accent)] shrink-0">
          <ScanSearch size={20} strokeWidth={1.75} />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="text-sm font-bold truncate">Khách bình luận bài viết</h1>
          <p className="text-[11px] text-[var(--color-text-muted)] truncate">Dán link bài Facebook → quét người bình luận → tự nhắn tin lần đầu, dò trả lời 24/7.</p>
        </div>
        {canExport && (
          <button
            type="button"
            onClick={handleExport}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[var(--color-border)] text-xs font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] transition-colors shrink-0 cursor-pointer"
          >
            <Download size={14} />
            Xuất CSV
          </button>
        )}
      </header>

      {config && config.success && !config.configured && (
        <div className="px-5 py-2 bg-[var(--color-warning-subtle)] text-[var(--color-note-text)] text-[11px] flex items-center gap-2 border-b border-[var(--color-border)] shrink-0">
          <AlertCircle size={13} className="shrink-0" />
          Chưa cấu hình API key Viet Seeding — vào Quản lý → Nhập từ Viet Seeding để lưu key rồi quay lại.
        </div>
      )}

      <div className="flex-1 min-h-0 grid grid-cols-[320px_minmax(0,1fr)] clp-columns">
        {/* Cột trái: quét bài mới + danh sách bài đã quét */}
        <section className="min-h-0 flex flex-col border-r border-[var(--color-border)] bg-[var(--color-bg-panel)] clp-left">
          <div className="p-3 space-y-2 border-b border-[var(--color-border)] shrink-0">
            <label className="text-[10px] font-semibold text-[var(--color-text-muted)] uppercase tracking-wider">Link bài viết mới</label>
            <div className="flex gap-1.5">
              <input
                type="text"
                value={scanUrl}
                onChange={(e) => setScanUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') runScan(scanUrl.trim()); }}
                placeholder="https://facebook.com/.../posts/..."
                className="flex-1 min-w-0 px-2.5 py-1.5 bg-[var(--color-bg-surface)] border border-[var(--color-border)] rounded-lg text-xs text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-accent)]"
              />
              <button
                type="button"
                onClick={() => runScan(scanUrl.trim())}
                disabled={busy || !scanUrl.trim()}
                className="px-2.5 py-1.5 rounded-lg text-xs font-bold bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-[var(--color-text-on-accent)] disabled:opacity-40 flex items-center gap-1 shrink-0 transition-colors cursor-pointer"
              >
                {busy ? <RefreshCw size={13} className="animate-spin" /> : <ScanSearch size={13} />}
                Quét
              </button>
            </div>
            {scanState && (
              <p className={'text-[11px] flex items-start gap-1.5 ' + (scanState.kind === 'ok' ? 'text-[var(--color-success)]' : scanState.kind === 'err' ? 'text-[var(--color-danger)]' : 'text-[var(--color-accent)]')}>
                {scanState.kind === 'ok' ? <CheckCircle2 size={12} className="mt-0.5 shrink-0" /> : scanState.kind === 'err' ? <AlertCircle size={12} className="mt-0.5 shrink-0" /> : <RefreshCw size={12} className="animate-spin mt-0.5 shrink-0" />}
                {scanState.text}
              </p>
            )}
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-1.5">
            {posts.length === 0 ? (
              <p className="text-[11px] text-[var(--color-text-muted)] text-center py-6 px-2">Chưa có bài nào. Dán link bài viết rồi bấm Quét.</p>
            ) : posts.map((post) => {
              const isActive = post.post_url === selectedPostUrl;
              return (
                <div
                  key={post.post_url}
                  role="button"
                  tabIndex={0}
                  onClick={() => selectPost(post.post_url)}
                  onKeyDown={(e) => { if (e.key === 'Enter') selectPost(post.post_url); }}
                  className={'rounded-lg border p-2.5 cursor-pointer transition-colors ' + (isActive ? 'border-[var(--color-accent)] bg-[var(--color-accent-subtle)]' : 'border-[var(--color-border)] hover:bg-[var(--color-bg-hover)]')}
                >
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-semibold text-[var(--color-text-primary)] truncate flex-1" title={post.post_url}>{shortUrl(post.post_url)}</p>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        title="Quét lại bài này"
                        onClick={(e) => { e.stopPropagation(); runScan(post.post_url); }}
                        className="p-1 rounded hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] hover:text-[var(--color-accent)] cursor-pointer disabled:opacity-40"
                        disabled={busy}
                      >
                        <RotateCcw size={12} />
                      </button>
                      <button
                        type="button"
                        title="Xóa bài khỏi danh sách"
                        onClick={(e) => { e.stopPropagation(); handleDeletePost(post); }}
                        className="p-1 rounded hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] hover:text-[var(--color-danger)] cursor-pointer"
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  </div>
                  <p className="text-[10px] text-[var(--color-text-muted)] mt-0.5">{post.total} khách · hoạt động {formatDbTime(post.last_activity)}</p>
                  <div className="flex gap-1 flex-wrap mt-1.5">
                    {post.total_new > 0 && <StatusChip status="new" count={post.total_new} />}
                    {post.total_queued > 0 && <StatusChip status="queued" count={post.total_queued} />}
                    {post.total_sent > 0 && <StatusChip status="sent" count={post.total_sent} />}
                    {post.total_failed > 0 && <StatusChip status="failed" count={post.total_failed} />}
                    {post.total_replied > 0 && <StatusChip status="replied" count={post.total_replied} />}
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* Cột phải: khách của bài đang chọn */}
        <section className="min-h-0 flex flex-col">
          {!selectedPost ? (
            <div className="flex-1 grid place-items-center text-center px-6">
              <div>
                <ScanSearch size={36} className="mx-auto text-[var(--color-text-muted)]" strokeWidth={1.5} />
                <p className="mt-3 text-sm font-semibold text-[var(--color-text-secondary)]">Chưa chọn bài viết nào</p>
                <p className="mt-1 text-xs text-[var(--color-text-muted)]">Dán link bài viết ở cột trái rồi bấm Quét để lấy khách bình luận.</p>
              </div>
            </div>
          ) : (
            <>
              <div className="px-4 py-2.5 border-b border-[var(--color-border)] bg-[var(--color-bg-panel)] shrink-0">
                <p className="text-xs font-semibold text-[var(--color-text-primary)] truncate" title={selectedPost.post_url}>{selectedPost.post_url}</p>
                <p className="text-[10px] text-[var(--color-text-muted)] mt-0.5">
                  {selectedPost.total} khách — mới {selectedPost.total_new}, chờ gửi {selectedPost.total_queued}, đã gửi {selectedPost.total_sent}, lỗi {selectedPost.total_failed}, đã trả lời {selectedPost.total_replied}
                </p>
              </div>

              <div className="px-4 py-3 border-b border-[var(--color-border)] shrink-0 space-y-2">
                <div className="grid gap-3 sm:grid-cols-[minmax(0,220px)_minmax(0,1fr)]">
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-semibold text-[var(--color-text-muted)] uppercase tracking-wider">Tài khoản gửi</label>
                    <select
                      value={accountId}
                      onChange={(e) => setAccountId(e.target.value)}
                      className="w-full px-2.5 py-1.5 bg-[var(--color-bg-surface)] border border-[var(--color-border)] rounded-lg text-xs text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-accent)]"
                    >
                      <option value="">— Tự chọn tài khoản đang chạy —</option>
                      {(accounts || []).filter((a) => a && a.id).map((a) => (
                        <option key={a.id} value={a.id}>{a.name || a.id}{a.is_extension_connected ? '' : ' (Chrome chưa chạy)'}</option>
                      ))}
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <label className="text-[10px] font-semibold text-[var(--color-text-muted)] uppercase tracking-wider">Nội dung tin nhắn (dùng {'{ten}'} để chèn tên khách)</label>
                    <textarea
                      value={content}
                      onChange={(e) => setContent(e.target.value)}
                      rows={2}
                      placeholder="Dùng {ten} để tự điền tên khách bình luận"
                      className="w-full px-2.5 py-1.5 bg-[var(--color-bg-surface)] border border-[var(--color-border)] rounded-lg text-xs text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-accent)] resize-none"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleEnqueue}
                    disabled={enqueuing}
                    className="px-3 py-2 rounded-lg text-xs font-bold bg-[var(--color-success)] hover:opacity-90 text-[var(--color-text-on-accent)] disabled:opacity-40 flex items-center gap-1.5 transition-opacity cursor-pointer"
                  >
                    {enqueuing ? <RefreshCw size={13} className="animate-spin" /> : <Send size={13} />}
                    <span>{selectedLeadIds.size > 0 ? `Đưa ${selectedLeadIds.size} khách đã chọn vào hàng chờ` : 'Đưa khách mới vào hàng chờ'}</span>
                  </button>
                  <p className="text-[10px] text-[var(--color-text-muted)]">Quét xong cũng tự đưa khách chưa có tin vào hàng chờ với nội dung này.</p>
                </div>
              </div>

              {notice && (
                <p className={'px-4 py-1.5 text-[11px] flex items-center gap-1.5 border-b border-[var(--color-border)] shrink-0 ' + (notice.kind === 'ok' ? 'text-[var(--color-success)]' : 'text-[var(--color-danger)]')}>
                  {notice.kind === 'ok' ? <CheckCircle2 size={12} className="shrink-0" /> : <AlertCircle size={12} className="shrink-0" />}
                  {notice.text}
                </p>
              )}

              <div className="px-4 py-2 border-b border-[var(--color-border)] shrink-0 flex items-center gap-2 flex-wrap">
                {TAB_DEFS.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStatusTab(tab.id)}
                    className={'px-2.5 py-1 rounded-full text-[11px] font-semibold transition-colors cursor-pointer ' + (statusTab === tab.id ? 'bg-[var(--color-accent)] text-[var(--color-text-on-accent)]' : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]')}
                  >
                    {tab.label} <span className="opacity-70">{counts[tab.id] ?? 0}</span>
                  </button>
                ))}
                <div className="relative ml-auto">
                  <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Tìm tên / UID"
                    className="w-40 pl-7 pr-2 py-1 bg-[var(--color-bg-surface)] border border-[var(--color-border)] rounded-full text-[11px] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-accent)]"
                  />
                </div>
              </div>

              <div className="flex-1 min-h-0 overflow-y-auto">
                {filteredLeads.length === 0 ? (
                  <p className="text-[11px] text-[var(--color-text-muted)] text-center py-8 px-4">
                    {postLeads.length === 0 ? 'Bài này chưa có khách nào — bấm Quét lại để cập nhật.' : 'Không có khách nào khớp bộ lọc.'}
                  </p>
                ) : (
                  <div>
                    <div className="grid grid-cols-[32px_minmax(0,1.2fr)_100px_minmax(0,1.4fr)_100px_auto] items-center gap-2 px-3 py-1.5 border-b border-[var(--color-border)] bg-[var(--color-bg-panel)] sticky top-0 z-[1]">
                      <input
                        type="checkbox"
                        checked={allSelectableChecked}
                        onChange={toggleAllSelectable}
                        disabled={selectableLeads.length === 0}
                        title="Chọn tất cả khách chờ đưa vào / lỗi"
                        className="cursor-pointer disabled:opacity-30"
                      />
                      <span className="text-[10px] font-semibold text-[var(--color-text-muted)] uppercase tracking-wider">Khách</span>
                      <span className="text-[10px] font-semibold text-[var(--color-text-muted)] uppercase tracking-wider">Trạng thái</span>
                      <span className="text-[10px] font-semibold text-[var(--color-text-muted)] uppercase tracking-wider">Tin nhắn / Lỗi</span>
                      <span className="text-[10px] font-semibold text-[var(--color-text-muted)] uppercase tracking-wider">Thời gian</span>
                      <span />
                    </div>
                    {filteredLeads.map((lead) => (
                      <div key={lead.id} className="grid grid-cols-[32px_minmax(0,1.2fr)_100px_minmax(0,1.4fr)_100px_auto] items-center gap-2 px-3 py-2 border-b border-[var(--color-row-border)] hover:bg-[var(--color-bg-hover)]">
                        <input
                          type="checkbox"
                          checked={selectedLeadIds.has(String(lead.id))}
                          onChange={() => toggleLead(lead)}
                          disabled={lead.status !== 'new' && lead.status !== 'failed'}
                          title={lead.status === 'new' || lead.status === 'failed' ? 'Chọn để đưa vào hàng chờ' : 'Chỉ khách chờ đưa vào / lỗi chọn được'}
                          className="cursor-pointer disabled:opacity-20"
                        />
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-[var(--color-text-primary)] truncate">{lead.author_name || 'Khách ẩn danh'}</p>
                          <p className="text-[10px] text-[var(--color-text-muted)] truncate">{/^\d+$/.test(String(lead.author_uid || '')) ? `UID ${lead.author_uid}` : `@${lead.author_uid}`}</p>
                        </div>
                        <div><StatusBadge status={lead.status} /></div>
                        <div className="min-w-0">
                          {lead.status === 'failed' && lead.error ? (
                            <p className="text-[10px] text-[var(--color-danger)] truncate" title={lead.error}>{lead.error}</p>
                          ) : (
                            <p className="text-[10px] text-[var(--color-text-muted)] truncate" title={lead.message_content || ''}>{lead.message_content || '—'}</p>
                          )}
                        </div>
                        <p className="text-[10px] text-[var(--color-text-muted)] whitespace-nowrap">{formatDbTime(lead.replied_at || lead.sent_at || lead.queued_at || lead.created_at)}</p>
                        <div className="flex items-center gap-1 justify-end">
                          {lead.thread_id && onOpenThread && (
                            <button
                              type="button"
                              onClick={() => onOpenThread(lead.thread_id)}
                              className="text-[10px] font-semibold text-[var(--color-accent)] hover:underline shrink-0 cursor-pointer"
                            >
                              Mở hội thoại
                            </button>
                          )}
                          {lead.status === 'failed' && (
                            <button
                              type="button"
                              onClick={() => handleRetry(lead)}
                              disabled={enqueuing}
                              title="Gửi lại tin cho khách này"
                              className="p-1 rounded hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] hover:text-[var(--color-success)] disabled:opacity-40 cursor-pointer"
                            >
                              <RotateCcw size={13} />
                            </button>
                          )}
                          {lead.status !== 'queued' && (
                            <button
                              type="button"
                              onClick={() => handleDeleteLead(lead)}
                              title="Xóa khách khỏi danh sách"
                              className="p-1 rounded hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)] hover:text-[var(--color-danger)] cursor-pointer"
                            >
                              <Trash2 size={13} />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {/* Toast thông báo khách trả lời (realtime) */}
      {toasts.length > 0 && (
        <div className="fixed bottom-4 right-4 z-[60] space-y-2 pointer-events-none">
          {toasts.map((toast) => (
            <div key={toast.id} className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-[var(--color-success)] text-[var(--color-text-on-accent)] shadow-lg text-xs font-semibold">
              <CheckCircle2 size={14} className="shrink-0" />
              {toast.text}
            </div>
          ))}
        </div>
      )}
    </main>
  );
}
