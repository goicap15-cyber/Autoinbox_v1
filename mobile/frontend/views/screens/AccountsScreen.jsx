import { useCallback, useEffect, useState } from 'react';
import { apiJson } from '../../services/api.js';

function PageRow({ p }) {
  let dot = 'bg-slate-300';
  let label = 'Chưa có token';
  if (p.has_token) {
    dot = p.is_connected ? 'bg-emerald-500' : 'bg-amber-500';
    label = p.is_connected ? 'Đã kết nối' : 'Có token, chưa kích hoạt';
  }
  return (
    <div className="flex items-center gap-3 py-2.5">
      <span className={`h-2 w-2 shrink-0 rounded-full ${dot}`} />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[14px] text-slate-800">{p.name || `Page ${p.page_id}`}</div>
        <div className="text-[11px] text-slate-400">{label}</div>
      </div>
    </div>
  );
}

export default function AccountsScreen({ onBack }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      const accounts = await apiJson('/api/accounts');
      const list = Array.isArray(accounts) ? accounts : [];
      const withPages = await Promise.all(list.map(async (acc) => {
        try {
          const json = await apiJson(`/api/page-api/accounts/${encodeURIComponent(acc.id)}/pages`);
          return { ...acc, pages: Array.isArray(json.pages) ? json.pages : [] };
        } catch {
          return { ...acc, pages: [] };
        }
      }));
      setRows(withPages);
      setError('');
    } catch (err) {
      if (err.code !== 'AUTH_EXPIRED') setError(err.message || 'Không thể tải danh sách tài khoản.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { reload(); }, [reload]);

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
        <div className="text-[15px] font-semibold text-slate-900">Tài khoản &amp; Fanpage</div>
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

      <main className="flex-1 space-y-3 px-4 py-4">
        {loading ? (
          <div className="py-10 text-center text-sm text-slate-400">Đang tải tài khoản…</div>
        ) : error ? (
          <div className="py-10 text-center">
            <div className="mb-3 text-sm text-red-500">{error}</div>
            <button type="button" onClick={reload} className="rounded-full bg-sky-600 px-4 py-2 text-sm font-medium text-white">
              Thử lại
            </button>
          </div>
        ) : rows.length === 0 ? (
          <div className="py-10 text-center text-sm text-slate-400">
            Chưa có tài khoản Facebook nào. Kết nối trên app PC trước.
          </div>
        ) : (
          rows.map((acc) => (
            <div key={acc.id} className="rounded-2xl border border-slate-200 bg-white p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="truncate text-[15px] font-semibold text-slate-900">
                  {acc.name || `Tài khoản ${acc.id}`}
                </div>
                <span className={`shrink-0 rounded-full px-2.5 py-1 text-[11px] font-medium ${
                  acc.is_extension_connected ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'
                }`}>
                  {acc.is_extension_connected ? 'Máy trực: Đang chạy' : 'Máy trực: Ngắt'}
                </span>
              </div>
              {acc.pages.length ? (
                <div className="mt-1 divide-y divide-slate-100">
                  {acc.pages.map((p) => <PageRow key={p.page_id} p={p} />)}
                </div>
              ) : (
                <div className="mt-2 text-[12px] text-slate-400">Chưa kết nối fanpage nào.</div>
              )}
            </div>
          ))
        )}
        <p className="pt-2 text-center text-[11px] text-slate-400">
          Kết nối / ngắt fanpage và quét QR thực hiện trên app PC.
        </p>
      </main>
    </div>
  );
}
