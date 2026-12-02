const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const { pool } = require('../models/db');
const auth = require('../services/auth.service');
const { AuthError } = require('../services/auth.service');
const bus = require('../services/bus.service');

// Lớp tương thích API cho PWA mobile (shape giống desktop server).
// Mount TRƯỚC /api/threads và /api/quick-templates trong app.js —
// các path không định nghĩa ở đây sẽ rơi xuống router cũ (POST /:id/messages REST...).

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const router = express.Router();
router.use(auth.middleware());

const MEDIA_ROOT = path.join(__dirname, '..', '..', 'media');
const MEDIA_KIND = {
  'image/': 'IMAGE',
  'video/': 'VIDEO',
  'audio/': 'AUDIO',
};

function rowToThread(r) {
  return {
    id: r.id,
    contact_name: r.contact_name || null,
    nickname: null,
    source_type: 'page_messenger',
    source_name: r.page_name || null,
    source_external_id: r.page_id ? String(r.page_id) : null,
    account_id: r.page_account_id ?? null,
    last_message: r.last_message_preview || '',
    last_msg_ts: r.last_message_at ? new Date(r.last_message_at).getTime() : 0,
    last_activity: r.last_message_at ? String(r.last_message_at).replace('T', ' ').slice(0, 19) : null,
    is_unread: (r.unread_count || 0) > 0 ? 1 : 0,
    unread_manual: 0,
    pinned: 0,
    avatar_url: null,
    status_id: r.lead_status_id ?? null,
    status_name: r.status_label || null,
    status_color: r.status_color || null,
    phone: r.phone_e164 || '',
    tags: '',
  };
}

function rowToMessage(m) {
  return {
    id: m.id,
    fb_message_id: m.fb_message_id,
    client_message_id: null,
    content: m.body,
    is_outgoing: m.direction === 'OUT' ? 1 : 0,
    timestamp_ms: new Date(m.fb_created_time).getTime(),
    sender_name: m.sender_name || null,
    media_type: 'text',
    media_url: null,
    media_name: null,
    send_status: m.send_status || null,
    send_error: m.send_error || null,
  };
}

async function getThread(companyId, threadId) {
  const [rows] = await pool.execute(
    `SELECT t.id, t.page_account_id, t.recipient_psid, t.last_message_at, t.last_message_preview,
            t.unread_count, t.status, p.page_name, p.page_id, p.token_status,
            c.name AS contact_name, c.phone_e164, c.lead_status_id,
            ls.label AS status_label, ls.color AS status_color
     FROM page_threads t
     JOIN page_accounts p ON p.id = t.page_account_id
     LEFT JOIN contacts c ON c.id = t.contact_id
     LEFT JOIN lead_statuses ls ON ls.id = c.lead_status_id
     WHERE t.company_id = ? AND t.id = ? LIMIT 1`,
    [companyId, threadId]
  );
  return rows[0] || null;
}

// ── Threads list: {threads:[...], total, hasMore} ──
router.get('/threads', ah(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const [countRows] = await pool.execute(
    "SELECT COUNT(*) AS total FROM page_threads WHERE company_id = ? AND status = 'OPEN'",
    [req.user.company_id]
  );
  const total = countRows[0].total;
  const [rows] = await pool.execute(
    `SELECT t.id, t.page_account_id, t.last_message_at, t.last_message_preview, t.unread_count,
            p.page_name, p.page_id, c.name AS contact_name, c.phone_e164, c.lead_status_id,
            ls.label AS status_label, ls.color AS status_color
     FROM page_threads t
     JOIN page_accounts p ON p.id = t.page_account_id
     LEFT JOIN contacts c ON c.id = t.contact_id
     LEFT JOIN lead_statuses ls ON ls.id = c.lead_status_id
     WHERE t.company_id = ? AND t.status = 'OPEN'
     ORDER BY t.last_message_at DESC, t.id DESC
     LIMIT ? OFFSET ?`,
    [req.user.company_id, limit, offset]
  );
  res.json({
    threads: rows.map(rowToThread),
    total,
    hasMore: offset + rows.length < total,
    limit,
    offset,
  });
}));

router.get('/threads/:id', ah(async (req, res) => {
  const t = await getThread(req.user.company_id, req.params.id);
  if (!t) throw new AuthError('NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
  res.json({ thread: rowToThread(t), success: true });
}));

// ── Messages: trả MẢNG PHẲNG shape PWA ──
router.get('/threads/:id/messages', ah(async (req, res) => {
  const thread = await getThread(req.user.company_id, req.params.id);
  if (!thread) throw new AuthError('NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
  const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const [rows] = await pool.execute(
    `SELECT id, fb_message_id, direction, sender_name, body, fb_created_time, send_status, send_error
     FROM page_messages WHERE company_id = ? AND thread_id = ?
     ORDER BY id DESC LIMIT ?`,
    [req.user.company_id, thread.id, limit]
  );
  res.json(rows.reverse().map(rowToMessage));
}));

// ── Đánh dấu đã đọc (PWA gọi POST /unread {unread:0}) ──
router.post('/threads/:id/unread', ah(async (req, res) => {
  const thread = await getThread(req.user.company_id, req.params.id);
  if (!thread) throw new AuthError('NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
  const unread = Number((req.body || {}).unread) || 0;
  if (unread === 0) {
    await pool.execute('UPDATE page_threads SET unread_count = 0 WHERE id = ?', [thread.id]);
    bus.emit('thread_list', { company_id: req.user.company_id });
  }
  res.json({ success: true });
}));

// ── Quick templates: PWA expects ARRAY ──
router.get('/quick-templates', ah(async (req, res) => {
  const [rows] = await pool.execute(
    'SELECT id, title, content FROM quick_templates WHERE company_id = ? ORDER BY position ASC, id ASC',
    [req.user.company_id]
  );
  res.json(rows);
}));

// ── Lead statuses (FilterSheet) ──
router.get('/lead-statuses', ah(async (req, res) => {
  const [rows] = await pool.execute(
    'SELECT id, label, color FROM lead_statuses WHERE company_id = ? ORDER BY position ASC, id ASC',
    [req.user.company_id]
  );
  res.json(rows);
}));

// ── Tài khoản FB cá nhân + chiến dịch: cloud pilot chưa có → rỗng/503 lành tính ──
router.get('/accounts', ah(async (req, res) => {
  res.json([]);
}));

router.get('/campaigns', ah(async (req, res) => {
  res.json([]);
}));

router.get('/page-api/sync-status', ah(async (req, res) => {
  res.json({ active: false });
}));

router.post('/page-api/sync-cancel', ah(async (req, res) => {
  res.json({ success: true });
}));

router.post('/page-api/accounts/:id/sync-pages', ah(async (req, res) => {
  throw new AuthError('SYNC_DESKTOP_ONLY', 'Đồng bộ token page cần máy PC chạy EasyChat desktop.', 503);
}));

// ── Đính kèm: upload lưu media_files, preview qua /api/media/:id ──
const upload = multer({
  storage: multer.diskStorage({
    destination(req, file, cb) {
      const dir = path.join(MEDIA_ROOT, String(req.user.company_id));
      fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
    },
    filename(req, file, cb) {
      cb(null, `${Date.now()}_${crypto.randomBytes(6).toString('hex')}${path.extname(file.originalname || '').slice(0, 16)}`);
    },
  }),
  limits: { fileSize: 25 * 1024 * 1024 },
});

router.post('/threads/:id/outbound-attachments', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ success: false, code: 'UPLOAD_TOO_LARGE', message: 'File tối đa 25MB.' });
    next();
  });
}, ah(async (req, res) => {
  const thread = await getThread(req.user.company_id, req.params.id);
  if (!thread) throw new AuthError('NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
  const f = req.file;
  if (!f) throw new AuthError('BAD_REQUEST', 'Chưa chọn file.', 400);
  const buf = await fs.promises.readFile(f.path);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const kind = MEDIA_KIND[(f.mimetype || '').slice(0, 6)] || 'FILE';
  const [dup] = await pool.execute(
    'SELECT id FROM media_files WHERE company_id = ? AND sha256 = ? LIMIT 1',
    [req.user.company_id, sha]
  );
  let mediaId;
  if (dup[0]) {
    mediaId = dup[0].id;
    await fs.promises.unlink(f.path).catch(() => {});
  } else {
    const [ins] = await pool.execute(
      `INSERT INTO media_files (company_id, sha256, kind, size_bytes, mime_type, storage_path, original_name, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'MOBILE_UPLOAD')`,
      [req.user.company_id, sha, kind, f.size, f.mimetype || null, path.relative(MEDIA_ROOT, f.path), (f.originalname || 'file').slice(0, 255)]
    );
    mediaId = ins.insertId;
  }
  res.json({
    success: true,
    attachment: {
      id: mediaId,
      safe_name: (f.originalname || 'file').slice(0, 191),
      original_name: f.originalname || 'file',
      byte_size: f.size,
      media_type: kind === 'IMAGE' ? 'image' : kind === 'VIDEO' ? 'video' : 'file',
      preview_url: `/api/media/${mediaId}`,
    },
  });
}));

router.delete('/threads/:id/outbound-attachments/:attId', ah(async (req, res) => {
  await pool.execute(
    "DELETE FROM media_files WHERE company_id = ? AND id = ? AND source = 'MOBILE_UPLOAD'",
    [req.user.company_id, req.params.attId]
  );
  res.json({ success: true });
}));

// ── Phục vụ media (preview trong chat) ──
router.get('/media/:id', ah(async (req, res) => {
  const [rows] = await pool.execute(
    'SELECT mime_type, storage_path, original_name FROM media_files WHERE company_id = ? AND id = ? LIMIT 1',
    [req.user.company_id, req.params.id]
  );
  if (!rows.length) throw new AuthError('NOT_FOUND', 'Không tìm thấy file.', 404);
  const abs = path.join(MEDIA_ROOT, rows[0].storage_path);
  if (!abs.startsWith(MEDIA_ROOT) || !fs.existsSync(abs)) {
    throw new AuthError('NOT_FOUND', 'File đã bị xóa khỏi ổ đĩa.', 404);
  }
  res.setHeader('Content-Type', rows[0].mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(rows[0].original_name || 'file')}"`);
  fs.createReadStream(abs).pipe(res);
}));

module.exports = router;
