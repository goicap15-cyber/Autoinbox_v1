import { apiFetch } from './api.js';

const STORAGE_KEY_TOKEN = 'easychat_device_push_token';

/**
 * Kiểm tra xem trình duyệt / WebView có hỗ trợ Service Worker & Thông báo đẩy hay không
 */
export function isPushNotificationSupported() {
  return typeof window !== 'undefined' && 'serviceWorker' in navigator && 'Notification' in window;
}

/**
 * Lấy trạng thái cấp quyền thông báo hiện tại
 * @returns {'granted' | 'denied' | 'default' | 'unsupported'}
 */
export function getNotificationPermission() {
  if (!isPushNotificationSupported()) return 'unsupported';
  return Notification.permission;
}

/**
 * Đăng ký Service Worker /m/sw.js
 */
export async function registerServiceWorker() {
  if (!isPushNotificationSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' });
    await navigator.serviceWorker.ready;
    return reg;
  } catch (err) {
    console.warn('[PushManager] Không thể đăng ký Service Worker:', err);
    return null;
  }
}

/**
 * Lấy hoặc sinh một Token định danh cho thiết bị này
 */
function getOrCreateDeviceId() {
  let token = localStorage.getItem(STORAGE_KEY_TOKEN);
  if (!token) {
    const rand = Math.random().toString(36).substring(2, 12);
    token = `web_${Date.now()}_${rand}`;
    localStorage.setItem(STORAGE_KEY_TOKEN, token);
  }
  return token;
}

/**
 * Yêu cầu quyền thông báo và đăng ký Device Token lên Cloud Relay Server
 */
export async function requestAndRegisterPush(userId = null) {
  if (!isPushNotificationSupported()) {
    return { success: false, reason: 'unsupported' };
  }

  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      return { success: false, permission, reason: 'denied_or_dismissed' };
    }

    // Đăng ký Service Worker
    const reg = await registerServiceWorker();

    // Lấy device token (WebPush Subscription hoặc persistent device token)
    let deviceToken = getOrCreateDeviceId();

    // Nếu hỗ trợ WebPush PushManager
    if (reg && reg.pushManager) {
      try {
        const existingSub = await reg.pushManager.getSubscription();
        if (existingSub) {
          deviceToken = JSON.stringify(existingSub);
        }
      } catch (_) {}
    }

    // Đăng ký token lên Cloud Server qua endpoint proxy của CRM
    try {
      await apiFetch('/api/cloud/devices/register-token', {
        method: 'POST',
        body: JSON.stringify({
          token: deviceToken,
          platform: 'web',
          userId: userId || null
        })
      });
    } catch (apiErr) {
      console.warn('[PushManager] Không thể đồng bộ token lên Cloud Relay:', apiErr.message);
    }

    return { success: true, permission, token: deviceToken };
  } catch (err) {
    console.error('[PushManager] Lỗi đăng ký push:', err);
    return { success: false, error: err.message };
  }
}

/**
 * Gửi thông báo thử nghiệm
 */
export async function sendLocalTestNotification() {
  if (!isPushNotificationSupported() || Notification.permission !== 'granted') {
    return false;
  }

  try {
    const reg = await navigator.serviceWorker.ready.catch(() => null);
    const title = '🔥 [EasyChat Test] Khách để lại SĐT: 0912.345.678';
    const options = {
      body: 'Nguyễn Văn A: "Shop ơi tư vấn mình mẫu này với nhé!"',
      icon: '/m/icons/icon-192.png',
      badge: '/m/icons/icon-192.png',
      vibrate: [300, 100, 300, 100, 300],
      tag: `test-lead-${Date.now()}`,
      renotify: true,
      data: { url: '/m', isLead: true }
    };

    if (reg && typeof reg.showNotification === 'function') {
      await reg.showNotification(title, options);
    } else {
      new Notification(title, options);
    }
    return true;
  } catch (err) {
    console.error('[PushManager] Lỗi bắn thông báo test:', err);
    return false;
  }
}
