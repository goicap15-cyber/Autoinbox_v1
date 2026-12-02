const express = require('express');
const { pool } = require('../models/db');
const auth = require('../services/auth.service');
const graph = require('../services/graph.service');
const { AuthError } = require('../services/auth.service');

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const router = express.Router();

function clampLimit(req, def = 50, max = 200) {
  if (req.query.limit === undefined) return def;
  const n = Number(req.query.limit);
  if (!Number.isFinite(n) || n < 1) return def;
  return Math.min(Math.floor(n), max);
}

async function getThread(companyId, threadId) {
  const [rows] = await pool.execute(
    `SELECT t.id, t.fb_thread_id, t.recipient_psid, t.last_message_at, t.last_message_preview,
            t.unread_count, t.status, p.page_name, p.page_id, p.token_status,
            c.name AS contact_name, c.phone_e164
     FROM page_threads t
     JOIN page_accounts p ON p.id = t.page_account_id
     LEFT JOIN contacts c ON c.id = t.contact_id
     WHERE t.company_id = ? AND t.id = ? LIMIT 1`,
    [companyId, threadId]
  );
  return rows[0] || null;
}

router.use(auth.middleware());

router.get('/', ah(async (req, res) => {
  const limit = clampLimit(req);
  const offset = Math.max(0, Number(req.query.offset) || 0);
  const [countRows] = await pool.execute(
    "SELECT COUNT(*) AS total FROM page_threads WHERE company_id = ? AND status = 'OPEN'",
    [req.user.company_id]
  );
  const [rows] = await pool.execute(
    `SELECT t.id, t.fb_thread_id, t.last_message_at, t.last_message_preview, t.unread_count,
            p.page_name, p.page_id, c.name AS contact_name, c.phone_e164
     FROM page_threads t
     JOIN page_accounts p ON p.id = t.page_account_id
     LEFT JOIN contacts c ON c.id = t.contact_id
     WHERE t.company_id = ? AND t.status = 'OPEN'
     ORDER BY t.last_message_at DESC, t.id DESC
     LIMIT ? OFFSET ?`,
    [req.user.company_id, limit, offset]
  );
  res.json({ success: true, threads: rows, total: countRows[0].total, limit, offset });
}));

router.get('/:id', ah(async (req, res) => {
  const thread = await getThread(req.user.company_id, req.params.id);
  if (!thread) throw new AuthError('NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
  res.json({ success: true, thread });
}));

router.get('/:id/messages', ah(async (req, res) => {
  const thread = await getThread(req.user.company_id, req.params.id);
  if (!thread) throw new AuthError('NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
  const limit = clampLimit(req);
  const beforeId = Number(req.query.before_id) || null;
  const [rows] = beforeId
    ? await pool.execute(
        `SELECT id, fb_message_id, direction, sender_name, body, fb_created_time, send_status, send_error
         FROM page_messages WHERE company_id = ? AND thread_id = ? AND id < ?
         ORDER BY id DESC LIMIT ?`,
        [req.user.company_id, thread.id, beforeId, limit]
      )
    : await pool.execute(
        `SELECT id, fb_message_id, direction, sender_name, body, fb_created_time, send_status, send_error
         FROM page_messages WHERE company_id = ? AND thread_id = ?
         ORDER BY id DESC LIMIT ?`,
        [req.user.company_id, thread.id, limit]
      );
  const messages = rows.reverse();
  const hasMore = rows.length === limit;
  res.json({ success: true, messages, hasMore, oldest_id: messages.length ? messages[0].id : null });
}));

router.post('/:id/messages', ah(async (req, res) => {
  const text = typeof (req.body || {}).text === 'string' ? req.body.text.trim() : '';
  if (!text) throw new AuthError('BAD_REQUEST', 'Nhập nội dung tin nhắn.', 400);
  if (text.length > 2000) throw new AuthError('BAD_REQUEST', 'Tin nhắn tối đa 2000 ký tự.', 400);

  const thread = await getThread(req.user.company_id, req.params.id);
  if (!thread) throw new AuthError('NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
  if (!thread.recipient_psid) throw new AuthError('NO_RECIPIENT', 'Hội thoại chưa có PSID người nhận (chờ đồng bộ từ desktop).', 409);
  if (thread.token_status !== 'ACTIVE') throw new AuthError('PAGE_TOKEN_INVALID', 'Token fanpage chưa kích hoạt hoặc đã hết hạn — bấm Đồng bộ trên máy PC.', 409);

  const [tokRows] = await pool.execute(
    'SELECT access_token_enc FROM page_accounts WHERE company_id = ? AND page_id = ?',
    [req.user.company_id, thread.page_id]
  );
  if (!tokRows.length || !tokRows[0].access_token_enc) {
    throw new AuthError('PAGE_TOKEN_INVALID', 'Fanpage chưa có token.', 409);
  }
  const token = graph.decryptToken(tokRows[0].access_token_enc);

  let graphRes;
  try {
    graphRes = await graph.sendPageText(token, thread.recipient_psid, text);
  } catch (err) {
    await pool.execute(
      `INSERT INTO page_messages (company_id, thread_id, fb_message_id, direction, sender_name, body, fb_created_time, send_status, send_error)
       VALUES (?, ?, ?, 'OUT', ?, ?, NOW(), 'FAILED', ?)`,
      [req.user.company_id, thread.id, `local_${Date.now()}_${Math.floor(Math.random() * 1e6)}`, thread.page_name, text, err.message.slice(0, 500)]
    );
    throw err;
  }

  const [ins] = await pool.execute(
    `INSERT INTO page_messages (company_id, thread_id, fb_message_id, direction, sender_name, body, fb_created_time, send_status)
     VALUES (?, ?, ?, 'OUT', ?, ?, NOW(), 'SENT')`,
    [req.user.company_id, thread.id, graphRes.message_id || `local_${Date.now()}`, thread.page_name, text]
  );
  await pool.execute(
    'UPDATE page_threads SET last_message_at = NOW(), last_message_preview = ? WHERE id = ?',
    [text.slice(0, 500), thread.id]
  );
  res.json({ success: true, message_id: ins.insertId, fb_message_id: graphRes.message_id || null });
}));

router.post('/:id/read', ah(async (req, res) => {
  const thread = await getThread(req.user.company_id, req.params.id);
  if (!thread) throw new AuthError('NOT_FOUND', 'Không tìm thấy hội thoại.', 404);
  await pool.execute('UPDATE page_threads SET unread_count = 0 WHERE id = ?', [thread.id]);
  res.json({ success: true });
}));

module.exports = router;
