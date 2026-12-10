/**
 * leadExtractor.js
 * Trích xuất Email và số điện thoại di động từ nội dung tin nhắn. Số điện
 * thoại được ủy quyền cho vietnamPhone.js (spec 035) - danh sách đầu số
 * chính xác thay vì regex phỏng đoán theo thập phân - nên các giá trị trả
 * về đã là dạng normalized (10 số, không phải chuỗi gốc regex khớp được).
 * server.js's own inbound pipeline dùng PhoneCaptureService trực tiếp để
 * lưu bằng chứng/provenance; export này giữ lại cho bất kỳ nơi nào khác chỉ
 * cần quét nhanh phones/emails.
 */
const { findPhoneNumbers } = require('./vietnamPhone');

// Regex Email chuẩn RFC
const EMAIL_REGEX = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
const ASSET_EMAIL_FALSE_POSITIVE_RE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|mp4|mov|avi|webm|mkv|mp3|wav|css|js|map)$/i;

/**
 * Trích xuất danh sách SĐT (normalized) & Email từ chuỗi nội dung tin nhắn
 * @param {string} content - Nội dung tin nhắn cần phân tích
 * @returns {{ phones: string[], emails: string[] }}
 */
function extractLeadInfo(content) {
  if (!content || typeof content !== 'string') {
    return { phones: [], emails: [] };
  }

  const phones = [...new Set(findPhoneNumbers(content).map((match) => match.normalized))];
  const emails = [...new Set(
    [...content.matchAll(EMAIL_REGEX)]
      .map((m) => String(m[0] || '').trim())
      .filter((e) => e && !ASSET_EMAIL_FALSE_POSITIVE_RE.test(e))
  )];

  return { phones, emails };
}

/**
 * Tự động lưu Email đầu tiên bắt được từ tin nhắn khách gửi vào bảng contacts
 * theo đúng nguyên tắc fill-only giống SĐT (chỉ tự điền khi ô Email đang trống,
 * không ghi đè email nhân viên đã tự nhập/sửa tay).
 *
 * @param {import('better-sqlite3').Database} database
 * @param {{ threadId: string, contactName?: string | null, content: string }} params
 * @returns {{ emails: string[], savedEmail: string | null, changed: boolean }}
 */
function captureContactEmailIfEmpty(database, { threadId, contactName = null, content } = {}) {
  const { emails } = extractLeadInfo(content);
  if (!database || !threadId || emails.length === 0) {
    return { emails, savedEmail: null, changed: false };
  }
  const tid = String(threadId);
  const threadRow = database.prepare('SELECT id, contact_name FROM threads WHERE id = ?').get(tid);
  if (!threadRow) {
    return { emails, savedEmail: null, changed: false };
  }
  const existing = database.prepare('SELECT email, name FROM contacts WHERE thread_id = ?').get(tid);
  const currentEmail = existing?.email ? String(existing.email).trim() : '';
  if (currentEmail) {
    return { emails, savedEmail: currentEmail, changed: false };
  }
  const candidateEmail = emails[0].trim().toLowerCase();
  if (!candidateEmail) {
    return { emails, savedEmail: null, changed: false };
  }
  const cleanCandidateName = (contactName && String(contactName).trim() && String(contactName).trim() !== 'Khách hàng')
    ? String(contactName).trim()
    : ((threadRow.contact_name && String(threadRow.contact_name).trim()) || 'Khách hàng');

  database.prepare(`
    INSERT INTO contacts (thread_id, name, email, lead_captured)
    VALUES (?, ?, ?, 1)
    ON CONFLICT(thread_id) DO UPDATE SET
      email = CASE
        WHEN contacts.email IS NULL OR TRIM(contacts.email) = '' THEN excluded.email
        ELSE contacts.email
      END,
      name = CASE
        WHEN contacts.name IS NULL OR TRIM(contacts.name) = '' OR contacts.name = 'Khách hàng' OR contacts.name LIKE 'Khách hàng (%'
        THEN excluded.name
        ELSE contacts.name
      END,
      lead_captured = 1
  `).run(tid, cleanCandidateName, candidateEmail);

  return { emails, savedEmail: candidateEmail, changed: true };
}

module.exports = { extractLeadInfo, captureContactEmailIfEmpty };
