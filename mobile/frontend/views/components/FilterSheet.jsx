import { useEffect, useState } from 'react';

export const EMPTY_FILTERS = { unread: false, from: '', to: '', statusId: '', tag: '', phone: 'any' };

export function countActiveFilters(f) {
  let n = 0;
  if (f.unread) n += 1;
  if (f.from) n += 1;
  if (f.to) n += 1;
  if (f.statusId) n += 1;
  if (String(f.tag || '').trim()) n += 1;
  if (f.phone !== 'any') n += 1;
  return n;
}

function ToggleRow({ label, checked, onChange }) {
  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between py-2.5 text-left"
    >
      <span className="text-sm text-slate-700">{label}</span>
      <span
        className={`relative inline-flex h-6 w-10 shrink-0 items-center rounded-full transition-colors ${checked ? 'bg-sky-600' : 'bg-slate-300'}`}
      >
        <span
          className={`absolute h-4.5 w-4.5 rounded-full bg-white shadow transition-all ${checked ? 'left-[22px]' : 'left-[3px]'}`}
          style={{ height: 18, width: 18 }}
        />
      </span>
    </button>
  );
}

export default function FilterSheet({ open, filters, statuses, onClose, onApply }) {
  const [draft, setDraft] = useState(filters);

  useEffect(() => {
    if (open) setDraft(filters);
  }, [open, filters]);

  if (!open) return null;

  const commit = () => {
    onApply({
      ...draft,
      tag: String(draft.tag || '').trim(),
      statusId: draft.statusId || '',
      from: draft.from || '',
      to: draft.to || ''
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-40">
      <div className="absolute inset-0 bg-slate-900/40" onClick={onClose} />
      <div className="absolute inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-2xl bg-white shadow-2xl">
        <div className="sticky top-0 flex items-center justify-between border-b border-slate-100 bg-white px-4 py-3">
          <span className="text-base font-semibold text-slate-900">Bộ lọc hội thoại</span>
          <button
            type="button"
            onClick={() => { setDraft(EMPTY_FILTERS); }}
            className="text-sm font-medium text-sky-600 active:text-sky-800"
          >
            Xóa hết
          </button>
        </div>

        <div className="divide-y divide-slate-100 px-4">
          <ToggleRow label="Chỉ hội thoại chưa đọc" checked={draft.unread} onChange={(v) => setDraft((d) => ({ ...d, unread: v }))} />

          <div className="py-3">
            <div className="mb-2 text-sm text-slate-700">Tin nhắn cuối trong khoảng ngày</div>
            <div className="flex items-center gap-2">
              <input
                type="date"
                value={draft.from}
                onChange={(e) => setDraft((d) => ({ ...d, from: e.target.value }))}
                className="flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-800 outline-none focus:border-sky-500"
              />
              <span className="text-slate-400">→</span>
              <input
                type="date"
                value={draft.to}
                onChange={(e) => setDraft((d) => ({ ...d, to: e.target.value }))}
                className="flex-1 rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-800 outline-none focus:border-sky-500"
              />
            </div>
          </div>

          {statuses.length > 0 ? (
            <div className="py-3">
              <div className="mb-2 text-sm text-slate-700">Trạng thái lead</div>
              <div className="flex flex-wrap gap-2">
                {statuses.map((s) => {
                  const active = String(draft.statusId) === String(s.id);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setDraft((d) => ({ ...d, statusId: active ? '' : String(s.id) }))}
                      className={`flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium ${
                        active ? 'border-sky-600 bg-sky-600 text-white' : 'border-slate-200 bg-white text-slate-600'
                      }`}
                    >
                      {s.color ? <span className="h-2 w-2 rounded-full" style={{ backgroundColor: s.color }} /> : null}
                      <span className="max-w-[120px] truncate">{s.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="py-3">
            <div className="mb-2 text-sm text-slate-700">Nhãn (tag)</div>
            <input
              type="text"
              value={draft.tag}
              onChange={(e) => setDraft((d) => ({ ...d, tag: e.target.value }))}
              placeholder="VD: warm, hot, chốt…"
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-slate-800 outline-none placeholder:text-slate-400 focus:border-sky-500"
            />
          </div>

          <div className="py-3">
            <div className="mb-2 text-sm text-slate-700">Số điện thoại</div>
            <div className="grid grid-cols-3 gap-2">
              {[
                { v: 'any', label: 'Tất cả' },
                { v: 'yes', label: 'Có SĐT' },
                { v: 'no', label: 'Chưa có' }
              ].map((o) => (
                <button
                  key={o.v}
                  type="button"
                  onClick={() => setDraft((d) => ({ ...d, phone: o.v }))}
                  className={`rounded-lg border px-2 py-2 text-sm font-medium ${
                    draft.phone === o.v ? 'border-sky-600 bg-sky-600 text-white' : 'border-slate-200 bg-white text-slate-600'
                  }`}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="sticky bottom-0 bg-white px-4 pb-4 pt-3">
          <button
            type="button"
            onClick={commit}
            className="w-full rounded-full bg-sky-600 py-3 text-sm font-semibold text-white active:bg-sky-700"
          >
            Áp dụng
          </button>
        </div>
      </div>
    </div>
  );
}
