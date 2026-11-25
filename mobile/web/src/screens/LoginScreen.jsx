import { useState } from 'react';

export default function LoginScreen({ onAuthenticated }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const submit = async (event) => {
    event.preventDefault();
    if (loading) return;
    setError('');
    setLoading(true);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && data.user) {
        onAuthenticated(data.user);
        return;
      }
      setError(data.message || 'Đăng nhập không thành công.');
    } catch {
      setError('Không thể kết nối máy chủ. Kiểm tra mạng hoặc máy trực CRM.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex min-h-dvh flex-col justify-center bg-slate-50 px-6">
      <div className="safe-top" />
      <div className="mb-10 text-center">
        <div className="text-3xl font-bold text-slate-900">
          Easy<span className="text-sky-600">Chat</span>
        </div>
        <div className="mt-1 text-sm text-slate-500">Quản lý hội thoại Fanpage</div>
      </div>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <label className="mb-1 block text-sm text-slate-600" htmlFor="username">
            Tên đăng nhập
          </label>
          <input
            id="username"
            type="text"
            autoComplete="username"
            required
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            className="w-full rounded-xl border border-slate-200 bg-white px-3 py-3 text-base text-slate-900 outline-none focus:border-sky-500"
            placeholder="Tên đăng nhập của bạn"
          />
        </div>
        <div>
          <label className="mb-1 block text-sm text-slate-600" htmlFor="password">
            Mật khẩu
          </label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="w-full rounded-xl border border-slate-200 bg-white px-3 py-3 text-base text-slate-900 outline-none focus:border-sky-500"
            placeholder="Mật khẩu"
          />
        </div>
        {error ? (
          <div className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-600">
            {error}
          </div>
        ) : null}
        <button
          type="submit"
          disabled={loading}
          className="w-full rounded-xl bg-sky-600 px-4 py-3 text-base font-semibold text-white disabled:opacity-60"
        >
          {loading ? 'Đang đăng nhập…' : 'Đăng nhập'}
        </button>
      </form>
      <p className="mt-8 text-center text-xs text-slate-400">
        Phiên bản đầu — chỉ xem & trả lời hội thoại Fanpage
      </p>
    </div>
  );
}
