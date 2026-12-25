import { useState, useEffect, useCallback, useRef } from 'react';
import { useSocket } from '../controllers/index.js';

export function useAuthAndLicense({ onUserChanged } = {}) {
  const [licenseStatus, setLicenseStatus] = useState(null);
  const [licenseBannerDismissed, setLicenseBannerDismissed] = useState(false);
  const [sessionUser, setSessionUser] = useState(null);
  const sessionUserIdRef = useRef(null);
  const accountsRef = useRef([]);
  const [authLoading, setAuthLoading] = useState(true);
  const { socket, isConnected } = useSocket(Boolean(sessionUser));

  const checkSession = useCallback(async () => {
    try {
      const res = await fetch('/api/auth/me');
      const json = await res.json().catch(() => ({}));
      setSessionUser(res.ok && json.success ? json.user : null);
    } catch {
      setSessionUser(null);
    } finally {
      setAuthLoading(false);
    }
  }, []);

  useEffect(() => { checkSession(); }, [checkSession]);


  useEffect(() => {
    const nextUserId = sessionUser?.id ?? null;
    if (sessionUserIdRef.current !== nextUserId) {
      onUserChanged?.();
    }
    sessionUserIdRef.current = nextUserId;
  }, [sessionUser?.id]);

  const licenseRequest = useRef(0);
  const checkLicenseStatus = useCallback(async () => {
    const request = ++licenseRequest.current;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch('/api/license/status', { signal: controller.signal });
      const json = await res.json().catch(() => ({}));
      if (request !== licenseRequest.current) return;
      if (res.ok && json.success && json.data) {
        setLicenseStatus(json.data);
      } else {
        setLicenseStatus({
          isLicensed: false,
          reason: json.code || 'LICENSE_CHECK_FAILED',
          message: json.message || 'Không thể kiểm tra bản quyền.'
        });
      }
    } catch (e) {
      if (request !== licenseRequest.current) return;
      console.warn('Failed to check license status:', e);
      // Never leave the desktop shell on an infinite loading screen. This
      // does not bypass licensing: the existing lock screen still prevents
      // CRM use until a valid status is returned.
      setLicenseStatus({
        isLicensed: false,
        reason: e?.name === 'AbortError' ? 'LICENSE_CHECK_TIMEOUT' : 'LICENSE_CHECK_FAILED',
        message: e?.name === 'AbortError'
          ? 'Máy chủ bản quyền phản hồi quá lâu. Vui lòng thử lại.'
          : 'Không thể kết nối để kiểm tra bản quyền.'
      });
    } finally {
      clearTimeout(timeout);
    }
  }, []);

  useEffect(() => {
    localStorage.removeItem('crm_license_key');
    setLicenseStatus(null);
    if (sessionUser) checkLicenseStatus();
    return () => { licenseRequest.current++; };
  }, [checkLicenseStatus, sessionUser]);

  const [appUpdateStatus, setAppUpdateStatus] = useState(null);
  const [updateBannerDismissedVersion, setUpdateBannerDismissedVersion] = useState(null);

  useEffect(() => {
    if (!sessionUser) return;
    const runCheck = () => {
      fetch('/api/app-update/check', { method: 'POST' })
        .then((r) => r.json())
        .then((d) => { if (d?.status) setAppUpdateStatus(d.status); })
        .catch(() => {});
    };
    fetch('/api/app-update/status')
      .then((r) => r.json())
      .then((d) => { if (d?.status) setAppUpdateStatus(d.status); })
      .catch(() => {});
    const timer = setTimeout(runCheck, 3000);
    // Tự động kiểm tra định kỳ mỗi 30 giây & khi cửa sổ được focus để không cần đóng app vẫn hiện bản mới ngay
    const interval = setInterval(runCheck, 30 * 1000);
    const onFocus = () => runCheck();
    window.addEventListener('focus', onFocus);
    return () => {
      clearTimeout(timer);
      clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [sessionUser]);

  useEffect(() => {
    if (appUpdateStatus?.state === 'restarting') {
      const reloadTimer = setTimeout(() => {
        window.location.reload();
      }, 900);
      return () => clearTimeout(reloadTimer);
    }
  }, [appUpdateStatus?.state]);

  useEffect(() => {
    if (!socket) return;
    const onUpdateStatus = (st) => {
      if (st) setAppUpdateStatus(st);
    };
    socket.on?.('app_update_status', onUpdateStatus);
    return () => socket.off?.('app_update_status', onUpdateStatus);
  }, [socket]);

  return {
    sessionUser,
    setSessionUser,
    sessionUserIdRef,
    authLoading,
    licenseStatus,
    setLicenseStatus,
    licenseBannerDismissed,
    setLicenseBannerDismissed,
    checkSession,
    checkLicenseStatus,
    appUpdateStatus,
    setAppUpdateStatus,
    updateBannerDismissedVersion,
    setUpdateBannerDismissedVersion,
    socket,
    isConnected,
  };
}
