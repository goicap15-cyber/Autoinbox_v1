const db = require('../db');
const pushNotificationService = require('./pushNotificationService');

class CloudRelayService {
  /**
   * Lưu hoặc cập nhật Page Token trên Cloud Server
   */
  async registerPageToken({ pageId, pageName, accessToken, companyAdminId }) {
    if (!pageId || !accessToken) throw new Error('Thiếu pageId hoặc accessToken');
    const sql = `
      INSERT INTO cloud_page_tokens (page_id, page_name, access_token, company_admin_id)
      VALUES (?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        page_name = COALESCE(VALUES(page_name), page_name),
        access_token = VALUES(access_token),
        company_admin_id = COALESCE(VALUES(company_admin_id), company_admin_id),
        updated_at = CURRENT_TIMESTAMP
    `;
    return await db.run(sql, [String(pageId), pageName || null, String(accessToken).trim(), companyAdminId || null]);
  }

  /**
   * Lấy Page Token từ CSDL Cloud
   */
  async getPageToken(pageId) {
    if (!pageId) return null;
    return await db.get('SELECT * FROM cloud_page_tokens WHERE page_id = ? LIMIT 1', [String(pageId)]);
  }

  /**
   * Liệt kê tất cả Page Tokens
   */
  async listPageTokens(companyAdminId) {
    if (companyAdminId) {
      return await db.all('SELECT page_id, page_name, company_admin_id, updated_at FROM cloud_page_tokens WHERE company_admin_id = ?', [companyAdminId]);
    }
    return await db.all('SELECT page_id, page_name, company_admin_id, updated_at FROM cloud_page_tokens ORDER BY updated_at DESC');
  }

  /**
   * Ingest Webhook Event từ Meta (chạy 24/24 khi có tin nhắn mới gửi đến Page)
   */
  async ingestWebhookEvent(payload) {
    if (!payload || payload.object !== 'page' || !Array.isArray(payload.entry)) {
      return { ingested: 0 };
    }

    let count = 0;
    for (const entry of payload.entry) {
      const pageId = String(entry.id || '');
      const messaging = Array.isArray(entry.messaging) ? entry.messaging : [];

      for (const event of messaging) {
        if (!event.message || !event.sender || !event.recipient) continue;

        const fbMessageId = String(event.message.mid || `mid_${Date.now()}_${Math.random()}`);
        const senderId = String(event.sender.id || '');
        const recipientId = String(event.recipient.id || '');
        const text = event.message.text || null;
        const timestampMs = Number(event.timestamp) || Date.now();
        const isOutgoing = senderId === pageId ? 1 : 0;

        let mediaType = 'text';
        let mediaUrl = null;
        if (Array.isArray(event.message.attachments) && event.message.attachments.length > 0) {
          const firstAtt = event.message.attachments[0];
          mediaType = firstAtt.type || 'image';
          mediaUrl = firstAtt.payload?.url || null;
        }

        const sql = `
          INSERT IGNORE INTO cloud_messages_cache
            (fb_message_id, page_id, sender_id, recipient_id, content, media_type, media_url, is_outgoing, timestamp_ms)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        try {
          await db.run(sql, [fbMessageId, pageId, senderId, recipientId, text, mediaType, mediaUrl, isOutgoing, timestampMs]);
          count++;

          // Kích hoạt bắn thông báo đẩy FCM tới điện thoại nếu là tin nhắn đến từ khách hàng
          if (!isOutgoing) {
            pushNotificationService.notifyNewMessage({
              pageId,
              senderId,
              text,
              mediaType,
              mediaUrl,
              timestampMs
            }).catch(err => {
              console.error('[CloudRelay] Lỗi khi bắn push notification:', err.message);
            });
          }
        } catch (err) {
          console.error('[CloudRelay] Error inserting message cache:', err.message);
        }
      }
    }
    return { ingested: count };
  }

  /**
   * Gửi tin nhắn Fanpage trực tiếp qua Meta Graph API (24/24 từ Mobile không cần PC bật)
   */
  async sendPageMessage({ pageId, recipientPsid, text, mediaUrl, mediaType }) {
    const pageRecord = await this.getPageToken(pageId);
    if (!pageRecord || !pageRecord.access_token) {
      throw new Error(`Fanpage ${pageId} chưa đăng ký Access Token trên Cloud Server`);
    }

    const token = pageRecord.access_token;
    const url = `https://graph.facebook.com/v21.0/me/messages?access_token=${encodeURIComponent(token)}`;

    let messagePayload;
    if (text) {
      messagePayload = { text: String(text) };
    } else if (mediaUrl) {
      messagePayload = {
        attachment: {
          type: mediaType || 'image',
          payload: { url: mediaUrl, is_reusable: true }
        }
      };
    } else {
      throw new Error('Nội dung tin nhắn không được để trống');
    }

    const body = {
      recipient: { id: String(recipientPsid) },
      messaging_type: 'RESPONSE',
      message: messagePayload
    };

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.error) {
      const errMsg = json.error?.message || `HTTP ${res.status}: Không thể gửi tin nhắn qua Meta API`;
      throw new Error(errMsg);
    }

    const fbMessageId = String(json.message_id || `mid_out_${Date.now()}`);
    const nowMs = Date.now();

    // Cache tin nhắn vừa gửi đi vào cloud_messages_cache
    try {
      await db.run(`
        INSERT IGNORE INTO cloud_messages_cache
          (fb_message_id, page_id, sender_id, recipient_id, content, media_type, media_url, is_outgoing, timestamp_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
      `, [fbMessageId, String(pageId), String(pageId), String(recipientPsid), text || null, mediaType || 'text', mediaUrl || null, nowMs]);
    } catch (_) {}

    return {
      success: true,
      messageId: fbMessageId,
      recipientId: json.recipient_id || recipientPsid
    };
  }

  /**
   * Lấy tin nhắn mới từ Cloud Cache (cho Mobile đọc và PC đồng bộ về khi mở máy)
   */
  async getRecentMessages({ pageId, sinceTimestamp = 0, limit = 50 }) {
    let sql = 'SELECT * FROM cloud_messages_cache WHERE 1=1';
    const params = [];

    if (pageId) {
      sql += ' AND page_id = ?';
      params.push(String(pageId));
    }
    if (sinceTimestamp > 0) {
      sql += ' AND timestamp_ms > ?';
      params.push(Number(sinceTimestamp));
    }

    sql += ' ORDER BY timestamp_ms ASC LIMIT ?';
    params.push(Math.min(200, Math.max(1, Number(limit) || 50)));

    return await db.all(sql, params);
  }

  /**
   * Lưu Token thiết bị di động (FCM token)
   */
  async saveDeviceToken({ userId, token, platform = 'android' }) {
    if (!token) throw new Error('Token không được để trống');
    const sql = `
      INSERT INTO cloud_device_tokens (user_id, token, platform)
      VALUES (?, ?, ?)
      ON DUPLICATE KEY UPDATE
        user_id = COALESCE(VALUES(user_id), user_id),
        platform = VALUES(platform),
        updated_at = CURRENT_TIMESTAMP
    `;
    return await db.run(sql, [userId || null, String(token).trim(), platform]);
  }
}

module.exports = new CloudRelayService();
