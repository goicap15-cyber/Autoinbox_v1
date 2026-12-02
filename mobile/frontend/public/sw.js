/* EasyChat Mobile - Service Worker cho Web Push & Thông báo đẩy 24/7 */

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Lắng nghe sự kiện Push từ Cloud Server (Meta Webhook -> FCM / WebPush)
self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch (_) {
      payload = { title: 'EasyChat Mobile', body: event.data.text() };
    }
  }

  // Tương thích cả định dạng FCM HTTP v1 lẫn custom payload
  const notification = payload.notification || {};
  const data = payload.data || {};

  const title = notification.title || payload.title || 'EasyChat';
  const body = notification.body || payload.body || 'Bạn có tin nhắn mới từ khách hàng';
  const isLead = data.hasPhone === 'true' || data.hasPhone === true || Boolean(payload.hasPhone);

  const options = {
    body,
    icon: '/m/icons/icon-192.png',
    badge: '/m/icons/icon-192.png',
    vibrate: isLead ? [300, 100, 300, 100, 300, 100, 300] : [200, 100, 200],
    tag: isLead ? `lead-${Date.now()}` : 'easychat-msg',
    renotify: true,
    requireInteraction: isLead, // Khách để lại SĐT -> giữ thông báo cho đến khi user bấm vào
    data: {
      url: data.url || payload.url || '/m',
      pageId: data.pageId || payload.pageId,
      senderId: data.senderId || payload.senderId,
      isLead
    }
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

// Xử lý khi người dùng chạm vào thông báo trên điện thoại
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const targetUrl = event.notification.data?.url || '/m';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      // Nếu đã có tab /m đang mở, kích hoạt focus vào tab đó
      for (const client of clientList) {
        if (client.url.includes('/m') && 'focus' in client) {
          return client.focus();
        }
      }
      // Nếu chưa có, mở cửa sổ / tab mới
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
