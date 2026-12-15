import React, { useState } from 'react';
import { X, ExternalLink, RefreshCw, Trash2, Monitor, Layers, KeyRound, Check } from 'lucide-react';

export default function AccountCardList({
  accountActionError,
  accounts,
  deletingId,
  displayActionId,
  handleChromeDisplayChange,
  handleDeleteAccount,
  handleRefreshCookie,
  handleStartChrome,
  inboxSources,
  isCompanyAdmin,
  loading,
  onAccountsUpdated,
  refreshingCookieId,
  setSelectedAccountForPages,
  startingId,
}) {
  const [editingCredsId, setEditingCredsId] = useState(null);
  const [credLoginId, setCredLoginId] = useState('');
  const [credPassword, setCredPassword] = useState('');
  const [credTwoFa, setCredTwoFa] = useState('');
  const [credSaving, setCredSaving] = useState(false);
  const [credError, setCredError] = useState('');
  const [editingPinId, setEditingPinId] = useState(null);
  const [pinInput, setPinInput] = useState('');
  const [pinSaving, setPinSaving] = useState(false);
  const [pinError, setPinError] = useState('');

  const openPinEditor = (acc) => {
    if (editingPinId === acc.id) {
      setEditingPinId(null);
      setPinError('');
      return;
    }
    setEditingPinId(acc.id);
    setPinInput('');
    setPinError('');
  };

  const handleSavePin = async (acc) => {
    if (pinSaving) return;
    const cleanPin = String(pinInput || '').trim();
    if (!/^\d{6}$/.test(cleanPin)) {
      setPinError('Mã PIN Messenger phải gồm đúng 6 chữ số.');
      return;
    }
    setPinSaving(true);
    setPinError('');
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(acc.id)}/messenger-pin`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: cleanPin }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setPinError(data?.error || `Không lưu được mã PIN (${res.status}).`);
        return;
      }
      setEditingPinId(null);
      setPinInput('');
      onAccountsUpdated?.();
    } catch (_) {
      setPinError('Lỗi kết nối máy chủ khi lưu mã PIN.');
    } finally {
      setPinSaving(false);
    }
  };

  const handleClearPin = async (acc) => {
    if (pinSaving) return;
    setPinSaving(true);
    setPinError('');
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(acc.id)}/messenger-pin`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setPinError(data?.error || `Không xóa được mã PIN (${res.status}).`);
        return;
      }
      setEditingPinId(null);
      setPinInput('');
      onAccountsUpdated?.();
    } catch (_) {
      setPinError('Lỗi kết nối máy chủ khi xóa mã PIN.');
    } finally {
      setPinSaving(false);
    }
  };

  const openCredsEditor = (acc) => {
    if (editingCredsId === acc.id) {
      setEditingCredsId(null);
      setCredError('');
      return;
    }
    setEditingCredsId(acc.id);
    setCredLoginId(acc.fb_login_id || acc.email || String(acc.id || ''));
    setCredPassword('');
    setCredTwoFa('');
    setCredError('');
  };

  const handleSaveCreds = async (acc) => {
    if (credSaving) return;
    setCredSaving(true);
    setCredError('');
    try {
      const payload = { login_id: credLoginId.trim() };
      if (credPassword.trim() || !acc.has_saved_password) {
        payload.password = credPassword;
      }
      if (credTwoFa.trim()) {
        payload.twofa_secret = credTwoFa.trim();
      }
      const res = await fetch(`/api/accounts/${encodeURIComponent(acc.id)}/login-credentials`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setCredError(data?.error || `Không lưu được thông tin đăng nhập (${res.status}).`);
        return;
      }
      setEditingCredsId(null);
      setCredPassword('');
      setCredTwoFa('');
      onAccountsUpdated?.();
    } catch (_) {
      setCredError('Lỗi kết nối máy chủ khi lưu thông tin tự đăng nhập.');
    } finally {
      setCredSaving(false);
    }
  };

  const handleClearCreds = async (acc) => {
    if (credSaving) return;
    setCredSaving(true);
    setCredError('');
    try {
      const res = await fetch(`/api/accounts/${encodeURIComponent(acc.id)}/login-credentials`, {
        method: 'DELETE',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setCredError(data?.error || 'Không xóa được thông tin tự đăng nhập.');
        return;
      }
      setEditingCredsId(null);
      setCredPassword('');
      setCredTwoFa('');
      onAccountsUpdated?.();
    } catch (_) {
      setCredError('Lỗi kết nối máy chủ khi xóa thông tin tự đăng nhập.');
    } finally {
      setCredSaving(false);
    }
  };

  return (
    <>
      {/* Danh sách tài khoản cá nhân */}
      {accountActionError && (
        <div className="text-[11px] text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2">
          {accountActionError}
        </div>
      )}
      {loading ? (
        <div className="py-8 text-center text-slate-500 text-xs flex items-center justify-center gap-2">
          <RefreshCw size={14} className="animate-spin" /> Đang tải danh sách...
        </div>
      ) : accounts.length === 0 ? (
        <div className="py-8 text-center text-slate-500 text-xs">
          {isCompanyAdmin
            ? 'Chưa có tài khoản Facebook kết nối. Bấm "+ Thêm tài khoản Facebook" để kết nối tài khoản đầu tiên.'
            : 'Admin doanh nghiệp chưa cấp tài khoản Facebook cho bạn.'}
        </div>
      ) : (
        <div className="space-y-2.5">
          {accounts.map((acc) => {
            const isCheckpoint = acc.status === 'CHECKPOINT';
            const isConnected = acc.is_extension_connected === true;
            const isCookieDie = !isConnected && (acc.cookie_status === 'DIE' || isCheckpoint);
            const isCookieLive = isConnected || acc.cookie_status === 'LIVE';
            const isChromeVisible = acc.is_chrome_running === true && acc.chrome_display_mode === 'VISIBLE';
            const isChangingDisplay = displayActionId === String(acc.id);
            const isRefreshingThisCookie = refreshingCookieId === acc.id;
            const isEditingCreds = editingCredsId === acc.id;
            return (
              <div
                key={acc.id}
                className={`p-3.5 rounded-lg border ${
                  isCheckpoint
                    ? 'bg-slate-950 border-red-500/40'
                    : isCookieDie
                    ? 'bg-slate-950 border-amber-500/40'
                    : 'bg-slate-950 border-slate-800'
                }`}
              >
                <div className="flex items-start gap-3 min-w-0">
                  <div className="relative w-10 h-10 shrink-0 overflow-hidden rounded-full bg-slate-800 text-slate-300 font-semibold text-xs flex items-center justify-center border border-slate-700/50">
                    {(acc.name || 'F').charAt(0).toUpperCase()}
                    {acc.avatar_url && (
                      <img
                        src={acc.avatar_url}
                        alt=""
                        className="absolute inset-0 h-full w-full object-cover"
                        onError={(event) => {
                          event.currentTarget.style.display = 'none';
                        }}
                      />
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h4 className="text-xs font-semibold text-slate-100 break-words">
                      {acc.name || 'Tài khoản Facebook'}
                    </h4>
                    <div className="text-[10px] text-slate-500 font-mono mt-0.5 break-all">ID: {acc.id}</div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                          isConnected
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                            : 'bg-slate-500/10 text-slate-400 border border-slate-500/20'
                        }`}
                      >
                        {isConnected ? 'Đã kết nối' : 'Chưa kết nối'}
                      </span>
                      {isCookieLive && (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/25"
                          title="Cookie đã lưu còn sống — tự động nạp ngầm khi mở lại app mà không cần mở Chrome"
                        >
                          Cookie Live
                        </span>
                      )}
                      {isCookieDie && (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-amber-500/15 text-amber-300 border border-amber-500/35"
                          title="Cookie đã hết hạn hoặc Facebook ngắt kết nối — hãy bấm Lấy cookie mới"
                        >
                          Cookie Die · Cần lấy mới
                        </span>
                      )}
                      {acc.is_chrome_running && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-sky-500/10 text-sky-400 border border-sky-500/20">
                          {isChromeVisible ? 'Chrome hiển thị' : 'Đang chạy ngầm'}
                        </span>
                      )}
                      {acc.has_saved_password && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-indigo-500/10 text-indigo-300 border border-indigo-500/25">
                          {acc.has_saved_2fa ? 'Tự đăng nhập + 2FA' : 'Tự đăng nhập'}
                        </span>
                      )}
                      {acc.e2ee_pin_required ? (
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                            acc.e2ee_pin_reason === 'invalid_pin'
                              ? 'bg-red-500/15 text-red-300 border border-red-500/35'
                              : 'bg-amber-500/15 text-amber-300 border border-amber-500/35'
                          }`}
                          title={
                            acc.e2ee_pin_reason === 'invalid_pin'
                              ? 'Mã PIN 6 số đã lưu không đúng — hãy nhập lại hoặc bấm Hiện Chrome để điền thủ công'
                              : 'Chrome đang yêu cầu nhập mã PIN 6 số để khôi phục lịch sử mã hóa — bấm Hiện Chrome để nhập hoặc lưu PIN tại đây'
                          }
                        >
                          {acc.e2ee_pin_reason === 'invalid_pin' ? 'Mã PIN 6 số không đúng' : 'Chưa nhập mã PIN · Tạm dừng cào'}
                        </span>
                      ) : acc.has_e2ee_pin ? (
                        <span
                          className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-emerald-500/10 text-emerald-300 border border-emerald-500/25"
                          title="Đã lưu mã PIN Messenger 6 số — tự động điền khi Chrome yêu cầu"
                        >
                          Đã lưu mã PIN
                        </span>
                      ) : null}
                      {isCheckpoint && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded font-medium bg-red-500/10 text-red-400 border border-red-500/20">
                          Checkpoint / 2FA
                        </span>
                      )}
                    </div>
                    {acc.e2ee_pin_required && (
                      <div className={`mt-2 text-[11px] rounded-md px-2.5 py-1.5 border ${
                        acc.e2ee_pin_reason === 'invalid_pin'
                          ? 'bg-red-500/10 text-red-300 border-red-500/25'
                          : 'bg-amber-500/10 text-amber-200 border-amber-500/25'
                      }`}>
                        {acc.e2ee_pin_reason === 'invalid_pin'
                          ? 'Mã PIN 6 số không khớp với Messenger. Hãy bấm Hiện Chrome để tự nhập lại mã PIN.'
                          : 'Chrome đang hiện thông báo Thiếu lịch sử chat / Nhập mã PIN 6 số. Hệ thống đang tạm dừng cào lịch sử cho tài khoản này — hãy bấm Hiện Chrome để nhập mã PIN (cảnh báo sẽ tự tắt và tiếp tục cào sau khi nhập xong).'}
                      </div>
                    )}
                  </div>
                </div>

                <div className="mt-3 pt-3 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <Monitor size={14} className={isChromeVisible ? 'text-sky-400' : 'text-slate-500'} />
                    <span className="text-[11px] text-slate-300">Hiện Chrome</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isChromeVisible}
                      aria-label={`${isChromeVisible ? 'Ẩn' : 'Hiện'} Chrome của ${acc.name || acc.id}`}
                      title={isChromeVisible ? 'OFF: Ẩn cửa sổ Chrome' : 'ON: Mở Chrome ra màn hình'}
                      onClick={() => handleChromeDisplayChange(acc, !isChromeVisible)}
                      disabled={isChangingDisplay || deletingId === acc.id}
                      className={`relative inline-flex h-6 w-12 shrink-0 items-center rounded-full border transition-colors disabled:opacity-40 ${
                        isChromeVisible ? 'bg-sky-500 border-sky-400' : 'bg-slate-800 border-slate-700'
                      }`}
                    >
                      <span
                        className={`absolute text-[8px] font-bold ${
                          isChromeVisible ? 'left-1 text-white' : 'right-1 text-slate-400'
                        }`}
                      >
                        {isChangingDisplay ? '...' : isChromeVisible ? 'ON' : 'OFF'}
                      </span>
                      <span
                        className={`h-4 w-4 rounded-full bg-white shadow transition-transform ${
                          isChromeVisible ? 'translate-x-7' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0 ml-auto">
                    {isCompanyAdmin && (
                      <button
                        type="button"
                        onClick={() => openCredsEditor(acc)}
                        className={`px-2.5 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors border ${
                          isEditingCreds || acc.has_saved_password
                            ? 'bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-300 border-indigo-500/35'
                            : 'bg-slate-900 hover:bg-slate-800 text-slate-300 border-slate-700/60'
                        }`}
                        title="Lưu thông tin đăng nhập mã hóa để tự động đăng nhập lại khi phiên Facebook hết hạn"
                      >
                        <KeyRound size={12} />
                        <span>Tự đăng nhập</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setSelectedAccountForPages(acc)}
                      className="px-2.5 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors border bg-sky-500/10 hover:bg-sky-500/20 text-sky-400 border-sky-500/30"
                      title="Quản lý và mở các Fanpage của tài khoản này"
                    >
                      <Layers size={13} />
                      <span>Fanpage</span>
                      {inboxSources.filter(
                        (s) => s.source_type === 'page_messenger' && String(s.owner_account_id) === String(acc.id)
                      ).length > 0 && (
                        <span className="px-1.5 py-0.2 rounded-full text-[10px] font-bold bg-sky-500/25 text-sky-200">
                          {
                            inboxSources.filter(
                              (s) => s.source_type === 'page_messenger' && String(s.owner_account_id) === String(acc.id)
                            ).length
                          }
                        </span>
                      )}
                    </button>

                    {isCookieDie && handleRefreshCookie ? (
                      <button
                        type="button"
                        onClick={() => handleRefreshCookie(acc.id)}
                        disabled={isRefreshingThisCookie || startingId === acc.id || deletingId === acc.id || isChangingDisplay}
                        title="Cookie cũ đã hết hạn — mở Chrome đăng nhập lại nick này để lưu cookie mới và tự ẩn chạy ngầm"
                        className={`px-3 py-1.5 rounded-md text-xs font-semibold flex items-center gap-1.5 transition-colors border disabled:opacity-50 ${
                          isCheckpoint
                            ? 'bg-red-600 hover:bg-red-500 text-white border-red-500'
                            : 'bg-amber-600 hover:bg-amber-500 text-white border-amber-500'
                        }`}
                      >
                        {isRefreshingThisCookie ? <RefreshCw size={13} className="animate-spin" /> : <ExternalLink size={13} />}
                        <span>{isRefreshingThisCookie ? 'Đang mở lấy cookie...' : 'Lấy cookie mới'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleStartChrome(acc.id)}
                        disabled={startingId === acc.id || deletingId === acc.id || isChangingDisplay || isConnected}
                        title={isConnected ? 'Tài khoản đã kết nối ngầm bằng Cookie Live' : 'Nạp cookie đã lưu và kết nối ngầm'}
                        className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 transition-colors border disabled:opacity-50 ${
                          isCheckpoint
                            ? 'bg-red-600 hover:bg-red-500 text-white border-red-500'
                            : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700/60'
                        }`}
                      >
                        {startingId === acc.id ? <RefreshCw size={13} className="animate-spin" /> : <ExternalLink size={13} />}
                        <span>
                          {startingId === acc.id
                            ? 'Đang nạp cookie...'
                            : isConnected
                            ? 'Đã kết nối'
                            : isCompanyAdmin
                            ? 'Kết nối Facebook'
                            : 'Kết nối'}
                        </span>
                      </button>
                    )}
                    {isCompanyAdmin && (
                      <button
                        type="button"
                        onClick={() => handleDeleteAccount(acc)}
                        disabled={deletingId === acc.id || startingId === acc.id || isChangingDisplay}
                        aria-label={`Xóa tài khoản ${acc.name || acc.id}`}
                        title="Xóa tài khoản khỏi CRM"
                        className="p-1.5 rounded-md text-red-400 bg-red-500/10 hover:bg-red-500/20 border border-red-500/20 transition-colors disabled:opacity-50"
                      >
                        {deletingId === acc.id ? <RefreshCw size={13} className="animate-spin" /> : <Trash2 size={13} />}
                      </button>
                    )}
                  </div>
                </div>

                {editingPinId === acc.id && (
                  <div className="mt-3 pt-3 border-t border-slate-800 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-amber-300 flex items-center gap-1.5">
                        <KeyRound size={12} /> Mã PIN Messenger (6 chữ số) — Tự điền khi Chrome yêu cầu khôi phục lịch sử E2EE
                      </span>
                      <button
                        type="button"
                        onClick={() => setEditingPinId(null)}
                        className="text-slate-500 hover:text-slate-300"
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        type="password"
                        inputMode="numeric"
                        maxLength={6}
                        value={pinInput}
                        onChange={(e) => setPinInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                        placeholder={acc.has_e2ee_pin ? '•••••• (nhập lại để đổi PIN)' : 'Nhập đúng 6 chữ số mã PIN'}
                        className="flex-1 bg-slate-900 text-slate-100 text-xs px-2.5 py-1.5 rounded border border-slate-700 focus:outline-none focus:border-amber-500 font-mono tracking-widest"
                      />
                      <button
                        type="button"
                        disabled={pinSaving || pinInput.length !== 6}
                        onClick={() => handleSavePin(acc)}
                        className="px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-semibold flex items-center gap-1"
                      >
                        <Check size={12} />
                        <span>{pinSaving ? 'Đang lưu...' : 'Lưu PIN'}</span>
                      </button>
                      {acc.has_e2ee_pin && (
                        <button
                          type="button"
                          disabled={pinSaving}
                          onClick={() => handleClearPin(acc)}
                          className="px-2.5 py-1.5 rounded bg-red-500/15 hover:bg-red-500/25 text-red-300 border border-red-500/30 text-xs font-medium disabled:opacity-50"
                        >
                          Xóa PIN
                        </button>
                      )}
                    </div>
                    {pinError && <p className="text-[11px] text-red-400">{pinError}</p>}
                  </div>
                )}

                {/* Form cấu hình tự động đăng nhập lại (mã hóa AES-256-GCM) */}
                {isCompanyAdmin && isEditingCreds && (
                  <div className="mt-3 pt-3 border-t border-slate-800 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-indigo-300 flex items-center gap-1.5">
                        <KeyRound size={12} /> Thông tin tự đăng nhập Facebook (mã hóa cục bộ)
                      </span>
                      <button
                        type="button"
                        onClick={() => setEditingCredsId(null)}
                        className="text-slate-500 hover:text-slate-300"
                      >
                        <X size={13} />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <div>
                        <label className="text-[10px] text-slate-400 block mb-0.5">Email / SĐT / UID đăng nhập</label>
                        <input
                          type="text"
                          value={credLoginId}
                          onChange={(e) => setCredLoginId(e.target.value)}
                          placeholder="Email, SĐT hoặc UID Facebook"
                          className="w-full bg-slate-900 text-slate-100 text-xs px-2.5 py-1.5 rounded border border-slate-700 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] text-slate-400 block mb-0.5">Mật khẩu Facebook</label>
                        <input
                          type="password"
                          value={credPassword}
                          onChange={(e) => setCredPassword(e.target.value)}
                          placeholder={acc.has_saved_password ? '•••••••• (để trống nếu giữ nguyên)' : 'Nhập mật khẩu Facebook'}
                          className="w-full bg-slate-900 text-slate-100 text-xs px-2.5 py-1.5 rounded border border-slate-700 focus:outline-none focus:border-indigo-500"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="text-[10px] text-slate-400 block mb-0.5">
                        Mã khóa 2FA Base32 (tùy chọn — dùng tự sinh mã 6 số)
                      </label>
                      <input
                        type="text"
                        value={credTwoFa}
                        onChange={(e) => setCredTwoFa(e.target.value)}
                        placeholder={acc.has_saved_2fa ? 'Đã lưu khóa 2FA (nhập mã mới nếu muốn thay)' : 'VD: JBSW Y3DP EHPK 3PXP...'}
                        className="w-full bg-slate-900 text-slate-100 text-xs font-mono px-2.5 py-1.5 rounded border border-slate-700 focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                    {credError && <p className="text-[11px] text-red-400">{credError}</p>}
                    <div className="flex items-center justify-between gap-2 pt-1">
                      {acc.has_saved_password ? (
                        <button
                          type="button"
                          disabled={credSaving}
                          onClick={() => handleClearCreds(acc)}
                          className="px-2.5 py-1 rounded text-[11px] text-red-400 hover:bg-red-500/10 border border-red-500/20 disabled:opacity-40"
                        >
                          Xóa thông tin đã lưu
                        </button>
                      ) : (
                        <span className="text-[10px] text-slate-500">
                          Nếu gặp CAPTCHA/checkpoint, Chrome sẽ tự hiện để bạn xác nhận.
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={credSaving || (!acc.has_saved_password && !credPassword.trim())}
                        onClick={() => handleSaveCreds(acc)}
                        className="px-3 py-1 rounded text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white flex items-center gap-1 disabled:opacity-40"
                      >
                        <Check size={12} /> {credSaving ? 'Đang lưu...' : 'Lưu'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
