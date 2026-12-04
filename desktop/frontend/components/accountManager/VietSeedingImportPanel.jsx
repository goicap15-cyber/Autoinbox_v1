import React from 'react';
import { X, RefreshCw, DownloadCloud, CheckCircle2 } from 'lucide-react';

export default function VietSeedingImportPanel({
  accounts,
  handleSaveVsKey,
  handleVsFetchList,
  handleVsImport,
  isCompanyAdmin,
  setVsJob,
  setVsKeyInput,
  setVsLimit,
  toggleVsAll,
  toggleVsSelected,
  vsBusy,
  vsConfig,
  vsDeadSkipped,
  vsError,
  vsJob,
  vsKeyInput,
  vsLimit,
  vsList,
  vsListBusy,
  vsSelected,
}) {
  return (
    <>
          {/* Viet Seeding: nhập account hàng loạt bằng cookie từ API */}
          {isCompanyAdmin && (
            <div className="border-t border-slate-800 pt-4 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-slate-100 uppercase tracking-wider flex items-center gap-1.5">
                  <DownloadCloud size={14} className="text-emerald-400" />
                  <span>Nhập từ Viet Seeding</span>
                </h4>
                {vsConfig?.configured && (
                  <span className="text-[10px] text-emerald-400 font-mono">key: {vsConfig.api_key_masked}</span>
                )}
              </div>
              <p className="text-[11px] text-slate-500 leading-relaxed">
                Lấy danh sách tài khoản từ API Viet Seeding (tk die bị loại sẵn theo trạng thái live), tích chọn
                tk muốn nhập rồi bấm nhập. Chrome sẽ mở lần lượt từng tk đã chọn — không cần gõ mật khẩu,
                không cần OTP nếu cookie còn sống.
              </p>
              <div className="flex items-center gap-2">
                <input
                  type="password"
                  value={vsKeyInput}
                  onChange={(e) => setVsKeyInput(e.target.value)}
                  placeholder={vsConfig?.configured ? 'Đã lưu key — nhập key mới để thay thế' : 'API key Viet Seeding (Bearer)'}
                  className="flex-1 min-w-0 px-2.5 py-1.5 bg-slate-950 border border-slate-700/60 rounded-md text-xs text-slate-200 placeholder:text-slate-600 focus:outline-none focus:border-slate-500"
                />
                <button
                  type="button"
                  onClick={handleSaveVsKey}
                  disabled={vsBusy || !vsKeyInput.trim()}
                  className="px-2.5 py-1.5 rounded-md text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700/60 transition-colors disabled:opacity-40 shrink-0"
                >
                  Lưu key
                </button>
              </div>
              <div className="flex items-center gap-2">
                <label className="text-[11px] text-slate-400 shrink-0" title="Số tk lấy từ API mỗi lần bấm">Số lượng</label>
                <input
                  type="number"
                  min={1}
                  max={100}
                  value={vsLimit}
                  onChange={(e) => setVsLimit(e.target.value)}
                  className="w-16 px-2 py-1.5 bg-slate-950 border border-slate-700/60 rounded-md text-xs text-slate-200 focus:outline-none focus:border-slate-500"
                />
                <button
                  type="button"
                  onClick={handleVsFetchList}
                  disabled={vsListBusy || vsBusy || vsJob?.status === 'RUNNING'}
                  className="flex-1 px-3 py-1.5 rounded-md text-xs font-bold bg-sky-600 hover:bg-sky-500 text-white transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5"
                >
                  {vsListBusy
                    ? (<><RefreshCw size={13} className="animate-spin" /><span>Đang lấy danh sách…</span></>)
                    : (<><RefreshCw size={13} /><span>Lấy danh sách tài khoản</span></>)}
                </button>
              </div>

              {vsList && (
                <div className="rounded-lg border border-slate-800 bg-slate-950/60 p-2 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        className="accent-emerald-500"
                        checked={(vsList || []).length > 0 && (vsList || []).every((a) => vsSelected.has(a.identifier))}
                        onChange={toggleVsAll}
                      />
                      <span>Chọn tất cả ({(vsList || []).length} live{vsSelected.size ? ` · đã tích ${vsSelected.size}` : ''})</span>
                    </label>
                    <span className="text-[10px] text-slate-500 shrink-0">
                      {vsDeadSkipped > 0 ? `bỏ qua ${vsDeadSkipped} tk die` : 'không có tk die'}
                    </span>
                  </div>
                  <div className="max-h-40 overflow-y-auto space-y-0.5 pr-1">
                    {vsList.map((a) => {
                      // Tag + tên tính LIVE theo accounts hiện tại của CRM (refresh 3s):
                      // xóa tk khỏi CRM là row tự về "live" và hiện tên từ API (nếu có).
                      const crmAccount = accounts.find((acc) => String(acc.id) === String(a.identifier));
                      const name = a.name || crmAccount?.name || null;
                      return (
                        <label key={a.identifier} className="flex items-center gap-2 rounded px-1 py-0.5 hover:bg-slate-900 cursor-pointer">
                          <input
                            type="checkbox"
                            className="accent-emerald-500 shrink-0"
                            checked={vsSelected.has(a.identifier)}
                            onChange={() => toggleVsSelected(a.identifier)}
                          />
                          <span className="font-mono text-[11px] text-slate-400 truncate">{a.identifier}</span>
                          {name && <span className="text-[11px] text-slate-200 truncate flex-1 min-w-0" title={name}>{name}</span>}
                          <span className={'ml-auto shrink-0 text-[10px] ' + (crmAccount ? 'text-sky-400' : 'text-emerald-400')}>
                            {crmAccount ? 'đã có sẵn' : (a.status || 'live')}
                          </span>
                        </label>
                      );
                    })}
                    {!vsList.length && (
                      <div className="text-[11px] text-slate-500 px-1 py-2">API không có tài khoản live nào trong lô này.</div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={handleVsImport}
                    disabled={vsBusy || vsJob?.status === 'RUNNING' || vsSelected.size === 0}
                    className="w-full px-3 py-1.5 rounded-md text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white transition-colors disabled:opacity-50 flex items-center justify-center gap-1.5"
                  >
                    {vsJob?.status === 'RUNNING'
                      ? (<><RefreshCw size={13} className="animate-spin" /><span>Đang nhập…</span></>)
                      : (<><DownloadCloud size={13} /><span>Nhập {vsSelected.size} tài khoản đã chọn</span></>)}
                  </button>
                </div>
              )}

              {vsJob && (
                <div className="p-2.5 rounded-lg border border-slate-800 bg-slate-950/60 text-[11px] space-y-1.5">
                  <div className="flex items-center justify-between gap-2 text-slate-300">
                    <span className="flex items-center gap-1.5 min-w-0">
                      {vsJob.status === 'RUNNING'
                        ? <RefreshCw size={12} className="animate-spin text-emerald-400 shrink-0" />
                        : vsJob.status === 'FAILED'
                          ? <X size={12} className="text-red-400 shrink-0" />
                          : <CheckCircle2 size={12} className="text-emerald-400 shrink-0" />}
                      <span className="truncate">
                        {vsJob.status === 'RUNNING'
                          ? (vsJob.phase === 'FETCH'
                            ? 'Đang lấy cookie từ Viet Seeding…'
                            : (vsJob.total
                              ? `Đang nhập ${vsJob.processed}/${vsJob.total}${vsJob.current ? `: ${vsJob.current}` : ''}`
                              : 'Đang lấy danh sách cookie từ Viet Seeding…'))
                          : vsJob.status === 'FAILED'
                            ? 'Đợt nhập thất bại'
                            : (vsJob.note || `Hoàn tất: ${vsJob.imported} mới · ${vsJob.skipped || 0} đã có sẵn (bỏ qua) · ${vsJob.failed} lỗi`)}
                      </span>
                    </span>
                    {vsJob.status !== 'RUNNING' && (
                      <button type="button" onClick={() => setVsJob(null)} className="text-slate-500 hover:text-slate-300 shrink-0" aria-label="Ẩn tiến trình">
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  {vsJob.error && <div className="text-red-400">{vsJob.error}</div>}
                  {vsJob.results?.length > 0 && (
                    <div className="max-h-24 overflow-y-auto space-y-0.5 pr-1">
                      {vsJob.results.map((r, i) => (
                        <div key={`${r.identifier}-${i}`} className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-slate-500">{r.identifier}</span>
                          <span className={`shrink-0 truncate max-w-[60%] ${
                            r.status === 'IMPORTED' ? 'text-emerald-400' : r.status === 'EXISTS' ? 'text-sky-400' : 'text-red-400'
                          }`}>
                            {r.status === 'IMPORTED'
                              ? `đã nhập${r.name ? ` · ${r.name}` : ''}`
                              : r.status === 'EXISTS'
                                ? 'đã có sẵn'
                                : (r.error || 'lỗi')}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {vsError && (
                <div className="text-[11px] text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
                  {vsError}
                </div>
              )}
            </div>
          )}
    </>
  );
}
