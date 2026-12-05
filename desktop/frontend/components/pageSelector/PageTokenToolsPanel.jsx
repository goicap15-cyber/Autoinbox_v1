import React from 'react';
import { RefreshCw, ClipboardPaste } from 'lucide-react';

export default function PageTokenToolsPanel({
  handleImportTokens,
  importResults,
  importText,
  importing,
  setImportResults,
  setImportText,
  tokenToolCollapsed = false,
  setTokenToolCollapsed,
}) {
  return (
    <div className="p-3.5 border border-[var(--color-border,#284057)] bg-[var(--color-bg-surface,#132235)] rounded-2xl flex-1 flex flex-col">
      <div
        onClick={() => setTokenToolCollapsed?.((prev) => !prev)}
        className="flex items-center justify-between gap-2 cursor-pointer select-none"
      >
        <div className="flex items-center gap-2 text-xs font-bold text-[var(--color-text-primary,#f8fafc)]">
          <ClipboardPaste size={14} className="text-[var(--color-accent,#0ea5e9)]" />
          Nhập token Page (tool)
        </div>
        {setTokenToolCollapsed && (
          <button
            type="button"
            className="shrink-0 px-2 py-0.5 rounded-md text-[10px] font-semibold bg-[var(--color-bg-elevated,#172b42)] text-[var(--color-text-secondary,#cbd5e1)] hover:text-[var(--color-text-primary,#f8fafc)] border border-[var(--color-border,#284057)] transition-colors"
          >
            {tokenToolCollapsed ? 'Mở rộng' : 'Thu gọn'}
          </button>
        )}
      </div>
      {!tokenToolCollapsed && (
        <div className="mt-2 flex-1 flex flex-col">
          <p className="text-[10px] text-[var(--color-text-muted,#7f95aa)] mb-2 leading-relaxed">
            Dán token, mỗi dòng một token (chấp nhận cả <strong>user token</strong> — tool tự nhận diện và kéo tất cả page).
            Page chưa có trong CRM vẫn đồng bộ được: tự nhận diện page, kéo toàn bộ hội thoại cũ và tự bắt tin mới.
          </p>
          <textarea
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            rows={4}
            placeholder={'EAABsbCD… (mỗi dòng một token)'}
            className="w-full flex-1 min-h-[84px] px-3 py-2 rounded-xl bg-[var(--color-bg-elevated,#172b42)] border border-[var(--color-border,#284057)] text-[11px] font-mono text-[var(--color-text-primary,#f8fafc)] placeholder-[var(--color-text-muted,#7f95aa)]/60 focus:outline-none focus:border-[var(--color-accent,#0ea5e9)]/60 resize-y"
          />
          <div className="flex items-center gap-3 mt-2.5">
            <button
              type="button"
              onClick={handleImportTokens}
              disabled={importing || !importText.trim()}
              className="w-full justify-center px-4 py-2 bg-[var(--color-accent,#0ea5e9)] hover:bg-[var(--color-accent-hover,#38bdf8)] disabled:opacity-40 text-white rounded-xl text-xs font-bold flex items-center gap-2 transition-all shadow-md"
            >
              <RefreshCw size={13} className={importing ? 'animate-spin' : ''} />
              {importing ? 'Đang nhận diện & đồng bộ…' : 'Nhập token & đồng bộ hội thoại'}
            </button>
            {importResults && (
              <button type="button" onClick={() => setImportResults(null)} className="shrink-0 text-[10px] text-[var(--color-text-muted,#7f95aa)] hover:text-[var(--color-text-secondary,#cbd5e1)] underline">
                Ẩn kết quả
              </button>
            )}
          </div>
          {importResults && (
            <div className="mt-2 space-y-1 max-h-28 overflow-y-auto">
              {importResults.map((r, i) => (
                <div key={i} className={`text-[11px] flex items-start gap-1.5 ${r.status === 'error' ? 'text-[var(--color-danger,#f87171)]' : 'text-emerald-400'}`}>
                  <span>{r.status === 'error' ? '❌' : '✅'}</span>
                  <span className="min-w-0">
                    <span className="font-mono">{r.token || '(trống)'}</span>
                    {r.type === 'User' && ' — user token'}
                    {r.pageName ? ` — ${r.pageName}` : ''}
                    {r.pages ? ` — ${r.pages.length} page: ${r.pages.join(', ')}` : ''}
                    {r.error ? ` — ${r.error}` : ''}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
