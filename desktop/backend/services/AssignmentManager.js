const db = require('../database/db');
const ConversationRepository = require('../repositories/ConversationRepository');
const PhoneCaptureService = require('./PhoneCaptureService');

class AssignmentManager {
  constructor(database = db) {
    this.db = database;
  }

  // Gán nhân viên phụ trách độc quyền cho một hội thoại
  assignThread(threadId, userId) {
    const thread = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(threadId);
    if (!thread) {
      return { success: false, error: 'Không tìm thấy hội thoại' };
    }

    if (thread.assigned_user_id && thread.assigned_user_id !== userId) {
      const current = this.db.prepare('SELECT username FROM users WHERE id = ?').get(thread.assigned_user_id);
      return {
        success: false,
        error: `Hội thoại đã được phân công cho nhân viên: ${current?.username}`
      };
    }

    this.db.prepare(`
      UPDATE threads
      SET assigned_user_id = ?, status = 'ASSIGNED'
      WHERE id = ?
    `).run(userId, threadId);

    return { success: true, thread_id: threadId, assigned_user_id: userId };
  }

  // Nhân viên hoàn thành hội thoại (đánh dấu Đã chốt)
  completeThread(threadId) {
    this.db.prepare(`
      UPDATE threads SET status = 'COMPLETED' WHERE id = ?
    `).run(threadId);
    return { success: true, thread_id: threadId, status: 'COMPLETED' };
  }

  // Lấy danh sách hội thoại theo tab/filter
  getThreadsByFilter(userId, role, tab = 'ALL', sourceFilter = 'all', companyId = userId, companyRole = 'EMPLOYEE', username = '') {
    const capTsMs = Date.now() + 60000;
    let query = `
      SELECT t.*, c.nickname, c.phone, c.phone_source, c.phone_captured_at, c.email, c.address, c.tags, c.lead_captured, c.avatar_url, c.profile_url,
        s.source_type, s.display_name AS source_name, s.status AS source_status, s.external_id AS source_external_id,
        s.created_at AS source_created_at, a.created_at AS account_created_at, pc_sel.message_timestamp_ms AS phone_msg_ts,
        c.status_id, ls.name AS status_name, ls.color AS status_color, r.due_at AS reminder_due_at, r.note AS reminder_note, r.status AS reminder_status, t.unread_manual,
        (SELECT MAX(m.timestamp_ms) FROM messages m WHERE m.thread_id = t.id AND m.timestamp_ms > 0 AND m.timestamp_ms <= ${capTsMs}) AS last_msg_ts
      FROM threads t
      LEFT JOIN inbox_sources s ON s.id = t.source_id
      LEFT JOIN accounts a ON a.id = COALESCE(t.account_id, s.owner_account_id)
      LEFT JOIN contacts c ON c.thread_id = t.id
      LEFT JOIN contact_phone_captures pc_sel ON pc_sel.id = c.phone_capture_id
      LEFT JOIN lead_statuses ls ON ls.id = c.status_id
      LEFT JOIN conversation_reminders r ON r.id = (
        SELECT r2.id FROM conversation_reminders r2
        WHERE r2.thread_id = t.id AND r2.status = 'active'
        ORDER BY r2.due_at ASC, r2.id DESC
        LIMIT 1
      )
    `;
    const params = [];
    const where = [
      'a.id IS NOT NULL',
      '(t.source_id IS NULL OR s.id IS NOT NULL)',
    ];

    if (role !== 'ADMIN') {
      where.push('a.company_id = ?');
      params.push(companyId);
      if (companyRole !== 'ADMIN') {
        where.push('EXISTS (SELECT 1 FROM account_user_assignments aua WHERE aua.account_id=a.id AND aua.user_id=?)');
        params.push(userId);
      }
    }

    if (tab === 'WAITING') {
      where.push("COALESCE(t.inbox_folder, 'INBOX') IN ('MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE')");
      where.push('t.archived_at IS NULL');
    } else {
      // Every normal CRM view is the accepted inbox only. Message requests
      // remain exclusively in WAITING until an outgoing reply promotes them.
      where.push("COALESCE(t.inbox_folder, 'INBOX') = 'INBOX'");
      if (tab === 'ASSIGNED') {
        where.push('t.status = ? AND t.assigned_user_id = ?');
        params.push('ASSIGNED', userId);
      } else if (tab === 'UNPROCESSED') {
        where.push('t.status = ?');
        params.push('UNPROCESSED');
        // "Chưa xử lý" chỉ hội thoại có tin từ 00:00 giờ máy hôm nay; julianday
        // chuẩn hóa cả 2 định dạng UTC trong last_activity (như ORDER BY dưới).
        const midnight = new Date();
        midnight.setHours(0, 0, 0, 0);
        where.push('julianday(t.last_activity) >= julianday(?)');
        params.push(midnight.toISOString());
      } else if (tab === 'COMPLETED') {
        where.push('t.status = ?');
        params.push('COMPLETED');
      } else if (companyRole !== 'ADMIN' && role !== 'ADMIN') {
        // Tab ALL: staff chỉ thấy thread của mình + chưa xử lý; admin thấy tất cả
        where.push('(t.assigned_user_id = ? OR t.status = ?)');
        params.push(userId, 'UNPROCESSED');
      }
    }

    if (sourceFilter && sourceFilter !== 'all' && sourceFilter !== 'ALL') {
      if (sourceFilter === 'personal_messenger' || sourceFilter === 'page_messenger') {
        where.push('s.source_type = ?');
        params.push(sourceFilter);
      } else {
        where.push('t.source_id = ?');
        params.push(sourceFilter);
      }
    }

    if (where.length) query += ' WHERE ' + where.join(' AND ');
    // Sắp xếp chuẩn theo Facebook Messenger:
    // 1. Nhóm Ghim (pinned = 1) đứng đầu theo pinned_at DESC.
    // 2. Hội thoại có tin nhắn / preview thật đứng trên hội thoại vỏ rỗng.
    // 3. Sắp xếp thuần theo thời gian hoạt động tin nhắn mới nhất (MAX(last_msg_ts, last_activity)) DESC,
    //    bất kể đã đọc hay chưa đọc để tin nhắn mới vừa đến / vừa gửi luôn nhảy thẳng lên đầu.
    const hasRealPreviewSql = `(COALESCE(last_msg_ts, 0) > 0 OR (t.last_message IS NOT NULL AND TRIM(t.last_message) != '' AND LOWER(TRIM(t.last_message)) NOT IN ('chưa có tin nhắn', 'no messages yet') AND LOWER(TRIM(t.last_message)) NOT LIKE 'messages and calls are%end-to-end encrypt%' AND LOWER(TRIM(t.last_message)) NOT LIKE 'tin nhắn và cuộc gọi được bảo mật%'))`;
    const effectiveTsSql = `CASE WHEN COALESCE(t.is_unread, 0) = 0 AND COALESCE(t.unread_manual, 0) != 1 AND COALESCE(last_msg_ts, 0) > 0 AND (COALESCE(CAST(strftime('%s', t.last_activity) AS INTEGER) * 1000, 0) - COALESCE(last_msg_ts, 0)) > 300000 THEN COALESCE(last_msg_ts, 0) ELSE MAX(COALESCE(last_msg_ts, 0), COALESCE(CAST(strftime('%s', t.last_activity) AS INTEGER) * 1000, 0)) END`;
    query += ` ORDER BY CASE WHEN COALESCE(t.pinned, 0) = 1 THEN 0 ELSE 1 END ASC, CASE WHEN COALESCE(t.pinned, 0) = 1 THEN COALESCE(t.pinned_at, '9999') ELSE '' END DESC, CASE WHEN COALESCE(t.pinned, 0) = 1 THEN 0 WHEN ${hasRealPreviewSql} THEN 0 ELSE 1 END ASC, CASE WHEN COALESCE(t.pinned, 0) = 1 THEN 0 ELSE ${effectiveTsSql} END DESC, t.id DESC`;
    const rows = this.db.prepare(query).all(...params);
    const parseStoredActMs = (raw) => {
      const txt = String(raw || '').trim();
      if (!txt) return 0;
      const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(txt)
        ? `${txt.replace(' ', 'T')}Z`
        : txt;
      const ms = Date.parse(iso);
      return (Number.isFinite(ms) && ms > 0 && ms <= capTsMs) ? ms : 0;
    };
    for (const row of rows) {
      const maxTs = Number(row.last_msg_ts || 0);
      const storedActMs = parseStoredActMs(row.last_activity);
      const bestTs = (Number(row.is_unread || 0) === 0 && Number(row.unread_manual || 0) !== 1 && maxTs > 0 && storedActMs - maxTs > 300000)
        ? maxTs
        : Math.max(maxTs > 0 ? maxTs : 0, storedActMs);
      if (bestTs > 0) {
        if (maxTs > 0) row.last_msg_ts = bestTs;
        row.last_activity = new Date(bestTs).toISOString();
      }
    }

    // Preview kiểu Messenger: chỉ truy vấn đúng 1 tin mới nhất cho các thread thiếu preview
    // và ghi bù vào bảng threads để các lần gọi sau tốn 0ms.
    const isPlaceholderPreview = (v) => {
      const s = String(v || '').trim();
      return !s || s === 'Chưa có tin nhắn';
    };
    const needPreview = rows.filter((r) => isPlaceholderPreview(r.last_message) && Number(r.last_msg_ts || 0) > 0);
    if (needPreview.length) {
      const getLatestStmt = this.db.prepare(`
        SELECT content, media_type FROM messages
        WHERE thread_id = ?
        ORDER BY timestamp_ms DESC, id DESC
        LIMIT 1
      `);
      let healPreviewStmt = null;
      try {
        if (!this.db.readonly) {
          healPreviewStmt = this.db.prepare('UPDATE threads SET last_message = ? WHERE id = ?');
        }
      } catch (_) {}
      for (const row of needPreview) {
        const m = getLatestStmt.get(String(row.id));
        if (!m) continue;
        let resolvedPreview = null;
        if (m.media_type && m.media_type !== 'text') {
          const label = { image: 'Ảnh', video: 'Video', voice: 'Voice', file: 'File', call: 'Cuộc gọi' }[m.media_type] || m.media_type;
          resolvedPreview = `[${label}]`;
        } else if (m.content) {
          resolvedPreview = String(m.content).slice(0, 200);
        }
        if (resolvedPreview) {
          row.last_message = resolvedPreview;
          if (healPreviewStmt) {
            try { healPreviewStmt.run(resolvedPreview, String(row.id)); } catch (_) {}
          }
        }
      }
    }

    // Ẩn các hội thoại cá nhân vỏ rỗng (0 tin nhắn trong DB) khi:
    // 1) Chỉ là thông báo kết bạn / kết nối Messenger hệ thống ("You're now friends with...", "You're now connected on Messenger", "Facebook user" rỗng), HOẶC
    // 2) Là vỏ UID cũ (/messages/t/<uid>) hoặc vỏ E2EE rỗng bị trùng tên khách trên cùng tài khoản với một hội thoại ĐÃ CÓ tin nhắn thật (vd Nguyễn Bảo Long: UID 100034206860298 0 tin vs E2EE 1411372724455599 20 tin).
    const activePersonalNamesByAcc = new Set();
    for (const row of rows) {
      const isPage = row.source_type === 'page_messenger' || String(row.source_id || '').startsWith('src_page_');
      if (isPage) continue;
      if (Number(row.last_msg_ts || 0) > 0) {
        const normName = String(row.contact_name || '').trim().toLocaleLowerCase('vi-VN');
        if (normName && normName !== 'khách hàng' && normName !== 'facebook user' && normName !== 'người dùng facebook') {
          activePersonalNamesByAcc.add(`${String(row.account_id || '')}::${normName}`);
        }
      }
    }

    const SYSTEM_SHELL_PREVIEW_RE = /^(?:các bạn hiện đã (?:được kết nối trên messenger|là bạn bè)|bạn và .{1,80} hiện đã là bạn bè|you(?:'re| are) now (?:connected on messenger|friends with .{1,80})|this chat is now (?:secured with )?end-to-end encrypt(?:ed|ion)\.?|messages and calls are (?:secured with )?end-to-end encrypt(?:ed|ion)\.?|this is the official chat with meta business support\b.*)$/i;
    const filteredRows = rows.filter((row) => {
      if (Number(row.pinned || 0) === 1) return true;
      const isPage = row.source_type === 'page_messenger' || String(row.source_id || '').startsWith('src_page_');
      if (isPage) return true;
      if (Number(row.last_msg_ts || 0) > 0) return true;

      const preview = String(row.last_message || '').trim();
      const normName = String(row.contact_name || '').trim().toLocaleLowerCase('vi-VN');
      if (SYSTEM_SHELL_PREVIEW_RE.test(preview)) return false;
      if ((normName === 'facebook user' || normName === 'người dùng facebook') && isPlaceholderPreview(preview)) {
        return false;
      }
      if (normName && activePersonalNamesByAcc.has(`${String(row.account_id || '')}::${normName}`)) {
        return false;
      }
      return true;
    });

    return filteredRows;
  }
}

module.exports = new AssignmentManager();
module.exports.AssignmentManager = AssignmentManager;
