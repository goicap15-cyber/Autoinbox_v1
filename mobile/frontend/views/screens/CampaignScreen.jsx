import { useCallback, useEffect, useRef, useState } from 'react';
import { apiJson } from '../../services/api.js';
import { fmtRelative } from '../../utils/time.js';

const STATUS_META = {
  draft: { label: 'Bản nháp', cls: 'bg-slate-100 text-slate-600' },
  ready: { label: 'Sẵn sàng', cls: 'bg-sky-100 text-sky-700' },
  running: { label: 'Đang chạy', cls: 'bg-emerald-100 text-emerald-700' },
  pausing: { label: 'Đang tạm dừng…', cls: 'bg-amber-100 text-amber-700' },
  paused: { label: 'Tạm dừng', cls: 'bg-amber-100 text-amber-700' },
  cancelling: { label: 'Đang hủy…', cls: 'bg-red-100 text-red-700' },
  cancelled: { label: 'Đã hủy', cls: 'bg-red-100 text-red-700' },
  completed: { label: 'Hoàn thành', cls: 'bg-emerald-100 text-emerald-700' },
  completed_with_errors: { label: 'Hoàn thành (có lỗi)', cls: 'bg-amber-100 text-amber-700' },
  failed: { label: 'Thất bại', cls: 'bg-red-100 text-red-700' }
};

const ACTIVE = ['draft', 'ready', 'running', 'pausing', 'paused'];

function controlsFor(status) {
  const btns = [];
  if (status === 'draft' || status === 'ready') {
    btns.push({ key: 'start', label: 'Bắt đầu', cls: 'bg-sky-600 text-white' });
  }
  if (status === 'running' || status === 'pausing') {
    btns.push({ key: 'pause', label: 'Tạm dừng', cls: 'bg-amber-500 text-white' });
  }
  if (status === 'paused') {
    btns.push({ key: 'resume', label: 'Tiếp tục', cls: 'bg-sky-600 text-white' });
  }
  if (['running', 'pausing', 'paused'].includes(status)) {
    btns.push({ key: 'cancel', label: 'Hủy', cls: 'border border-red-300 text-red-600' });
  }
  return btns;
}

function CampaignCard({ c, busy, onAction }) {
  const meta = STATUS_META[c.status] || { label: c.status, cls: 'bg-slate-100 text-slate-600' };
  const total = Number(c.recipient_count) || 0;
  const sent = Number(c.sent_count) || 0;
  const pct = total > 0 ? Math.min(100, Math.round((sent / total) * 100)) : 0;
  const ts = c.started_at || c.created_at;
  const tsMs = ts ? Date.parse(String(ts).replace(' ', 'T')) : 0;
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-4">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold text-slate-900">{c.name}</div>
          <div className="mt-0.5 text-[11px] text-slate-400">
            {tsMs ? `Cập nhật ${fmtRelative(tsMs)}` : ''}
          </div>
        </div>
        <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium ${meta.cls}`}>
          {meta.label}
        </span>
      </div>
      <div className="mt-3">
        <div className="flex items-center justify-between text-xs text-slate-500">
          <span>Đã gửi <span className="font-semibold text-slate-700">{sent}</span>/{total}</span>
          <span>{pct}%</span>
        </div>
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-100">
          <div className="h-full rounded-full bg-sky-600 transition-all" style={{ width: `${pct}%` }} />
        </div>
      </div>
      {controlsFor(c.status).length ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {controlsFor(c.status).map((b) => (
            <button
              key={b.key}
              type="button"
              disabled={busy}
              onClick={() => onAction(c, b.key)}
              className={`rounded-full px-4 py-1.5 text-sm font-medium disabled:opacity-40 ${b.cls}`}
            >
              {b.label}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export default function CampaignScreen({ lastEvent, onBack }) {
  const [campaigns, setCampaigns] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [toast, setToast] = useState('');
  const [busy, setBusy] = useState(false);
  const reloadTimer = useRef(null);

  const reload = useCallback(async () => {
    try {
      const rows = await apiJson('/api/campaigns');
      setCampaigns(Array.isArray(rows) ? rows : []);
      setError('');
    } catch (err) {
      if (err.code !== 'AUTH_EXPIRED') setError(err.message || 'Không thể tải chiến dịch.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { reload(); }, [reload]);

  useEffect(() => {
    if (!lastEvent) return;
    if (!['CAMPAIGN_UPDATED', 'CAMPAIGN_RECIPIENT_UPDATED'].includes(lastEvent.event)) return;
    clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(reload, 600);
    return () => clearTimeout(reloadTimer.current);
  }, [lastEvent, reload]);

  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const onAction = async (c, key) => {
    if (key === 'cancel' && !window.confirm(`Hủy chiến dịch "${c.name}"? Tin chưa gửi sẽ không được gửi nữa.`)) return;
    setBusy(true);
    setToast('');
    try {
      await apiJson(`/api/campaigns/${encodeURIComponent(c.id)}/${key}`, { method: 'POST' });
      await reload();
    } catch (err) {
      if (err.code !== 'AUTH_EXPIRED') setToast(err.message || 'Thao tác thất bại.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col bg-slate-50">
      <header className="safe-top flex items-center gap-2 border-b border-slate-200 bg-white px-2 pb-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Quay lại"
          className="rounded-full p-2 text-slate-600 active:bg-slate-100"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <div className="text-[15px] font-semibold text-slate-900">Chiến dịch</div>
        <button
          type="button"
          onClick={reload}
          aria-label="Tải lại"
          className="ml-auto rounded-full p-2 text-slate-500 active:bg-slate-100"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M21 12a9 9 0 1 1-2.97-6.7" /><path d="M21 3v6h-6" />
          </svg>
        </button>
      </header>

      {toast ? (
        <div className="px-4 pt-3">
          <div className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">{toast}</div>
        </div>
      ) : null}

      <main className="flex-1 space-y-3 px-4 py-4">
        {loading ? (
          <div className="py-10 text-center text-sm text-slate-400">Đang tải chiến dịch…</div>
        ) : error ? (
          <div className="py-10 text-center">
            <div className="mb-3 text-sm text-red-500">{error}</div>
            <button type="button" onClick={reload} className="rounded-full bg-sky-600 px-4 py-2 text-sm font-medium text-white">
              Thử lại
            </button>
          </div>
        ) : campaigns.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-400">
            Chưa có chiến dịch nào. Tạo chiến dịch trên app PC (mục Chiến dịch).
          </div>
        ) : (
          campaigns.map((c) => (
            <CampaignCard key={c.id} c={c} busy={busy} onAction={onAction} />
          ))
        )}
        <p className="pt-2 text-center text-[11px] text-slate-400">
          Tạo mới / chỉnh sửa nội dung chiến dịch thực hiện trên app PC. Mobile theo dõi và điều khiển.
        </p>
      </main>
    </div>
  );
}
