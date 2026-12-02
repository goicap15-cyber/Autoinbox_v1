import { useState } from 'react';
import { apiFetch } from '../../services/api.js';
import { getNotificationPermission, requestAndRegisterPush, sendLocalTestNotification } from '../../services/pushManager.js';

function MenuRow({ icon, label, hint, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-center gap-3 px-4 py-3.5 text-left active:bg-slate-50"
    >
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-sky-50 text-sky-600">
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-medium text-slate-800">{label}</span>
        {hint ? <span className="block text-[11px] text-slate-400">{hint}</span> : null}
      </span>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="shrink-0 text-slate-300">
        <path d="M9 6l6 6-6 6" />
      </svg>
    </button>
  );
}

export default function SettingsScreen({ user, connected, onLogout, onBack, onOpenCampaigns, onOpenAccounts }) {
  const [permission, setPermission] = useState(() => getNotificationPermission());
  const [isRegistering, setIsRegistering] = useState(false);
  const [testSent, setTestSent] = useState(false);

  const handleEnablePush = async () => {
    setIsRegistering(true);
    try {
      const res = await requestAndRegisterPush(user?.id);
      if (res.permission) {
        setPermission(res.permission);
      }
    } finally {
      setIsRegistering(false);
    }
  };

  const handleTestNotification = async () => {
    setTestSent(true);
    await sendLocalTestNotification();
    setTimeout(() => setTestSent(false), 3000);
  };

  const logout = async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      /* cookie vẫn bị xóa ở client kèm revoke phía server khi có thể */
    }
    onLogout();
  };

  return (
    <div className="min-h-dvh bg-slate-50">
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
        <div className="text-[15px] font-semibold text-slate-900">Cài đặt</div>
      </header>

      <main className="px-4 py-5">
        <div className="rounded-2xl border border-slate-200 bg-white p-4">
          <div className="text-lg font-semibold text-slate-900">{user?.username}</div>
          <div className="mt-1 text-sm text-slate-500">
            Vai trò: {user?.company_role === 'EMPLOYEE' ? 'Nhân viên' : 'Quản trị'}
          </div>
        </div>

        <div className="mt-4 divide-y divide-slate-100 overflow-hidden rounded-2xl border border-slate-200 bg-white">
          <MenuRow
            onClick={onOpenCampaigns}
            label="Chiến dịch"
            hint="Theo dõi tiến độ, tạm dừng / tiếp tục / hủy"
            icon={(
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M22 2L11 13" /><path d="M22 2l-7 20-4-9-9-4 20-7z" />
              </svg>
            )}
          />
          <MenuRow
            onClick={onOpenAccounts}
            label="Tài khoản & Fanpage"
            hint="Máy trực đang chạy, trạng thái token từng page"
            icon={(
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" />
                <rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" />
              </svg>
            )}
          />
        </div>

        <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="flex h-7 w-7 items-center justify-center rounded-full bg-amber-50 text-amber-600">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
                  <path d="M13.73 21a2 2 0 0 1-3.46 0" />
                </svg>
              </span>
              <span className="text-[14px] font-medium text-slate-800">Thông báo đẩy 24/7 (FCM)</span>
            </div>
            <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${
              permission === 'granted'
                ? 'bg-emerald-50 text-emerald-600'
                : permission === 'denied'
                ? 'bg-red-50 text-red-600'
                : 'bg-amber-50 text-amber-600'
            }`}>
              {permission === 'granted' ? 'Đã bật' : permission === 'denied' ? 'Bị chặn' : 'Chưa bật'}
            </span>
          </div>

          <p className="mt-2 text-xs text-slate-500 leading-relaxed">
            Nhận thông báo khi khách nhắn tin và chuông báo đặc biệt khi có <strong>Số Điện Thoại (Lead)</strong>, hoạt động 24/24 ngay cả khi tắt máy PC văn phòng.
          </p>

          <div className="mt-3 flex gap-2">
            {permission !== 'granted' ? (
              <button
                type="button"
                disabled={isRegistering}
                onClick={handleEnablePush}
                className="flex-1 rounded-xl bg-sky-600 px-3 py-2 text-xs font-medium text-white shadow-sm active:bg-sky-700 disabled:opacity-50"
              >
                {isRegistering ? 'Đang kích hoạt...' : 'Bật thông báo ngay'}
              </button>
            ) : (
              <button
                type="button"
                onClick={handleTestNotification}
                className="flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-medium text-slate-700 active:bg-slate-100"
              >
                {testSent ? '✓ Đã bắn thông báo test!' : 'Gửi thông báo thử nghiệm'}
              </button>
            )}
          </div>
        </div>

        <div className="mt-4 rounded-2xl border border-slate-200 bg-white p-4">
          <div className="flex items-center justify-between">
            <span className="text-sm text-slate-700">Kết nối máy chủ CRM</span>
            <span className={`text-sm font-medium ${connected ? 'text-emerald-600' : 'text-red-600'}`}>
              {connected ? 'Đã kết nối' : 'Mất kết nối'}
            </span>
          </div>
          <p className="mt-2 text-xs text-slate-400">
            Khi mất kết nối, điện thoại không nhận tin mới realtime — mở lại app hoặc kiểm tra máy CRM.
          </p>
        </div>

        <button
          type="button"
          onClick={logout}
          className="mt-6 w-full rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-base font-medium text-red-600 active:bg-red-100"
        >
          Đăng xuất
        </button>

        <p className="mt-8 text-center text-xs text-slate-400">EasyChat Mobile v0.2.0 · Adsup</p>
      </main>
    </div>
  );
}
