const { pool } = require('../models/db');
const graph = require('./graph.service');
const bus = require('./bus.service');

// Poll Graph API định kỳ: đọc hội thoại mới của từng page có token ACTIVE.
// Chỉ ĐỌC — không gửi gì. Dedup nhờ page_messages.fb_message_id UNIQUE.

async function pollPageOnce(page) {
  const token = graph.decryptToken(page.access_token_enc);
  const convs = await graph.fetchPageConversations(token, page.page_id, 25);
  let threadsNew = 0;
  let msgsInserted = 0;
  let msgsIn = 0;

  for (const conv of convs.data || []) {
    const participants = conv.participants && conv.participants.data ? conv.participants.data : [];
    const other = participants.find((p) => p.id && p.id !== page.page_id);
    if (!other) continue; // hội thoại không xác định được người nhận (group v.v.)
    const psid = other.id;
    const updatedTime = conv.updated_time ? new Date(conv.updated_time) : null;

    const [dup] = await pool.execute(
      'SELECT id, unread_count FROM page_threads WHERE company_id = ? AND fb_thread_id = ? LIMIT 1',
      [page.company_id, psid]
    );
    let threadId;
    if (dup[0]) {
      threadId = dup[0].id;
    } else {
      const [r] = await pool.execute(
        `INSERT INTO page_threads (company_id, page_account_id, fb_thread_id, recipient_psid, last_message_at)
         VALUES (?, ?, ?, ?, ?)`,
        [page.company_id, page.id, psid, psid, updatedTime]
      );
      threadId = r.insertId;
      threadsNew++;
    }

    // Contact thiếu thì tạo (tên từ participant)
    const [tRow] = await pool.execute(
      'SELECT contact_id FROM page_threads WHERE id = ? LIMIT 1',
      [threadId]
    );
    if (!tRow[0].contact_id && other.name) {
      const [c] = await pool.execute(
        "INSERT INTO contacts (company_id, name, fb_psid, source) VALUES (?, ?, ?, 'PAGE')",
        [page.company_id, String(other.name).slice(0, 191), psid]
      );
      await pool.execute('UPDATE page_threads SET contact_id = ? WHERE id = ?', [c.insertId, threadId]);
    }

    const messages = conv.messages && conv.messages.data ? conv.messages.data : [];
    let inInserted = 0;
    let lastMsg = null;
    for (const m of messages) {
      if (!m.id || !m.created_time) continue;
      const fromId = m.from && m.from.id ? m.from.id : null;
      const dir = fromId === page.page_id ? 'OUT' : 'IN';
      const [ir] = await pool.execute(
        `INSERT IGNORE INTO page_messages (company_id, thread_id, fb_message_id, direction, sender_name, body, fb_created_time)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [page.company_id, threadId, m.id, dir, (m.from && m.from.name) || null, m.message || null, new Date(m.created_time)]
      );
      if (ir.affectedRows > 0) {
        msgsInserted++;
        if (dir === 'IN') inInserted++;
        // Đẩy realtime cho mobile đang mở (socket.js chuyển sang room công ty)
        bus.emit('message_new', {
          company_id: page.company_id,
          thread_id: threadId,
          message: {
            fb_message_id: m.id,
            thread_id: threadId,
            content: m.message || null,
            is_outgoing: dir === 'OUT' ? 1 : 0,
            timestamp_ms: new Date(m.created_time).getTime(),
            media_type: 'text',
          },
        });
      }
      if (!lastMsg || new Date(m.created_time) > lastMsg.time) {
        lastMsg = { time: new Date(m.created_time), body: m.message || '' };
      }
    }
    msgsIn += inInserted;

    // unread_count lấy từ FB (truth của page); last_message_at/preview cập nhật từ conversation
    if (conv.unread_count != null) {
      await pool.execute(
        'UPDATE page_threads SET last_message_at = ?, last_message_preview = ?, unread_count = ? WHERE id = ?',
        [updatedTime, lastMsg ? lastMsg.body.slice(0, 500) : null, conv.unread_count, threadId]
      );
    } else {
      await pool.execute(
        'UPDATE page_threads SET last_message_at = ?, last_message_preview = ? WHERE id = ?',
        [updatedTime, lastMsg ? lastMsg.body.slice(0, 500) : null, threadId]
      );
    }
    bus.emit('thread_list', { company_id: page.company_id });
  }

  await pool.execute(
    `UPDATE page_accounts SET last_poll_at = ?, last_error = NULL WHERE id = ?`,
    [new Date(), page.id]
  );
  await pool.execute(
    `INSERT INTO poll_state (page_account_id, last_poll_started_at, last_poll_finished_at)
     VALUES (?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE last_poll_started_at = new.last_poll_started_at, last_poll_finished_at = new.last_poll_finished_at, last_poll_error = NULL`,
    [page.id, new Date(Date.now() - 1000), new Date()]
  );

  return { threadsNew, msgsInserted, msgsIn, conversations: (convs.data || []).length };
}

async function pollAllOnce() {
  const [pages] = await pool.execute(
    "SELECT id, company_id, page_id, page_name, access_token_enc FROM page_accounts WHERE token_status = 'ACTIVE' AND status = 'CONNECTED'"
  );
  const results = [];
  for (const page of pages) {
    try {
      const r = await pollPageOnce(page);
      results.push({ page_id: page.page_id, page_name: page.page_name, ok: true, ...r });
    } catch (err) {
      if (err.graphCode === 190) {
        await pool.execute("UPDATE page_accounts SET token_status = 'INVALID', last_error = ? WHERE id = ?", [
          String(err.message).slice(0, 500), page.id,
        ]);
      } else {
        await pool.execute('UPDATE page_accounts SET last_error = ? WHERE id = ?', [
          String(err.message).slice(0, 500), page.id,
        ]);
        await pool.execute(
          `INSERT INTO poll_state (page_account_id, last_poll_started_at, last_poll_finished_at, last_poll_error)
           VALUES (?, ?, ?, ?) AS new
           ON DUPLICATE KEY UPDATE last_poll_started_at = new.last_poll_started_at, last_poll_finished_at = new.last_poll_finished_at, last_poll_error = new.last_poll_error`,
          [page.id, new Date(Date.now() - 1000), new Date(), String(err.message).slice(0, 500)]
        );
      }
      results.push({ page_id: page.page_id, page_name: page.page_name, ok: false, error: err.message });
    }
  }
  return results;
}

let pollTimer = null;
function startPolling() {
  const intervalSec = Number(process.env.POLL_INTERVAL_SEC || 90);
  console.log(`[poll] Bat dau poll moi ${intervalSec}s cho cac page co token ACTIVE`);
  pollTimer = setInterval(() => {
    pollAllOnce().then((results) => {
      const okCount = results.filter((r) => r.ok).length;
      const newMsgs = results.reduce((s, r) => s + (r.msgsInserted || 0), 0);
      console.log(`[poll] ${new Date().toISOString()}: ${okCount}/${results.length} page OK, +${newMsgs} tin moi`);
    }).catch((err) => console.error('[poll] Loi vong poll:', err));
  }, intervalSec * 1000);
  if (pollTimer.unref) pollTimer.unref();
}

module.exports = { pollPageOnce, pollAllOnce, startPolling };
