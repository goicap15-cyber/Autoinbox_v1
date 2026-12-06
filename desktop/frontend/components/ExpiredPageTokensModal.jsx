import React, { useMemo } from 'react';
import { AlertTriangle, KeyRound, X, ShieldAlert, ExternalLink } from 'lucide-react';

export default function ExpiredPageTokensModal({
  expiredPages = [],
  accounts = [],
  onClose,
  onOpenPageSelectorForAccount,
  onOpenAccountManager,
}) {
  const groupedByAccount = useMemo(() => {
    const map = new Map();
    for (const item of expiredPages) {
      const accId = item.owner_account_id ? String(item.owner_account_id) : 'unassigned';
      if (!map.has(accId)) {
        const matchedAccount = accounts.find((a) => String(a.id) === accId) || null;
        map.set(accId, {
          accountId: accId,
          account: matchedAccount || (accId !== 'unassigned' ? {
            id: accId,
            name: item.owner_account_name || `Tài khoản #${accId.slice(-4)}`,
          } : null),
          accountName: matchedAccount?.name || item.owner_account_name || (accId !== 'unassigned' ? `Tài khoản ${accId}` : 'Chưa gắn tài khoản quản lý'),
          pages: [],
        });
      }
      map.get(accId).pages.push(item);
    }
    return [...map.values()];
  }, [expiredPages, accounts]);

  if (!Array.isArray(expiredPages) || expiredPages.length === 0) return null;

  return (
    <div
      className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Cảnh báo Fanpage hết hạn Token"
    >
      <div className="w-full max-w-xl rounded-2xl border border-rose-500/30 bg-slate-900 text-slate-100 shadow-2xl overflow-hidden flex flex-col max-h-[85vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 bg-gradient-to-r from-rose-950/70 via-slate-900 to-slate-900 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-rose-500/20 border border-rose-500/35 flex items-center justify-center text-rose-400 shrink-0 mt-0.5">
              <AlertTriangle size={20} strokeWidth={2.2} />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-bold text-white">
                  Cảnh báo Fanpage hết hạn Token
                </h2>
                <span className="inline-flex items-center rounded-full bg-rose-500/20 border border-rose-500/40 px-2.5 py-0.5 text-xs font-bold text-rose-300">
                  {expiredPages.length} trang hết hạn
                </span>
              </div>
              <p className="text-xs text-slate-300 mt-1 leading-relaxed">
                Các Fanpage dưới đây đã hết hạn Page Access Token nên tạm dừng đồng bộ tin nhắn mới. Hãy bấm <strong className="text-white">Lấy lại Token</strong> ở tài khoản tương ứng để kết nối lại.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Đóng cảnh báo"
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors shrink-0 cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {groupedByAccount.map((group) => (
            <div
              key={group.accountId}
              className="rounded-xl border border-slate-800 bg-slate-950/60 overflow-hidden"
            >
              <div className="px-3.5 py-2.5 bg-slate-800/60 border-b border-slate-800 flex items-center justify-between gap-2 flex-wrap">
                <div className="min-w-0">
                  <p className="text-xs font-bold text-slate-200 truncate">
                    Tài khoản quản lý: <span className="text-sky-400">{group.accountName}</span>
                  </p>
                  <p className="text-[11px] text-slate-400">
                    {group.pages.length} Fanpage cần cấp lại token
                  </p>
                </div>
                {group.account && onOpenPageSelectorForAccount && (
                  <button
                    type="button"
                    onClick={() => onOpenPageSelectorForAccount(group.account)}
                    className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold transition-colors shadow-sm cursor-pointer"
                  >
                    <KeyRound size={13} />
                    <span>Lấy lại Token ({group.pages.length})</span>
                  </button>
                )}
              </div>

              <div className="divide-y divide-slate-800/70">
                {group.pages.map((page) => {
                  const pageId = String(page.page_id || page.external_id || '');
                  const pageName = page.display_name || page.name || `Page ${pageId}`;
                  const avatarUrl = page.avatar_url || (pageId ? `https://graph.facebook.com/${pageId}/picture?type=normal` : '');
                  return (
                    <div
                      key={page.source_id || pageId}
                      className="px-3.5 py-2.5 flex items-center justify-between gap-3 hover:bg-slate-900/60 transition-colors"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div className="relative w-9 h-9 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center text-xs font-bold text-slate-200 overflow-hidden shrink-0">
                          <span>{pageName.charAt(0).toUpperCase()}</span>
                          {avatarUrl && (
                            <img
                              src={avatarUrl}
                              alt=""
                              className="absolute inset-0 w-full h-full object-cover"
                              onError={(e) => { e.currentTarget.style.display = 'none'; }}
                            />
                          )}
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-slate-100 truncate">{pageName}</p>
                          <p className="text-[11px] font-mono text-slate-400 truncate">ID: {pageId}</p>
                        </div>
                      </div>
                      <span className="shrink-0 inline-flex items-center gap-1 rounded-full bg-rose-500/15 border border-rose-500/35 px-2.5 py-0.5 text-[11px] font-semibold text-rose-300">
                        <ShieldAlert size={11} />
                        Hết hạn token
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/60 flex items-center justify-between gap-3">
          {onOpenAccountManager ? (
            <button
              type="button"
              onClick={onOpenAccountManager}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium border border-slate-700 transition-colors cursor-pointer"
            >
              <ExternalLink size={13} />
              <span>Mở Quản lý tài khoản</span>
            </button>
          ) : <div />}
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold border border-slate-700 transition-colors cursor-pointer"
          >
            Đã biết, đóng tạm
          </button>
        </div>
      </div>
    </div>
  );
}
