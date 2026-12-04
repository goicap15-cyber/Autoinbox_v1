import React from 'react';
import { X, RefreshCw, Check, Search, AlertCircle, CheckCircle2, Rocket, KeyRound, Database, Send, Trash2, FolderSync } from 'lucide-react';

export default function PageAppAutomationBar({
  app,
  apps,
  bridgeUrl,
  busy,
  cancelJob,
  confirmSyncPages,
  createEmail,
  createName,
  errorMsg,
  handleCreateApp,
  handlePageSetup,
  handleSyncApps,
  handleSyncPages,
  job,
  jobRunning,
  needEmail,
  needsBackendRestart,
  pageSyncAppId,
  pickerAppId,
  pwd,
  regCode,
  regInfo,
  resendSms,
  searchQuery,
  setAppToDelete,
  setCreateEmail,
  setCreateName,
  setErrorMsg,
  setNeedEmail,
  setPickerAppId,
  setPwd,
  setRegCode,
  setRegInfo,
  setSearchQuery,
  setShowAppPicker,
  setShowCreateForm,
  setSuccessMsg,
  showAppPicker,
  showCreateForm,
  submitCreateApp,
  submitPassword,
  submitRegister,
  successMsg,
}) {
  return (
    <>
        {/* Thanh hành động */}
        <div className="px-5 py-3 border-b border-[var(--color-border,#284057)] bg-[var(--color-bg-panel,#0f1b2b)] flex items-center justify-between gap-2">
          <div className="relative flex-1 min-w-0">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted,#7f95aa)]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Tìm theo tên Page hoặc ID..."
              className="w-full bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl pl-8 pr-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] placeholder:text-[var(--color-text-muted,#7f95aa)] focus:outline-none focus:border-[var(--color-accent,#0ea5e9)] transition-colors"
            />
          </div>

          <button type="button" onClick={handleCreateApp} disabled={busy || jobRunning || !bridgeUrl}
            className="px-3 py-1.5 bg-[var(--color-accent,#0ea5e9)] hover:bg-[var(--color-accent-hover,#38bdf8)] disabled:opacity-50 text-white text-xs font-bold rounded-xl flex items-center gap-1.5 transition-all shrink-0 shadow-md"
            title={bridgeUrl ? 'Tự tạo app Facebook + đăng ký webhook + kết nối page' : 'Hãy lưu URL cầu nối hosting trước'}>
            <Rocket size={13} className={jobRunning ? 'animate-pulse' : ''} />
            <span>Tạo app &amp; Webhook</span>
          </button>

          {app?.app_id && (
            <button type="button" onClick={handlePageSetup} disabled={busy || jobRunning}
              className="px-3 py-1.5 bg-[var(--color-bg-surface,#132235)] hover:bg-[var(--color-bg-elevated,#172b42)] disabled:opacity-50 text-xs font-medium text-[var(--color-text-primary,#f8fafc)] border border-[var(--color-border,#284057)] rounded-xl flex items-center gap-1.5 transition-colors shrink-0"
              title="Cấu hình lại webhook + đăng ký field + lấy Page Access Token cho các page đã chọn">
              <KeyRound size={13} />
              <span>Lấy token</span>
            </button>
          )}

          <button type="button" onClick={handleSyncPages} disabled={busy || jobRunning}
            className="px-3 py-1.5 bg-[var(--color-bg-surface,#132235)] hover:bg-[var(--color-bg-elevated,#172b42)] disabled:opacity-50 text-xs font-medium text-[var(--color-text-primary,#f8fafc)] border border-[var(--color-border,#284057)] rounded-xl flex items-center gap-1.5 transition-colors shrink-0"
            title="Quét danh sách Fanpage của tài khoản (cuộn tải hết danh sách) — chỉ THÊM page mới, bỏ qua page đã có">
            <RefreshCw size={13} className={jobRunning && job?.kind === 'sync-pages' ? 'animate-spin' : ''} />
            <span>Đồng bộ</span>
          </button>

          <button type="button" onClick={handleSyncApps} disabled={busy || jobRunning}
            className="px-3 py-1.5 bg-[var(--color-bg-surface,#132235)] hover:bg-[var(--color-bg-elevated,#172b42)] disabled:opacity-50 text-xs font-medium text-[var(--color-text-primary,#f8fafc)] border border-[var(--color-border,#284057)] rounded-xl flex items-center gap-1.5 transition-colors shrink-0"
            title="Mở developers.facebook.com/apps/ và quét MỌI ứng dụng của tài khoản vào danh sách (kể cả app tạo ngoài CRM)">
            <FolderSync size={13} className={jobRunning && job?.kind === 'sync-apps' ? 'animate-spin' : ''} />
            <span>Đồng bộ app</span>
          </button>
        </div>

        {needsBackendRestart && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/15 border border-amber-500/40 rounded-xl text-xs text-amber-200 flex items-start gap-2">
            <AlertCircle size={15} className="text-amber-400 shrink-0 mt-0.5" />
            <span>
              <strong>Cần khởi động lại phần mềm 1 lần:</strong> Bản cập nhật mới đã tải xong nhưng nhân hệ thống cũ vẫn đang chạy. Vui lòng <strong>đóng hẳn EasyChat rồi mở lại</strong> để mở Chrome tạo App &amp; Webhook bình thường.
            </span>
          </div>
        )}

        {/* Trạng thái job đang chạy */}
        {jobRunning && (
          <div className="mx-5 mt-3 p-2.5 bg-[var(--color-accent,#0ea5e9)]/10 border border-[var(--color-accent,#0ea5e9)]/30 rounded-xl text-xs text-[var(--color-text-secondary,#cbd5e1)] flex items-center gap-2">
            <RefreshCw size={14} className="animate-spin text-[var(--color-accent,#0ea5e9)] shrink-0" />
            <span className="flex-1 min-w-0">
              <strong className="text-[var(--color-text-primary,#f8fafc)]">Đang chạy:</strong>{' '}
              {job.message || job.status}
            </span>
            <button type="button" onClick={cancelJob} className="text-[10px] px-2 py-1 rounded-lg bg-red-500/10 text-red-400 border border-red-500/20 hover:bg-red-500/20 transition-colors shrink-0">
              Hủy
            </button>
          </div>
        )}

        {/* Popup khai báo Tên ứng dụng + Email liên hệ */}
        {showCreateForm && !jobRunning && (
          <div className="mx-5 mt-3 p-3 bg-[var(--color-accent,#0ea5e9)]/10 border border-[var(--color-accent,#0ea5e9)]/30 rounded-xl space-y-2">
            <p className="text-xs font-semibold text-[var(--color-text-primary,#f8fafc)]">Thông tin ứng dụng sẽ tạo</p>
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-[var(--color-text-muted,#7f95aa)] w-24 shrink-0">Tên ứng dụng *</span>
                <input
                  type="text"
                  value={createName}
                  maxLength={30}
                  onChange={(e) => setCreateName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && createName.trim()) submitCreateApp(); }}
                  placeholder="VD: CRM Kinh doanh"
                  autoFocus
                  className="flex-1 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl px-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] focus:outline-none focus:border-[var(--color-accent,#0ea5e9)]"
                />
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[11px] text-[var(--color-text-muted,#7f95aa)] w-24 shrink-0">Email liên hệ</span>
                <input
                  type="email"
                  value={createEmail}
                  onChange={(e) => setCreateEmail(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && createName.trim()) submitCreateApp(); }}
                  placeholder="Để trống = dùng email của tài khoản Facebook"
                  className="flex-1 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl px-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] focus:outline-none focus:border-[var(--color-accent,#0ea5e9)]"
                />
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button type="button" onClick={() => setShowCreateForm(false)}
                className="px-3 py-1.5 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] text-xs font-medium text-[var(--color-text-secondary,#cbd5e1)] rounded-xl">
                Hủy
              </button>
              <button type="button" onClick={submitCreateApp} disabled={busy || !createName.trim()}
                className="px-3 py-1.5 bg-[var(--color-accent,#0ea5e9)] hover:bg-[var(--color-accent-hover,#38bdf8)] disabled:opacity-50 text-white text-xs font-bold rounded-xl flex items-center gap-1.5">
                <Rocket size={12} /> Bắt đầu tạo
              </button>
            </div>
          </div>
        )}

        {/* Popup chọn app để đồng bộ page — chọn xong bấm Đồng ý mới chạy */}
        {showAppPicker && !jobRunning && (
          <div className="mx-5 mt-3 p-3 bg-[var(--color-accent,#0ea5e9)]/10 border border-[var(--color-accent,#0ea5e9)]/30 rounded-xl space-y-2">
            <p className="text-xs font-semibold text-[var(--color-text-primary,#f8fafc)]">Chọn app để đồng bộ page</p>
            <div className="space-y-1.5 max-h-44 overflow-y-auto pr-1">
              {apps.length === 0 ? (
                <p className="text-[11px] text-[var(--color-text-muted,#7f95aa)]">
                  Chưa có app nào. Hãy bấm "Tạo app &amp; Webhook" hoặc "Đồng bộ app" trước.
                </p>
              ) : apps.map((a) => {
                const picked = String(a.app_id) === pickerAppId;
                return (
                  <div key={a.app_id} onClick={() => setPickerAppId(String(a.app_id))}
                    className={`px-2.5 py-2 rounded-xl border cursor-pointer flex items-center gap-2 transition-all select-none ${
                      picked
                        ? 'bg-[var(--color-accent-subtle,rgba(14,165,233,0.12))] border-[var(--color-accent,#0ea5e9)]'
                        : 'bg-[var(--color-bg-surface,#132235)] border-[var(--color-border,#284057)] hover:border-[var(--color-border,#284057)]'
                    }`}>
                    <div className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${picked ? 'border-[var(--color-accent,#0ea5e9)] bg-[var(--color-accent,#0ea5e9)]' : 'border-[var(--color-border,#284057)]'}`}>
                      {picked && <Check size={10} strokeWidth={3} className="text-white" />}
                    </div>
                    <span className="text-[11px] truncate min-w-0">
                      <strong className="text-[var(--color-text-primary,#f8fafc)]">{a.name || 'CRM'}</strong>
                      {' '}• App ID <span className="font-mono">{a.app_id}</span>
                      {a.mode ? ` • ${a.mode}` : ''}
                      {a.source === 'scan' ? ' • Quét từ FB' : ''}
                    </span>
                  </div>
                );
              })}
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button type="button" onClick={() => setShowAppPicker(false)}
                className="px-3 py-1.5 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] text-xs font-medium text-[var(--color-text-secondary,#cbd5e1)] rounded-xl">
                Không
              </button>
              <button type="button" onClick={confirmSyncPages} disabled={busy || !pickerAppId || apps.length === 0}
                className="px-3 py-1.5 bg-[var(--color-accent,#0ea5e9)] hover:bg-[var(--color-accent-hover,#38bdf8)] disabled:opacity-50 text-white text-xs font-bold rounded-xl flex items-center gap-1.5">
                <RefreshCw size={12} /> Đồng ý
              </button>
            </div>
          </div>
        )}

        {/* Popup mật khẩu — Facebook yêu cầu xác nhận lại */}
        {jobRunning && job.status === 'need_password' && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-2">
            <p className="text-xs text-amber-300 font-medium">Facebook yêu cầu mật khẩu để xác nhận. Mật khẩu không được lưu lại.</p>
            <div className="flex items-center gap-2">
              <input
                type="password"
                value={pwd}
                onChange={(e) => setPwd(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') submitPassword(); }}
                placeholder="Nhập mật khẩu Facebook…"
                autoFocus
                className="flex-1 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl px-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] focus:outline-none focus:border-amber-400"
              />
              <button type="button" onClick={submitPassword} disabled={!pwd}
                className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black text-xs font-bold rounded-xl flex items-center gap-1">
                <Send size={12} /> Gửi mật khẩu
              </button>
            </div>
          </div>
        )}

        {/* Popup email liên hệ — form Facebook không có email sẵn */}
        {jobRunning && job.status === 'need_email' && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-2">
            <p className="text-xs text-amber-300 font-medium">Facebook cần Email liên hệ — nhập email:</p>
            <div className="flex items-center gap-2">
              <input
                type="email"
                value={needEmail}
                onChange={(e) => setNeedEmail(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && needEmail.trim()) {
                    submitRegister('email', needEmail.trim());
                    setNeedEmail('');
                  }
                }}
                placeholder="email@cuaban.com"
                autoFocus
                className="flex-1 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl px-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] focus:outline-none focus:border-amber-400"
              />
              <button type="button" onClick={() => { submitRegister('email', needEmail.trim()); setNeedEmail(''); }}
                disabled={!needEmail.trim()}
                className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black text-xs font-bold rounded-xl">
                Gửi
              </button>
            </div>
          </div>
        )}

        {/* Popup tự đăng ký Webhooks thất bại — nhờ user làm trong Chrome */}
        {jobRunning && job.status === 'webhooks_manual' && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-2">
            <p className="text-xs text-amber-300 font-medium">{job.message || 'Hãy đăng ký đối tượng Page trong mục Webhooks trên Chrome.'}</p>
            <button type="button" onClick={() => submitRegister('webhooksDone', 'done')}
              className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold rounded-xl">Xong</button>
          </div>
        )}

        {/* Popup tự tick webhook thất bại — nhờ user tick trong Chrome */}
        {jobRunning && job.status === 'subscribe_manual' && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-2">
            <p className="text-xs text-amber-300 font-medium">{job.message || 'Hãy tick các trường webhook trong Chrome rồi bấm Xong.'}</p>
            <button type="button" onClick={() => submitRegister('subscribeDone', 'done')}
              className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold rounded-xl">Xong</button>
          </div>
        )}

        {/* Popup quốc gia + SĐT — xác minh tài khoản developer */}
        {jobRunning && job.status === 'register_info' && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-2">
            <p className="text-xs text-amber-300 font-medium">Cần xác minh tài khoản — chọn quốc gia và nhập số điện thoại:</p>
            <div className="flex items-center gap-2">
              <input type="text" value={regInfo.country} onChange={(e) => setRegInfo((s) => ({ ...s, country: e.target.value }))}
                placeholder="Quốc gia (VD: Việt Nam)"
                className="w-36 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl px-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] focus:outline-none focus:border-amber-400" />
              <input type="tel" value={regInfo.phone} onChange={(e) => setRegInfo((s) => ({ ...s, phone: e.target.value }))}
                placeholder="Số điện thoại" autoFocus
                className="flex-1 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl px-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] focus:outline-none focus:border-amber-400" />
              <button type="button" onClick={() => submitRegister('info', regInfo)} disabled={!regInfo.phone}
                className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black text-xs font-bold rounded-xl">
                Gửi
              </button>
            </div>
          </div>
        )}

        {/* Popup OTP */}
        {jobRunning && job.status === 'register_code' && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-2">
            <p className="text-xs text-amber-300 font-medium">Facebook đã gửi mã OTP — nhập mã:</p>
            <div className="flex items-center gap-2">
              <input type="text" value={regCode} onChange={(e) => setRegCode(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && regCode) submitRegister('code', regCode); }}
                placeholder="Mã OTP" autoFocus
                className="flex-1 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl px-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] focus:outline-none focus:border-amber-400" />
              <button type="button" onClick={() => submitRegister('code', regCode)} disabled={!regCode}
                className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 disabled:opacity-50 text-black text-xs font-bold rounded-xl">Gửi</button>
              <button type="button" onClick={resendSms}
                className="px-3 py-1.5 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] text-xs font-medium text-[var(--color-text-secondary,#cbd5e1)] rounded-xl">
                Gửi lại SMS
              </button>
            </div>
          </div>
        )}

        {/* Popup Accounts Center */}
        {jobRunning && job.status === 'register_ac' && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl space-y-2">
            <p className="text-xs text-amber-300 font-medium">{job.message || 'Facebook yêu cầu thêm SĐT qua Accounts Center.'}</p>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => submitRegister('ac', 'agree')}
                className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold rounded-xl">Đồng ý</button>
              <button type="button" onClick={() => submitRegister('ac', 'cancel')}
                className="px-3 py-1.5 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] text-xs font-medium text-[var(--color-text-secondary,#cbd5e1)] rounded-xl">Hủy</button>
            </div>
          </div>
        )}
        {jobRunning && job.status === 'register_ac_wait' && (
          <div className="mx-5 mt-3 p-3 bg-amber-500/10 border border-amber-500/30 rounded-xl flex items-center gap-2">
            <p className="text-xs text-amber-300 flex-1">{job.message || 'Hãy thêm số điện thoại trong cửa sổ Accounts Center.'}</p>
            <button type="button" onClick={() => submitRegister('acDone', 'done')}
              className="px-3 py-1.5 bg-amber-500 hover:bg-amber-400 text-black text-xs font-bold rounded-xl">Hoàn tất</button>
          </div>
        )}

        {/* Thông báo lỗi / thành công */}
        {errorMsg && (
          <div className="mx-5 mt-3 p-2.5 bg-red-500/10 border border-red-500/20 rounded-xl text-xs text-red-400 flex items-center gap-2">
            <AlertCircle size={15} className="shrink-0" />
            <span className="flex-1 min-w-0">{errorMsg}</span>
            <button onClick={() => setErrorMsg('')} title="Tắt thông báo"
              className="shrink-0 p-1 rounded-lg text-red-400/70 hover:text-red-300 hover:bg-red-500/10 transition-colors">
              <X size={14} />
            </button>
          </div>
        )}
        {successMsg && (
          <div className="mx-5 mt-3 p-2.5 bg-emerald-500/10 border border-emerald-500/20 rounded-xl text-xs text-emerald-400 flex items-center gap-2">
            <CheckCircle2 size={15} className="shrink-0" />
            <span className="flex-1 min-w-0">{successMsg}</span>
            <button onClick={() => setSuccessMsg('')} title="Tắt thông báo"
              className="shrink-0 p-1 rounded-lg text-emerald-400/70 hover:text-emerald-300 hover:bg-emerald-500/10 transition-colors">
              <X size={14} />
            </button>
          </div>
        )}

        {/* Các app đã tạo — liệt kê ĐỦ, box có scroll riêng nên app dưới cùng luôn xem được */}
        {apps.length > 0 && (
          <div className="mx-5 mt-3 p-2.5 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl text-[11px] text-[var(--color-text-muted,#7f95aa)]">
            <div className="flex items-center gap-2 mb-1.5">
              <Database size={13} className="shrink-0 text-[var(--color-accent,#0ea5e9)]" />
              <span className="font-semibold text-[var(--color-text-secondary,#cbd5e1)]">
                App đã tạo ({apps.length}) — app đầu là app đang dùng, viền xanh = app vừa dùng đồng bộ page
              </span>
            </div>
            <div className="space-y-1.5 max-h-32 overflow-y-auto pr-1">
              {apps.map((a, i) => (
                <div key={a.app_id || i}
                  className={`flex items-center gap-2 min-w-0 rounded-lg px-1.5 -mx-1.5 transition-all ${
                    String(a.app_id) === pageSyncAppId ? 'ring-1 ring-emerald-400/70 bg-emerald-500/10' : ''
                  }`}>
                  <span className="shrink-0 w-4 text-center font-mono text-[10px] opacity-70">{i + 1}</span>
                  <span className="truncate flex-1 min-w-0">
                    <strong className="text-[var(--color-text-primary,#f8fafc)]">{a.name || 'CRM'}</strong>
                    {' '}• App ID <span className="font-mono">{a.app_id}</span>
                    {a.mode ? ` • ${a.mode}` : ''}
                    {a.status === 'error' ? ' • Lần tạo cuối lỗi' : ''}
                    {a.source === 'scan' ? ' • Quét từ FB' : ''}
                  </span>
                  {String(a.app_id) === pageSyncAppId && (
                    <span className="shrink-0 text-[9px] px-1.5 py-0.5 rounded-full font-medium bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                      Đang dùng đồng bộ
                    </span>
                  )}
                  <button type="button" onClick={() => setAppToDelete(a)} disabled={jobRunning}
                    className="shrink-0 p-1.5 rounded-lg text-red-400 hover:bg-red-500/10 border border-transparent hover:border-red-500/30 transition-colors disabled:opacity-40"
                    title={`Xóa app "${a.name || a.app_id}" trên Facebook (Chrome tự động hóa) và dọn token page trong CRM`}>
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
    </>
  );
}
