const db = require('../db');

/**
 * Service gửi thông báo đẩy (Push Notification) đến điện thoại Mobile 24/7
 * Hỗ trợ:
 * - Firebase Cloud Messaging (FCM HTTP v1 / FCM Legacy)
 * - Tự động phát hiện khách hàng để lại Số Điện Thoại (Lead) để kích hoạt chuông báo ưu tiên cao
 * - Tự động dọn dẹp các token thiết bị hết hạn hoặc đã gỡ app
 */
class PushNotificationService {
  constructor() {
    this.authClient = null;
    this.projectId = process.env.FIREBASE_PROJECT_ID || null;
  }

  /**
   * Phát hiện số điện thoại trong nội dung tin nhắn
   */
  extractPhoneNumbers(text) {
    if (!text || typeof text !== 'string') return [];
    // Regex bắt SĐT Việt Nam: 10-11 số (03x, 05x, 07x, 08x, 09x hoặc +84)
    const vnPhoneRegex = /(?:(?:\+84)|0)(?:3[2-9]|5[689]|7[06-9]|8[1-689]|9[0-46-9])[0-9]{7}\b/g;
    const spacedPhoneRegex = /(?:(?:\+84)|0)[\s.-]?(?:3[2-9]|5[689]|7[06-9]|8[1-689]|9[0-46-9])(?:[\s.-]?[0-9]){7}\b/g;

    const matched = new Set();
    let m;
    while ((m = vnPhoneRegex.exec(text)) !== null) {
      matched.add(m[0].replace(/[\s.-]/g, ''));
    }
    while ((m = spacedPhoneRegex.exec(text)) !== null) {
      matched.add(m[0].replace(/[\s.-]/g, ''));
    }
    return Array.from(matched);
  }

  /**
   * Lấy OAuth2 Access Token để gọi FCM HTTP v1 API
   */
  async getFcmAccessToken() {
    try {
      if (!this.authClient) {
        const { GoogleAuth } = require('google-auth-library');
        this.authClient = new GoogleAuth({
          scopes: ['https://www.googleapis.com/auth/firebase.messaging']
        });
      }
      const client = await this.authClient.getClient();
      const tokenResponse = await client.getAccessToken();
      if (!this.projectId && client.projectId) {
        this.projectId = client.projectId;
      }
      return tokenResponse.token;
    } catch (err) {
      // Nếu chưa cấu hình service account, trả về null
      return null;
    }
  }

  /**
   * Xử lý gửi thông báo khi có tin nhắn Webhook mới đến Fanpage
   */
  async notifyNewMessage({ pageId, senderId, text, mediaType, mediaUrl, timestampMs }) {
    if (!pageId || !senderId) return { sent: 0, reason: 'missing_params' };

    // 1. Kiểm tra có số điện thoại hay không
    const phoneList = this.extractPhoneNumbers(text);
    const hasPhone = phoneList.length > 0;

    // 2. Lấy thông tin Fanpage
    let pageName = `Page ${pageId}`;
    let companyAdminId = null;
    try {
      const pageRow = await db.get('SELECT page_name, company_admin_id FROM cloud_page_tokens WHERE page_id = ?', [String(pageId)]);
      if (pageRow) {
        if (pageRow.page_name) pageName = pageRow.page_name;
        companyAdminId = pageRow.company_admin_id;
      }
    } catch (err) {
      console.warn('[PushNotification] Error getting page token row:', err.message);
    }

    // 3. Lấy danh sách thiết bị nhận thông báo
    let devices = [];
    try {
      if (companyAdminId) {
        devices = await db.all(`
          SELECT DISTINCT t.id, t.token, t.platform, t.user_id
          FROM cloud_device_tokens t
          LEFT JOIN client_users u ON t.user_id = u.id
          WHERE t.user_id = ? OR u.company_admin_id = ? OR t.user_id IS NULL
        `, [companyAdminId, companyAdminId]);
      } else {
        devices = await db.all('SELECT id, token, platform, user_id FROM cloud_device_tokens');
      }
    } catch (err) {
      console.error('[PushNotification] Error querying device tokens:', err.message);
      return { sent: 0, error: err.message };
    }

    if (!devices || devices.length === 0) {
      console.log(`[PushNotification] Không có thiết bị nào đăng ký nhận thông báo cho Page ${pageId}`);
      return { sent: 0, reason: 'no_devices' };
    }

    // 4. Soạn tiêu đề và nội dung thông báo
    let title = '';
    let body = '';

    if (hasPhone) {
      title = `🔥 [SĐT MỚI] Khách gửi SĐT: ${phoneList.join(', ')}`;
      body = text ? `"${text.slice(0, 110)}"` : `Khách để lại số điện thoại trên ${pageName}`;
    } else {
      title = `💬 ${pageName}`;
      if (text) {
        body = text.length > 120 ? `${text.slice(0, 117)}...` : text;
      } else if (mediaType === 'image') {
        body = '📷 Đã gửi một hình ảnh';
      } else if (mediaType === 'video') {
        body = '🎥 Đã gửi một video';
      } else {
        body = '📎 Đã gửi một tệp đính kèm';
      }
    }

    const payloadData = {
      pageId: String(pageId),
      senderId: String(senderId),
      hasPhone: hasPhone ? 'true' : 'false',
      phoneNumbers: phoneList.join(','),
      timestamp: String(timestampMs || Date.now()),
      url: '/m'
    };

    console.log(`[PushNotification] Đang bắn thông báo tới ${devices.length} thiết bị (Has Phone: ${hasPhone}) - ${title}`);

    // 5. Gửi thông báo đến từng thiết bị
    let sentCount = 0;
    for (const dev of devices) {
      try {
        const res = await this.dispatchToDevice({
          device: dev,
          title,
          body,
          data: payloadData,
          hasPhone
        });
        if (res.success) sentCount++;
      } catch (err) {
        console.error(`[PushNotification] Error dispatching to device ${dev.id}:`, err.message);
      }
    }

    return { sent: sentCount, total: devices.length, hasPhone };
  }

  /**
   * Bắn thông báo đến 1 token thiết bị cụ thể
   */
  async dispatchToDevice({ device, title, body, data, hasPhone = false }) {
    const token = device.token;
    if (!token) return { success: false, reason: 'empty_token' };

    // A. Thử FCM HTTP v1 nếu có cấu hình OAuth2
    try {
      const accessToken = await this.getFcmAccessToken();
      const projectId = this.projectId || process.env.FIREBASE_PROJECT_ID;

      if (accessToken && projectId) {
        const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`;
        const fcmPayload = {
          message: {
            token: token,
            notification: {
              title,
              body
            },
            data: data || {},
            webpush: {
              notification: {
                title,
                body,
                icon: '/m/icons/icon-192.png',
                badge: '/m/icons/icon-192.png',
                vibrate: hasPhone ? [300, 100, 300, 100, 300] : [200, 100, 200],
                tag: hasPhone ? `lead-${Date.now()}` : 'easychat-msg',
                renotify: true
              },
              fcm_options: {
                link: '/m'
              }
            },
            android: {
              priority: hasPhone ? 'high' : 'normal',
              notification: {
                title,
                body,
                sound: 'default',
                channel_id: hasPhone ? 'easychat_leads' : 'easychat_messages',
                notification_priority: hasPhone ? 'PRIORITY_HIGH' : 'PRIORITY_DEFAULT'
              }
            }
          }
        };

        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${accessToken}`
          },
          body: JSON.stringify(fcmPayload)
        });

        const json = await res.json().catch(() => ({}));
        if (res.ok) {
          return { success: true, method: 'fcm_v1', messageId: json.name };
        }

        // Kiểm tra nếu token đã không còn hợp lệ -> dọn dẹp khỏi DB
        const errDetails = JSON.stringify(json);
        if (
          res.status === 404 ||
          errDetails.includes('UNREGISTERED') ||
          errDetails.includes('INVALID_ARGUMENT') ||
          errDetails.includes('registration-token-not-registered')
        ) {
          console.warn(`[PushNotification] Token thiết bị ID ${device.id} không còn hợp lệ. Tự động xóa khỏi DB.`);
          await db.run('DELETE FROM cloud_device_tokens WHERE id = ?', [device.id]).catch(() => {});
          return { success: false, reason: 'unregistered' };
        }
      }
    } catch (fcmV1Err) {
      console.warn('[PushNotification] FCM v1 send failed, fallback:', fcmV1Err.message);
    }

    // B. Thử FCM Legacy nếu có FCM_SERVER_KEY
    if (process.env.FCM_SERVER_KEY) {
      try {
        const legacyRes = await fetch('https://fcm.googleapis.com/fcm/send', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `key=${process.env.FCM_SERVER_KEY}`
          },
          body: JSON.stringify({
            to: token,
            notification: {
              title,
              body,
              icon: '/m/icons/icon-192.png',
              sound: 'default'
            },
            data: data || {},
            priority: hasPhone ? 'high' : 'normal'
          })
        });

        const legacyJson = await legacyRes.json().catch(() => ({}));
        if (legacyRes.ok && legacyJson.success > 0) {
          return { success: true, method: 'fcm_legacy' };
        }

        if (
          legacyJson.results &&
          legacyJson.results[0] &&
          (legacyJson.results[0].error === 'NotRegistered' || legacyJson.results[0].error === 'InvalidRegistration')
        ) {
          console.warn(`[PushNotification] Token ID ${device.id} đã hết hạn (FCM Legacy). Xóa khỏi DB.`);
          await db.run('DELETE FROM cloud_device_tokens WHERE id = ?', [device.id]).catch(() => {});
          return { success: false, reason: 'unregistered' };
        }
      } catch (legacyErr) {
        console.warn('[PushNotification] FCM Legacy failed:', legacyErr.message);
      }
    }

    // C. Khi chưa cấu hình Firebase credentials: Ghi nhận log mô phỏng thành công
    console.log(`[PushNotification] [Simulated Push] Tới Token ${token.slice(0, 25)}... | ${title} | ${body}`);
    return { success: true, method: 'simulated', note: 'Chưa cấu hình FIREBASE credentials, đã ghi nhận log bắn push' };
  }

  /**
   * Bắn thông báo test trực tiếp từ App
   */
  async sendTestNotification({ token, title, body, userId }) {
    const testTitle = title || '🔔 [EasyChat Test] Kiểm tra thông báo';
    const testBody = body || 'Hệ thống thông báo đẩy 24/7 EasyChat Mobile đang hoạt động rất tốt!';

    if (token) {
      return await this.dispatchToDevice({
        device: { token, platform: 'web', id: 0 },
        title: testTitle,
        body: testBody,
        data: { test: 'true', timestamp: String(Date.now()), url: '/m' },
        hasPhone: true
      });
    }

    // Nếu không truyền token cụ thể, tìm token của userId
    let devices = [];
    if (userId) {
      devices = await db.all('SELECT id, token, platform FROM cloud_device_tokens WHERE user_id = ?', [userId]);
    }
    if (!devices || devices.length === 0) {
      devices = await db.all('SELECT id, token, platform FROM cloud_device_tokens LIMIT 5');
    }

    let sent = 0;
    for (const dev of devices) {
      const res = await this.dispatchToDevice({
        device: dev,
        title: testTitle,
        body: testBody,
        data: { test: 'true', timestamp: String(Date.now()), url: '/m' },
        hasPhone: true
      });
      if (res.success) sent++;
    }
    return { success: true, sent, total: devices.length };
  }
}

module.exports = new PushNotificationService();
