import { useCallback, useEffect, useState } from 'react';
import { apiFetch, setUnauthorizedHandler } from './services/api.js';
import { useMobileSocket } from './controllers/useMobileSocket.js';
import LoginScreen from './views/screens/LoginScreen.jsx';
import ThreadsScreen from './views/screens/ThreadsScreen.jsx';
import ChatScreen from './views/screens/ChatScreen.jsx';
import SettingsScreen from './views/screens/SettingsScreen.jsx';
import CampaignScreen from './views/screens/CampaignScreen.jsx';
import AccountsScreen from './views/screens/AccountsScreen.jsx';
import { registerServiceWorker, requestAndRegisterPush } from './services/pushManager.js';

export default function App() {
  const [sessionUser, setSessionUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [view, setView] = useState({ name: 'threads' });

  const { connected, socketRef, lastEvent } = useMobileSocket(Boolean(sessionUser));

  const checkSession = useCallback(async () => {
    try {
      const res = await apiFetch('/api/auth/me');
      const json = await res.json().catch(() => ({}));
      setSessionUser(res.ok && json.success ? json.user : null);
    } catch {
      setSessionUser(null);
    } finally {
      setAuthLoading(false);
    }
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setSessionUser(null);
      setView({ name: 'threads' });
    });
    checkSession();
  }, [checkSession]);

  useEffect(() => {
    if (sessionUser) {
      registerServiceWorker().catch(() => {});
      if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
        requestAndRegisterPush(sessionUser.id).catch(() => {});
      }
    }
  }, [sessionUser]);

  const handleLogout = useCallback(() => {
    setSessionUser(null);
    setView({ name: 'threads' });
  }, []);

  if (authLoading) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-slate-950">
        <div className="text-center">
          <div className="mb-3 text-2xl font-bold text-sky-400">EasyChat</div>
          <div className="text-sm text-slate-500">Đang kiểm tra phiên đăng nhập…</div>
        </div>
      </div>
    );
  }

  if (!sessionUser) {
    return <LoginScreen onAuthenticated={setSessionUser} />;
  }

  if (view.name === 'chat' && view.thread) {
    return (
      <ChatScreen
        thread={view.thread}
        user={sessionUser}
        connected={connected}
        socketRef={socketRef}
        lastEvent={lastEvent}
        onBack={() => setView({ name: 'threads' })}
      />
    );
  }

  if (view.name === 'settings') {
    return (
      <SettingsScreen
        user={sessionUser}
        connected={connected}
        onLogout={handleLogout}
        onBack={() => setView({ name: 'threads' })}
        onOpenCampaigns={() => setView({ name: 'campaigns' })}
        onOpenAccounts={() => setView({ name: 'accounts' })}
      />
    );
  }

  if (view.name === 'campaigns') {
    return <CampaignScreen lastEvent={lastEvent} onBack={() => setView({ name: 'settings' })} />;
  }

  if (view.name === 'accounts') {
    return <AccountsScreen onBack={() => setView({ name: 'settings' })} />;
  }

  return (
    <ThreadsScreen
      user={sessionUser}
      connected={connected}
      lastEvent={lastEvent}
      onOpenThread={(thread) => setView({ name: 'chat', thread })}
      onOpenSettings={() => setView({ name: 'settings' })}
    />
  );
}
