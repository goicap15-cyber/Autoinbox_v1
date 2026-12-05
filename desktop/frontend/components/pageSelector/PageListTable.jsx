import React from 'react';
import { RefreshCw, Check, Layers, Copy } from 'lucide-react';

export default function PageListTable({
  allFilteredSelected,
  copiedPageId,
  filteredPages,
  handleCopyPageToken,
  handleToggleSelect,
  handleToggleSelectAll,
  loading,
  pages,
  searchQuery,
  selectedIds,
  tokenedCount,
}) {
  return (
    <>
        {/* Danh sách page */}
        <div className="px-4 py-2.5 bg-[var(--color-bg-surface,#132235)] border-b border-[var(--color-border,#284057)] flex items-center justify-between text-xs text-[var(--color-text-muted,#7f95aa)] shrink-0">
          <div className="flex items-center gap-3">
            <button type="button" onClick={handleToggleSelectAll} disabled={filteredPages.length === 0}
              className="flex items-center gap-2 hover:text-[var(--color-text-primary,#f8fafc)] transition-colors disabled:opacity-40">
              <Check size={15} className={allFilteredSelected ? 'text-[var(--color-accent,#0ea5e9)]' : 'opacity-30'} />
              <span className="font-semibold text-[var(--color-text-primary,#f8fafc)]">{allFilteredSelected ? 'Bỏ chọn tất cả' : 'Chọn tất cả'}</span>
            </button>
            <span className="text-[11px] text-[var(--color-text-muted,#7f95aa)]">• Kho chứa Fanpage ({pages.length})</span>
          </div>
          <span className="font-mono text-[11px] px-2 py-0.5 rounded-lg bg-[var(--color-bg-elevated,#172b42)] border border-[var(--color-border,#284057)]">
            <strong className="text-[var(--color-accent,#0ea5e9)] font-semibold">{tokenedCount}</strong>/{pages.length} trang có token
          </span>
        </div>

        <div className="p-3 overflow-y-auto space-y-2.5 flex-1 min-h-0">
          {loading ? (
            <div className="py-12 text-center text-xs text-[var(--color-text-muted,#7f95aa)] flex flex-col items-center justify-center gap-3">
              <RefreshCw size={20} className="animate-spin text-[var(--color-accent,#0ea5e9)]" />
              <span>Đang tải danh sách Fanpage…</span>
            </div>
          ) : filteredPages.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--color-text-muted,#7f95aa)] flex flex-col items-center justify-center gap-2">
              <Layers size={28} className="opacity-30 mb-1" />
              <p className="font-medium text-[var(--color-text-secondary,#cbd5e1)]">
                {searchQuery ? 'Không tìm thấy Fanpage nào khớp.' : 'Chưa có Fanpage nào được kết nối.'}
              </p>
              {!searchQuery && (
                <p className="max-w-xs text-[11px] opacity-75">
                  Lưu URL cầu nối hosting rồi bấm <strong>"Tạo app &amp; Webhook"</strong> — hệ thống tự tạo app,
                  tự đăng ký webhook và quét các Fanpage tài khoản đang quản lý.
                </p>
              )}
            </div>
          ) : (
            filteredPages.map((p) => (
              <div key={p.page_id} onClick={() => handleToggleSelect(String(p.page_id))}
                className={`p-3 rounded-xl border transition-all cursor-pointer flex items-center gap-3.5 select-none ${
                  selectedIds.has(String(p.page_id))
                    ? 'bg-[var(--color-accent-subtle,rgba(14,165,233,0.1))] border-[var(--color-accent,#0ea5e9)]/50 shadow-sm'
                    : 'bg-[var(--color-bg-surface,#132235)] border-[var(--color-border,#284057)] hover:border-[var(--color-border,#284057)]/80'
                }`}>
                <div className="shrink-0">
                  {selectedIds.has(String(p.page_id)) ? (
                    <div className="w-5 h-5 rounded-md bg-[var(--color-accent,#0ea5e9)] text-white flex items-center justify-center">
                      <Check size={14} strokeWidth={3} />
                    </div>
                  ) : (
                    <div className="w-5 h-5 rounded-md border border-[var(--color-border,#284057)] bg-[var(--color-bg-elevated,#172b42)]" />
                  )}
                </div>

                <div className="relative w-10 h-10 shrink-0 overflow-hidden rounded-full bg-[var(--color-bg-elevated,#172b42)] border border-[var(--color-border,#284057)] flex items-center justify-center text-xs font-bold text-[var(--color-text-primary,#f8fafc)]">
                  {(p.name || 'P').charAt(0).toUpperCase()}
                  {p.avatar_url && (
                    <img src={p.avatar_url} alt="" className="absolute inset-0 h-full w-full object-cover"
                      onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <span className="text-xs font-bold text-[var(--color-text-primary,#f8fafc)] truncate block">{p.name}</span>
                  <div className="flex items-center flex-wrap gap-x-2.5 gap-y-1 mt-1 text-[10px] text-[var(--color-text-muted,#7f95aa)]">
                    <span className="font-mono">ID: {p.page_id}</span>
                    {p.token && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); handleCopyPageToken(p); }}
                        title="Copy token của page này"
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md font-semibold border transition-colors ${
                          copiedPageId === String(p.page_id)
                            ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                            : 'bg-[var(--color-accent-subtle,rgba(14,165,233,0.1))] text-[var(--color-accent,#0ea5e9)] border-[var(--color-accent,#0ea5e9)]/25 hover:opacity-80'
                        }`}
                      >
                        {copiedPageId === String(p.page_id) ? <Check size={10} strokeWidth={3} /> : <Copy size={10} />}
                        {copiedPageId === String(p.page_id) ? 'Đã copy token' : 'Copy token'}
                      </button>
                    )}
                  </div>
                </div>

                <div className="shrink-0">
                  {p.status === 'TOKEN_EXPIRED' ? (
                    <span className="text-[10px] px-2.5 py-1 rounded-full font-medium bg-red-500/10 text-red-400 border border-red-500/25 flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-red-400" />
                      Hết hạn token
                    </span>
                  ) : p.has_token && p.is_connected !== false ? (
                    <span className="text-[10px] px-2.5 py-1 rounded-full font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-400" />
                      Đang hoạt động
                    </span>
                  ) : p.has_token ? (
                    <span className="text-[10px] px-2.5 py-1 rounded-full font-medium bg-rose-500/10 text-rose-400 border border-rose-500/20 flex items-center gap-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-rose-400" />
                      Không hoạt động
                    </span>
                  ) : (
                    <span className="text-[10px] px-2.5 py-1 rounded-full font-medium bg-slate-500/10 text-slate-400 border border-slate-500/20">
                      Chưa có token
                    </span>
                  )}
                </div>
              </div>
            ))
          )}
        </div>
    </>
  );
}
