const { pool } = require('../models/db');
const graph = require('./graph.service');
const bus = require('./bus.service');

// Gửi tin Page qua Graph + ghi nhận vào DB, dùng chung cho socket SEND_MESSAGE.
// KHÔNG gửi gì nếu Graph từ chối — an toàn với token giả trong smoke test.

function localFbMessageId() {
  return `local_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
}

async function loadThreadAndToken(companyId, threadId) {
  const [rows] = await pool.execute(
    `SELECT t.id, t.recipient_psid, p.page_id, p.page_name, p.access_token_enc, p.token_status
     FROM page_threads t
     JOIN page_accounts p ON p.id = t.page_account_id
     WHERE t.company_id = ? AND t.id = ? LIMIT 1`,
    [companyId, threadId]
  );
  const thread = rows[0];
  if (!thread) throw new Error('Không tìm thấy hội thoại.');
  if (!thread.recipient_psid) throw new Error('Hội thoại chưa có PSID người nhận.');
  if (!thread.access_token_enc || thread.token_status !== 'ACTIVE') {
    throw new Error('Token fanpage chưa kích hoạt hoặc đã hết hạn.');
  }
  const token = graph.decryptToken(thread.access_token_enc);
  return { thread, token };
}

function toClientMessage(row, clientMessageId) {
  return {
    id: row.id,
    thread_id: row.thread_id,
    fb_message_id: row.fb_message_id,
    client_message_id: clientMessageId || null,
    content: row.body,
    is_outgoing: row.direction === 'OUT' ? 1 : 0,
    timestamp_ms: new Date(row.fb_created_time).getTime(),
    media_type: 'text',
    media_url: null,
    media_name: null,
  };
}

async function sendPageText(companyId, threadId, text, clientMessageId) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('Nhập nội dung tin nhắn.');
  if (trimmed.length > 2000) throw new Error('Tin nhắn tối đa 2000 ký tự.');

  const { thread, token } = await loadThreadAndToken(companyId, threadId);

  let graphRes;
  try {
    graphRes = await graph.sendPageText(token, thread.recipient_psid, trimmed);
  } catch (err) {
    const [ins] = await pool.execute(
      `INSERT INTO page_messages (company_id, thread_id, fb_message_id, direction, sender_name, body, fb_created_time, send_status, send_error)
       VALUES (?, ?, ?, 'OUT', ?, ?, NOW(), 'FAILED', ?)`,
      [companyId, thread.id, localFbMessageId(), thread.page_name, trimmed, String(err.message).slice(0, 500)]
    );
    const row = { id: ins.insertId, thread_id: thread.id, fb_message_id: null, body: trimmed, direction: 'OUT', fb_created_time: new Date() };
    bus.emit('send_failed', {
      company_id: companyId,
      thread_id: thread.id,
      client_message_id: clientMessageId || null,
      error: String(err.message).slice(0, 300),
      message: toClientMessage(row, clientMessageId),
    });
    throw err;
  }

  const [ins] = await pool.execute(
    `INSERT INTO page_messages (company_id, thread_id, fb_message_id, direction, sender_name, body, fb_created_time, send_status)
     VALUES (?, ?, ?, 'OUT', ?, ?, NOW(), 'SENT')`,
    [companyId, thread.id, graphRes.message_id || localFbMessageId(), thread.page_name, trimmed]
  );
  await pool.execute(
    'UPDATE page_threads SET last_message_at = NOW(), last_message_preview = ? WHERE id = ?',
    [trimmed.slice(0, 500), thread.id]
  );
  const [rows] = await pool.execute(
    'SELECT id, thread_id, fb_message_id, body, direction, fb_created_time FROM page_messages WHERE id = ?',
    [ins.insertId]
  );
  const message = toClientMessage(rows[0], clientMessageId);
  bus.emit('message_new', { company_id: companyId, thread_id: thread.id, message });
  bus.emit('thread_list', { company_id: companyId });
  return { ok: true, message };
}

module.exports = { sendPageText, toClientMessage, localFbMessageId };
