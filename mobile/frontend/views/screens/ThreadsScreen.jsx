import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiJson } from '../../services/api.js';
import { pageColor } from '../../utils/pageColor.js';
import { fmtRelative } from '../../utils/time.js';
import FilterSheet, { EMPTY_FILTERS, countActiveFilters } from '../components/FilterSheet.jsx';

const PAGE_FILTER_KEY = 'ec_page_filter';
const FILTERS_KEY = 'ec_thread_filters';
const SOURCE_TAB_KEY = 'ec_source_tab';
const PAGE_SIZE = 50;

function ConnectionDot({ connected }) {
  return (
    <span
      title={connected ? 'Đã kết nối máy trực' : 'Mất kết nối máy chủ'}
      className={`inline-block h-2 w-2 rounded-full ${connected ? 'bg-emerald-500' : 'bg-red-500'}`}
    />
  );
}

function PinIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0 text-amber-500">
      <path d="M12 17v5" />
      <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1z" />
    </svg>
  );
}

function HeaderIconBtn({ label, badge, onClick, disabled, children }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className="relative rounded-full p-2 text-slate-500 disabled:opacity-40 active:bg-slate-100"
    >
      {children}
      {badge ? (
        <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-sky-600 px-1 text-[10px] font-bold text-white">
          {badge}
        </span>
      ) : null}
    </button>
  );
}

function SyncIcon({ spinning }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={spinning ? 'animate-spin' : ''}>
      <path d="M21 12a9 9 0 1 1-2.97-6.7" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

function FilterIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

function FilterChip({ label, count, dot, active, onClick }) {
  const zero = count === 0;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium ${
        active
          ? 'bg-sky-600 text-white'
          : zero
            ? 'border border-slate-200 bg-slate-50 text-slate-400'
            : 'border border-slate-200 bg-white text-slate-600'
      }`}
    >
      {dot ? <span className="h-2 w-2 rounded-full" style={{ backgroundColor: dot }} /> : null}
      <span className="max-w-[140px] truncate">{label}</span>
      {count != null ? (
        <span className={active ? 'text-sky-100' : zero ? 'text-slate-300' : 'text-slate-400'}>{count}</span>
      ) : null}
    </button>
  );
}

function SourceTab({ label, active, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full px-3 py-1.5 text-xs font-medium ${
        active ? 'bg-sky-600 text-white' : 'border border-slate-200 bg-white text-slate-600'
      }`}
    >
      {label}
    </button>
  );
}

function ThreadRow({ thread, showPage, onOpen }) {
  return (
    <button
      type="button"
      data-tid={thread.id}
      onClick={() => onOpen(thread)}
      className="flex w-full items-center gap-3 border-b border-slate-100 bg-white px-4 py-3 text-left active:bg-slate-50"
    >
      <div className="relative flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full bg-slate-200 text-sm font-semibold text-slate-600">
        {(thread.name || '?').slice(0, 1).toUpperCase()}
        {thread.avatar ? (
          <img
            src={thread.avatar}
            alt=""
            referrerPolicy="no-referrer"
            onError={(e) => { e.currentTarget.style.display = 'none'; }}
            className="absolute inset-0 h-full w-full object-cover"
          />
        ) : null}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className={`truncate text-[15px] ${thread.unread ? 'font-bold text-slate-900' : 'font-medium text-slate-800'}`}>
            {thread.name}
          </span>
          {thread.pinned ? <PinIcon /> : null}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5">
          {showPage && thread.pageName ? (
            <span className="flex shrink-0 items-center gap-1 text-[11px] text-slate-400">
              <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: pageColor(thread.pageId) }} />
              <span className="max-w-[96px] truncate">{thread.pageName}</span>
            </span>
          ) : showPage && !thread.pageName && thread.sourceType === 'personal_messenger' ? (
            <span className="shrink-0 text-[11px] text-slate-400">Cá nhân</span>
          ) : null}
          <span className={`truncate text-[13px] ${thread.unread ? 'font-medium text-slate-600' : 'text-slate-500'}`}>
            {thread.preview || '—'}
          </span>
        </div>
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1.5">
        <span className="text-[11px] text-slate-400">{fmtRelative(thread.ts)}</span>
        <div className="flex items-center gap-1.5">
          {thread.statusColor ? (
            <span className="h-2 w-2 rounded-full" style={{ backgroundColor: thread.statusColor }} title={thread.statusName || ''} />
          ) : null}
          {thread.unread ? <span className="h-2.5 w-2.5 rounded-full bg-sky-500" /> : null}
        </div>
      </div>
    </button>
  );
}

function loadStoredFilters() {
  try {
    const raw = localStorage.getItem(FILTERS_KEY);
    if (!raw) return { ...EMPTY_FILTERS };
    return { ...EMPTY_FILTERS, ...(JSON.parse(raw) || {}) };
  } catch {
    return { ...EMPTY_FILTERS };
  }
}

export default function ThreadsScreen({ connected, lastEvent, onOpenThread, onOpenSettings }) {
  const [threads, setThreads] = useState([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [fullLoading, setFullLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [filters, setFilters] = useState(loadStoredFilters);
  const [filterOpen, setFilterOpen] = useState(false);
  const [leadStatuses, setLeadStatuses] = useState([]);
  const [pageFilter, setPageFilter] = useState(() => {
    try {
      return localStorage.getItem(PAGE_FILTER_KEY) || 'ALL';
    } catch {
      return 'ALL';
    }
  });
  const [pageCatalog, setPageCatalog] = useState([]);
  const [accounts, setAccounts] = useState([]);
  const [syncState, setSyncState] = useState({ running: false, label: '', message: '', kind: '', syncId: null });
  const [sourceTab, setSourceTab] = useState(() => {
    try {
      const v = localStorage.getItem(SOURCE_TAB_KEY);
      return v === 'personal' || v === 'all' ? v : 'page';
    } catch {
      return 'page';
    }
  });

  const chipsRef = useRef(null);
  const dragRef = useRef({ active: false, startX: 0, startScroll: 0, moved: false, pointerId: null });
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const reloadTimer = useRef(null);
  const sentinelRef = useRef(null);
  const loadingMoreRef = useRef(false);
  const fullLoadingRef = useRef(false);
  const syncCancelRef = useRef(false);
  const mountedRef = useRef(true);

  const threadsRef = useRef([]);
  const hasMoreRef = useRef(false);
  threadsRef.current = threads;
  hasMoreRef.current = hasMore;
  const sourceTabRef = useRef(sourceTab);
  sourceTabRef.current = sourceTab;

  const applyPageFilter = useCallback((id) => {
    setPageFilter(id);
    try {
      localStorage.setItem(PAGE_FILTER_KEY, id);
    } catch {
      /* chế độ riêng tư: bỏ qua */
    }
  }, []);

  const applySourceTab = useCallback((tab) => {
    // Gán ref ngay tại đây — fetchRows đọc ref nên vẫn thấy tab mới dù reload chạy
    // trước khi React kịp render lại.
    sourceTabRef.current = tab;
    setSourceTab(tab);
    try {
      localStorage.setItem(SOURCE_TAB_KEY, tab);
    } catch {
      /* chế độ riêng tư: bỏ qua */
    }
    reloadRef.current();
  }, []);

  const applyFilters = useCallback((next) => {
    setFilters(next);
    try {
      localStorage.setItem(FILTERS_KEY, JSON.stringify(next));
    } catch {
      /* bỏ qua */
    }
    // Tắt lọc xong quay về phân trang 50 dòng — đừng giữ cả list đã loadAll (nặng DOM)
    if (countActiveFilters(next) === 0 && !fullLoadingRef.current
      && threadsRef.current.length > PAGE_SIZE) {
      reloadRef.current();
    }
  }, []);

  const mapRow = useCallback((row) => ({
    id: row.id,
    name: row.nickname || row.contact_name || (row.source_type === 'page_messenger' ? 'Khách Page' : 'Liên hệ'),
    preview: row.last_message || '',
    ts: Number(row.last_msg_ts) || Date.parse(String(row.last_activity || '').replace(' ', 'T')) || 0,
    unread: Boolean(Number(row.is_unread) || Number(row.unread_manual)),
    pinned: Boolean(Number(row.pinned)),
    avatar: row.avatar_url || null,
    pageName: row.source_name || null,
    pageId: row.source_external_id || null,
    sourceType: row.source_type || null,
    accountId: row.account_id ?? null,
    statusId: row.status_id ?? null,
    statusName: row.status_name || null,
    statusColor: row.status_color || null,
    phone: row.phone || '',
    tags: row.tags || ''
  }), []);

  const fetchRows = useCallback(async (offset) => {
    const tab = sourceTabRef.current;
    const src = tab === 'page' ? 'page_messenger' : tab === 'personal' ? 'personal_messenger' : 'all';
    const data = await apiJson(`/api/threads?tab=ALL&source=${src}&limit=${PAGE_SIZE}&offset=${offset}`);
    const arr = Array.isArray(data) ? data : (Array.isArray(data?.threads) ? data.threads : []);
    const t = Array.isArray(data) ? arr.length : (Number(data?.total) || arr.length);
    const more = Array.isArray(data) ? false : Boolean(data?.hasMore);
    const rows = (tab === 'page' ? arr.filter((r) => r?.source_type === 'page_messenger') : arr).map(mapRow);
    return { rows, total: t, hasMore: more };
  }, [mapRow]);

  const reload = useCallback(async () => {
    try {
      const { rows, total: t, hasMore: more } = await fetchRows(0);
      if (!mountedRef.current) return;
      setThreads(rows);
      setTotal(t);
      setHasMore(more);
      setError('');
    } catch (err) {
      if (err.code !== 'AUTH_EXPIRED') setError(err.message || 'Không thể tải hội thoại.');
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [fetchRows]);

  const loadMore = useCallback(async () => {
    if (loadingMoreRef.current || fullLoadingRef.current || !hasMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const { rows, total: t, hasMore: more } = await fetchRows(threadsRef.current.length);
      if (!mountedRef.current) return;
      setThreads((prev) => [...prev, ...rows]);
      setTotal(t);
      setHasMore(more);
    } catch {
      /* kéo lại sẽ thử tiếp */
    } finally {
      loadingMoreRef.current = false;
      if (mountedRef.current) setLoadingMore(false);
    }
  }, [fetchRows]);

  // Khi đang lọc/tìm kiếm: chỉ 50 dòng tải trước là KHÔNG đủ (kết quả có thể
  // nằm sâu trong list) — tự tải nốt các trang còn lại rồi mới lọc client-side.
  const loadAll = useCallback(async (replace) => {
    if (fullLoadingRef.current) return;
    fullLoadingRef.current = true;
    setFullLoading(true);
    try {
      let acc = replace ? [] : [...threadsRef.current];
      let off = replace ? 0 : acc.length;
      for (;;) {
        const { rows, total: t, hasMore: more } = await fetchRows(off);
        if (!mountedRef.current) return;
        acc = [...acc, ...rows];
        off += rows.length;
        setThreads(acc);
        setTotal(t);
        setHasMore(more);
        if (!more || rows.length === 0 || off >= t) break;
      }
    } catch (err) {
      if (err.code !== 'AUTH_EXPIRED') setError(err.message || 'Không thể tải hội thoại.');
    } finally {
      fullLoadingRef.current = false;
      if (mountedRef.current) setFullLoading(false);
    }
  }, [fetchRows]);

  const reloadRef = useRef(reload);
  reloadRef.current = reload;

  // Cập nhật ngầm khi đang cuộn sâu: nạp trang đầu (đúng thứ tự server mới nhất),
  // GHÉP vào list đã tải và giữ nguyên vị trí cuộn bằng mốc hàng đầu tiên nhìn thấy.
  const captureAnchor = () => {
    for (const el of document.querySelectorAll('[data-tid]')) {
      if (el.getBoundingClientRect().top >= 140) {
        return { id: el.getAttribute('data-tid'), top: el.getBoundingClientRect().top };
      }
    }
    return null;
  };
  const restoreAnchor = (anchor) => {
    if (!anchor) return;
    const el = document.querySelector(`[data-tid="${CSS.escape(String(anchor.id))}"]`);
    if (!el) return;
    const delta = el.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 2) window.scrollTo(0, window.scrollY + delta);
  };

  const mergePage1 = useCallback(async () => {
    try {
      const anchor = captureAnchor();
      const { rows, total: t, hasMore: more } = await fetchRows(0);
      if (!mountedRef.current) return;
      const prevLen = threadsRef.current.length;
      const prevIds = new Set(threadsRef.current.map((x) => String(x.id)));
      const fresh = rows.filter((r) => !prevIds.has(String(r.id))).length;
      setThreads((prev) => {
        const ids = new Set(rows.map((r) => String(r.id)));
        return [...rows, ...prev.filter((x) => !ids.has(String(x.id)))];
      });
      setTotal(t);
      // Chỉ còn tải tiếp khi list chưa phủ hết total — tránh kích hoạt loadAll rỗng
      setHasMore(more && prevLen + fresh < t);
      requestAnimationFrame(() => restoreAnchor(anchor));
    } catch {
      /* event kế tiếp sẽ thử lại */
    }
  }, [fetchRows]);

  const mergePage1Ref = useRef(mergePage1);
  mergePage1Ref.current = mergePage1;

  const needsFull = query.trim() !== '' || countActiveFilters(filters) > 0
    || (sourceTab === 'page' && pageFilter !== 'ALL' && pageCatalog.some((p) => p.id === pageFilter));

  useEffect(() => {
    mountedRef.current = true;
    reload();
    return () => { mountedRef.current = false; };
  }, [reload]);

  useEffect(() => {
    if (needsFull && hasMore && !fullLoading) loadAll(false);
  }, [needsFull, hasMore, fullLoading, query, filters, loadAll]);

  useEffect(() => {
    if (!lastEvent) return;
    if (!['THREAD_LIST_UPDATED', 'NEW_MESSAGE', 'CONTACT_UPDATED', 'THREAD_MESSAGES_UPDATED', 'THREAD_UNREAD_CHANGED'].includes(lastEvent.event)) return;
    if (fullLoadingRef.current) return;
    clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => {
      // Danh sách nhỏ → nạp lại trang đầu; danh sách lớn → hợp nhất trang 1 giữ vị trí cuộn.
      // Khi đang lọc mà chưa tải đủ, effect needsFull sẽ tự nối tiếp loadAll (hasMore bật lại).
      if (threadsRef.current.length <= PAGE_SIZE) {
        reloadRef.current();
      } else {
        mergePage1Ref.current();
      }
    }, 800);
    return () => clearTimeout(reloadTimer.current);
  }, [lastEvent]);

  const refreshCatalog = useCallback(async () => {
    try {
      const accs = await apiJson('/api/accounts');
      const list = Array.isArray(accs) ? accs : [];
      if (mountedRef.current) setAccounts(list);
      const lists = await Promise.all(
        list.map(async (acc) => {
          try {
            const data = await apiJson(`/api/page-api/accounts/${encodeURIComponent(acc.id)}/pages`);
            return (Array.isArray(data?.pages) ? data.pages : []).map((p) => ({
              id: String(p.page_id),
              name: p.name || 'Page'
            }));
          } catch {
            return [];
          }
        })
      );
      if (mountedRef.current) setPageCatalog(lists.flat());
    } catch {
      if (mountedRef.current) setPageCatalog([]);
    }
  }, []);

  useEffect(() => {
    refreshCatalog();
  }, [refreshCatalog]);

  useEffect(() => {
    let cancelled = false;
    apiJson('/api/lead-statuses')
      .then((d) => { if (!cancelled) setLeadStatuses(Array.isArray(d) ? d : []); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // ── Đồng bộ token page: chạy tuần tự từng tài khoản qua Chrome trên máy PC ──
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const startSyncAll = useCallback(async () => {
    if (syncState.running) return;
    if (!accounts.length) {
      setSyncState({ running: false, label: '', message: 'Không có tài khoản Facebook nào để đồng bộ.', kind: 'error', syncId: null });
      return;
    }
    syncCancelRef.current = false;
    setSyncState({ running: true, label: 'Chuẩn bị đồng bộ…', message: '', kind: '', syncId: null });
    let ok = 0;
    let fail = 0;
    const failedNames = [];
    for (let i = 0; i < accounts.length; i += 1) {
      const acc = accounts[i];
      if (syncCancelRef.current) break;
      const accName = acc.name || acc.username || `Tài khoản #${acc.id}`;
      setSyncState((s) => ({ ...s, label: `Đang đồng bộ (${i + 1}/${accounts.length}): ${accName}`, syncId: null }));
      let syncId = null;
      try {
        const r = await apiJson(`/api/page-api/accounts/${encodeURIComponent(acc.id)}/sync-pages`, { method: 'POST' });
        syncId = r?.sync_id || null;
      } catch (err) {
        fail += 1;
        failedNames.push(accName);
        continue;
      }
      if (!syncId) {
        fail += 1;
        failedNames.push(accName);
        continue;
      }
      setSyncState((s) => ({ ...s, syncId }));
      for (;;) {
        if (syncCancelRef.current) {
          try {
            await apiJson('/api/page-api/sync-cancel', { method: 'POST', body: JSON.stringify({ sync_id: syncId }) });
          } catch { /* bỏ qua */ }
          break;
        }
        await sleep(1500);
        try {
          const st = await apiJson(`/api/page-api/sync-status?sync_id=${encodeURIComponent(syncId)}`);
          const job = st?.job;
          if (job && String(job.sync_id) === String(syncId)) {
            setSyncState((s) => ({ ...s, label: `Đang đồng bộ (${i + 1}/${accounts.length}): ${accName} — ${job.message || job.status}` }));
            if (job.status === 'success') { ok += 1; break; }
            if (job.status === 'error') {
              fail += 1;
              failedNames.push(accName);
              break;
            }
          } else if (!st?.active) {
            ok += 1;
            break;
          }
        } catch {
          /* lỗi poll tạm thời — thử tiếp */
        }
      }
    }
    const cancelled = syncCancelRef.current;
    if (mountedRef.current) {
      setSyncState({
        running: false,
        label: '',
        syncId: null,
        kind: cancelled ? 'cancelled' : fail ? 'partial' : 'ok',
        message: cancelled
          ? 'Đã hủy đồng bộ.'
          : `Đồng bộ xong: ${ok}/${accounts.length} tài khoản${fail ? ` — lỗi: ${failedNames.join(', ')}` : ''}.`
      });
    }
    refreshCatalog();
    reload();
  }, [accounts, syncState.running, refreshCatalog, reload]);

  // Tự tắt thông báo kết quả đồng bộ sau 6 giây
  useEffect(() => {
    if (syncState.running || !syncState.message) return;
    const t = setTimeout(() => setSyncState((s) => ({ ...s, message: '', kind: '' })), 6000);
    return () => clearTimeout(t);
  }, [syncState.running, syncState.message]);

  const cancelSync = useCallback(() => {
    syncCancelRef.current = true;
    setSyncState((s) => ({ ...s, label: 'Đang hủy…' }));
  }, []);

  const pageChips = useMemo(() => {
    const byId = new Map();
    // Nền là danh sách page ĐẦY ĐỦ từ desktop — page chưa có hội thoại vẫn hiện chip 0
    for (const p of pageCatalog) {
      if (p.id && !byId.has(p.id)) byId.set(p.id, { id: p.id, name: p.name, count: 0 });
    }
    for (const t of threads) {
      const id = t.pageId ? String(t.pageId) : null;
      if (!id) continue;
      const entry = byId.get(id);
      if (entry) {
        entry.count += 1;
      } else {
        byId.set(id, { id, name: t.pageName || 'Khác', count: 1 });
      }
    }
    return [...byId.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [pageCatalog, threads]);

  const effectiveFilter = pageChips.some((c) => c.id === pageFilter) ? pageFilter : 'ALL';
  const activeFilterCount = countActiveFilters(filters);

  const updateScrollFades = useCallback(() => {
    const el = chipsRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 4);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
  }, []);

  useEffect(() => {
    updateScrollFades();
  }, [updateScrollFades, pageCatalog, threads, sourceTab]);

  useEffect(() => {
    const move = (e) => {
      const drag = dragRef.current;
      if (!drag.active || e.pointerId !== drag.pointerId) return;
      const dx = e.clientX - drag.startX;
      if (Math.abs(dx) > 5) drag.moved = true;
      if (chipsRef.current) chipsRef.current.scrollLeft = drag.startScroll - dx;
    };
    const up = () => {
      dragRef.current.active = false;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);

  const onChipsPointerDown = (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0) return;
    const el = chipsRef.current;
    if (!el) return;
    dragRef.current = { active: true, startX: e.clientX, startScroll: el.scrollLeft, moved: false, pointerId: e.pointerId };
  };

  // Kéo chuột xong không bấm nhầm chip ngay dưới con trỏ
  const onChipsClickCapture = (e) => {
    if (dragRef.current.moved) {
      e.preventDefault();
      e.stopPropagation();
      dragRef.current.moved = false;
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let rows = threads;
    if (sourceTab === 'page' && effectiveFilter !== 'ALL') rows = rows.filter((t) => (t.pageId || 'unknown') === effectiveFilter);
    if (filters.unread) rows = rows.filter((t) => t.unread);
    if (filters.from) {
      const start = new Date(`${filters.from}T00:00:00`).getTime();
      rows = rows.filter((t) => t.ts >= start);
    }
    if (filters.to) {
      const end = new Date(`${filters.to}T23:59:59.999`).getTime();
      rows = rows.filter((t) => t.ts > 0 && t.ts <= end);
    }
    if (filters.statusId) rows = rows.filter((t) => String(t.statusId || '') === String(filters.statusId));
    const tag = String(filters.tag || '').trim().toLowerCase();
    if (tag) rows = rows.filter((t) => String(t.tags || '').toLowerCase().includes(tag));
    if (filters.phone === 'yes') rows = rows.filter((t) => Boolean(t.phone));
    if (filters.phone === 'no') rows = rows.filter((t) => !t.phone);
    if (q) rows = rows.filter((t) => `${t.name} ${t.preview}`.toLowerCase().includes(q));
    return rows;
  }, [threads, query, effectiveFilter, filters, sourceTab]);

  // Infinite scroll: sentinel chạm đáy viewport → tải trang kế tiếp
  const loadMoreRef = useRef(loadMore);
  loadMoreRef.current = loadMore;
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) loadMoreRef.current();
    }, { rootMargin: '400px' });
    io.observe(el);
    return () => io.disconnect();
  }, [filtered.length]);

  return (
    <div className="flex min-h-dvh flex-col bg-white">
      <header className="safe-top sticky top-0 z-10 border-b border-slate-200 bg-white px-4 pb-2">
        <div className="flex items-center justify-between pt-1">
          <div className="flex items-center gap-2">
            <span className="text-lg font-bold text-slate-900">
              Easy<span className="text-sky-600">Chat</span>
            </span>
            <ConnectionDot connected={connected} />
          </div>
          <div className="flex items-center gap-0.5">
            <HeaderIconBtn label="Đồng bộ token page" onClick={startSyncAll} disabled={syncState.running}>
              <SyncIcon spinning={syncState.running} />
            </HeaderIconBtn>
            <HeaderIconBtn label="Bộ lọc" badge={activeFilterCount || null} onClick={() => setFilterOpen(true)}>
              <FilterIcon />
            </HeaderIconBtn>
            <HeaderIconBtn label="Cài đặt" onClick={onOpenSettings}>
              <GearIcon />
            </HeaderIconBtn>
          </div>
        </div>
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Tìm khách hàng hoặc nội dung…"
          className="mt-2 w-full rounded-full border border-transparent bg-slate-100 px-4 py-2 text-sm text-slate-800 outline-none placeholder:text-slate-400 focus:border-sky-500 focus:bg-white"
        />
        {syncState.running ? (
          <div className="mt-2 flex items-center gap-2 rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-700">
            <span className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-sky-600 border-t-transparent" />
            <span className="min-w-0 flex-1 truncate">{syncState.label}</span>
            <span className="shrink-0 text-[10px] text-sky-400">cần máy PC bật</span>
            <button type="button" onClick={cancelSync} className="shrink-0 font-semibold text-red-500">
              Hủy
            </button>
          </div>
        ) : syncState.message ? (
          <div
            className={`mt-2 rounded-lg px-3 py-2 text-xs ${
              syncState.kind === 'error' || syncState.kind === 'partial'
                ? 'bg-amber-50 text-amber-700'
                : 'bg-emerald-50 text-emerald-700'
            }`}
          >
            {syncState.message}
          </div>
        ) : null}
        <div className="mt-2 flex gap-2">
          <SourceTab label="Fanpage" active={sourceTab === 'page'} onClick={() => applySourceTab('page')} />
          <SourceTab label="Cá nhân" active={sourceTab === 'personal'} onClick={() => applySourceTab('personal')} />
          <SourceTab label="Tất cả" active={sourceTab === 'all'} onClick={() => applySourceTab('all')} />
        </div>
        {sourceTab === 'page' && pageChips.length > 0 ? (
          <div className="relative -mx-4 mt-2">
            {canScrollLeft ? (
              <div className="pointer-events-none absolute inset-y-0 left-0 z-10 w-6 bg-gradient-to-r from-white to-transparent" />
            ) : null}
            {canScrollRight ? (
              <div className="pointer-events-none absolute inset-y-0 right-0 z-10 w-6 bg-gradient-to-l from-white to-transparent" />
            ) : null}
            <div
              ref={chipsRef}
              onScroll={updateScrollFades}
              onPointerDown={onChipsPointerDown}
              onClickCapture={onChipsClickCapture}
              className="no-scrollbar flex cursor-grab select-none gap-2 overflow-x-auto px-4 py-1 active:cursor-grabbing"
            >
              <FilterChip
                label="Tất cả"
                count={total || threads.length}
                active={effectiveFilter === 'ALL'}
                onClick={() => applyPageFilter('ALL')}
              />
              {pageChips.map((c) => (
                <FilterChip
                  key={c.id}
                  label={c.name}
                  count={c.count}
                  dot={pageColor(c.id)}
                  active={effectiveFilter === c.id}
                  onClick={() => applyPageFilter(c.id)}
                />
              ))}
            </div>
          </div>
        ) : null}
      </header>

      <main className="flex-1 bg-white">
        {loading ? (
          <div className="px-4 py-10 text-center text-sm text-slate-400">Đang tải hội thoại…</div>
        ) : error ? (
          <div className="px-4 py-10 text-center">
            <div className="mb-3 text-sm text-red-500">{error}</div>
            <button type="button" onClick={reload} className="rounded-full bg-sky-600 px-4 py-2 text-sm font-medium text-white">
              Thử lại
            </button>
          </div>
        ) : filtered.length === 0 ? (
          <div className="px-4 py-10 text-center text-sm text-slate-400">
            {query || activeFilterCount
              ? 'Không có hội thoại nào khớp bộ lọc.'
              : sourceTab === 'personal'
                ? 'Chưa có hội thoại cá nhân nào.'
                : sourceTab === 'all'
                  ? 'Chưa có hội thoại nào.'
                  : effectiveFilter !== 'ALL'
                    ? 'Page này chưa có hội thoại nào.'
                    : 'Chưa có hội thoại Fanpage nào.'}
          </div>
        ) : (
          <>
            {filtered.map((t) => (
              <ThreadRow key={t.id} thread={t} showPage={sourceTab === 'all'} onOpen={onOpenThread} />
            ))}
            <div ref={sentinelRef} className="h-px" />
            <div className="py-3 text-center text-xs text-slate-400">
              {fullLoading
                ? 'Đang tải thêm để áp dụng bộ lọc…'
                : loadingMore
                  ? 'Đang tải thêm…'
                  : needsFull
                    ? `${filtered.length} hội thoại khớp bộ lọc`
                    : hasMore
                      ? `Kéo xuống để xem thêm (${threads.length}/${total})`
                      : `Đã hiển thị tất cả ${threads.length} hội thoại`}
            </div>
          </>
        )}
      </main>

      <FilterSheet
        open={filterOpen}
        filters={filters}
        statuses={leadStatuses}
        onClose={() => setFilterOpen(false)}
        onApply={applyFilters}
      />
    </div>
  );
}
