import React from 'react';
import { Layers } from 'lucide-react';

export default function ConnectedPagesSection({
  genericPageName,
  handleDisconnectSource,
  inboxSources,
  isCompanyAdmin,
}) {
  return (
    <>
          {/* Danh sách Fanpage Messenger đang kết nối */}
          <div className={'border-t border-slate-800 pt-4 space-y-3 ' + (!isCompanyAdmin ? 'hidden' : '')}>
            <div className="flex items-center justify-between">
              <div>
                <h4 className="text-xs font-semibold text-slate-100 uppercase tracking-wider flex items-center gap-1.5">
                  <Layers size={14} className="text-sky-400" />
                  <span>Fanpage Messenger Đang Kết Nối</span>
                </h4>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Hệ thống tự động phát hiện Fanpage khi đăng nhập Facebook. Bấm nút <strong>"Quản lý Fanpage"</strong> ở từng tài khoản bên dưới để chọn mở thêm trang.
                </p>
              </div>
            </div>
            
            <div className="space-y-2">
              {inboxSources.filter((source) => source.source_type === 'page_messenger').length === 0 ? (
                <div className="p-3.5 rounded-lg border border-slate-800/80 bg-slate-950/40 text-center text-xs text-slate-500">
                  Chưa có Fanpage nào được mở. Bấm "Quản lý Fanpage" ở tài khoản Facebook bên dưới để chọn các trang cần trực.
                </div>
              ) : (
                inboxSources.filter((source) => source.source_type === 'page_messenger').map((source) => (
                  <div key={source.id} className="p-3 rounded-lg border border-sky-500/20 bg-sky-500/5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="relative w-9 h-9 shrink-0 overflow-hidden rounded-full bg-sky-500/20 text-sky-200 font-bold text-xs flex items-center justify-center border border-sky-500/30">
                        {(source.display_name || 'P').replace(/^Page\s*/i, '').charAt(0).toUpperCase()}
                        {source.avatar_url && <img src={source.avatar_url} alt="" className="absolute inset-0 h-full w-full object-cover" onError={(event) => { event.currentTarget.style.display = 'none'; }} />}
                      </span>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-100 truncate">{source.display_name && !genericPageName.test(source.display_name) ? source.display_name : 'Page · ' + (source.display_name || source.external_id)}</div>
                        <div className="text-[10px] text-slate-500 font-mono truncate">ID: {source.external_id} · {source.status === 'ACTIVE' ? '🟢 Hoạt động' : source.status === 'DISCONNECTED' ? '🔴 Đã ngắt' : source.status}</div>
                      </div>
                    </div>
                    {source.status === 'ACTIVE' && (
                      <button type="button" onClick={() => handleDisconnectSource(source.id)} className="px-2.5 py-1 rounded-md bg-slate-800 hover:bg-slate-700 text-[11px] text-slate-300 border border-slate-700/60 transition-colors">Ngắt</button>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
    </>
  );
}
