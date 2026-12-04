import React from 'react';
import { RefreshCw, ClipboardPaste } from 'lucide-react';

export default function PageTokenToolsPanel({
  handleImportTokens,
  importResults,
  importText,
  importing,
  setImportResults,
  setImportText,
}) {
  return (
    <>
        {/* Nhập token từ ngoài — tool nhận diện page & kéo toàn bộ hội thoại */}
        <div className="px-5 py-4 border-t border-[var(--color-border,#284057)] bg-[var(--color-bg-panel,#0f1b2b)]/40">
          <div className="flex items-center gap-2 text-xs font-bold text-[var(--color-text-primary,#f8fafc)] mb-1">
            <ClipboardPaste size={13} className="text-[var(--color-accent,#0ea5e9)]" />
            Nhập token Page (tool)
          </div>
          <p className="text-[10px] text-[var(--color-text-muted,#7f95aa)] mb-2 leading-relaxed">
            Dán token, mỗi dòng một token (chấp nhận cả <strong>user token</strong> — tool tự nhận diện và kéo tất cả page).
            Page chưa có trong CRM vẫn đồng bộ được: tự nhận diện page, kéo toàn bộ hội thoại cũ và tự bắt tin mới.
          </p>
          <textarea
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            rows={3}
            placeholder={'EAABsbCD… (mỗi dòng một token)'}
            className="w-full px-3 py-2 rounded-xl bg-[var(--color-bg-elevated,#172b42)] border border-[var(--color-border,#284057)] text-[11px] font-mono text-[var(--color-text-primary,#f8fafc)] placeholder-[var(--color-text-muted,#7f95aa)]/60 focus:outline-none focus:border-[var(--color-accent,#0ea5e9)]/60 resize-y"
          />
          <div className="flex items-center gap-3 mt-2">
            <button
              type="button"
              onClick={handleImportTokens}
              disabled={importing || !importText.trim()}
              className="px-4 py-2 bg-[var(--color-accent,#0ea5e9)] hover:bg-[var(--color-accent-hover,#38bdf8)] disabled:opacity-40 text-white rounded-xl text-xs font-bold flex items-center gap-2 transition-all shadow-md"
            >
              <RefreshCw size={13} className={importing ? 'animate-spin' : ''} />
              {importing ? 'Đang nhận diện & đồng bộ…' : 'Nhập token & đồng bộ hội thoại'}
            </button>
            {importResults && (
              <button type="button" onClick={() => setImportResults(null)} className="text-[10px] text-[var(--color-text-muted,#7f95aa)] hover:text-[var(--color-text-secondary,#cbd5e1)] underline">
                Ẩn kết quả
              </button>
            )}
          </div>
          {importResults && (
            <div className="mt-2 space-y-1 max-h-32 overflow-y-auto">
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
    </>
  );
}
