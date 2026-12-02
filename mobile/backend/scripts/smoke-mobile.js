const bcrypt = require('bcryptjs');
const { io } = require('socket.io-client');
const { pool } = require('../models/db');
const graph = require('../services/graph.service');

// Smoke M2.5: shape API cho PWA + socket.io (SEND_MESSAGE token gia -> Graph tu choi, KHONG gui duoc di dau).

async function main() {
  const app = require('../app');
  const http = require('http');
  const server = http.createServer(app);
  require('../services/socket.service').init(server);
  server.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const results = [];
  const t = (name, ok, detail = '') => results.push({ name, ok, detail });

  // Dọn rác từ lần chạy crash trước (nếu có) trước khi seed
  await pool.execute("DELETE FROM page_messages WHERE fb_message_id LIKE 'm_smoke_m_%'");
  await pool.execute("DELETE FROM page_threads WHERE fb_thread_id = 't_smoke_m'");
  await pool.execute("DELETE FROM page_accounts WHERE page_id = 'SMOKE_M_PAGE'");
  await pool.execute("DELETE FROM users WHERE username = 'smoke_mobile'");
  await pool.execute("DELETE FROM companies WHERE slug = 'smoke-mobile'");

  // ===== Cong ty rieng cho smoke (khong dung company 1) =====
  const hash = await bcrypt.hash('mobile12345', 10);
  const [mc] = await pool.execute("INSERT INTO companies (name, slug) VALUES ('Smoke Mobile Co', 'smoke-mobile')");
  const companyId = mc.insertId;
  const [mu] = await pool.execute(
    "INSERT INTO users (company_id, username, password_hash, role) VALUES (?, 'smoke_mobile', ?, 'ADMIN')",
    [companyId, hash]
  );

  const enc = graph.encryptToken('FAKE_TOKEN_SMOKE_NOT_REAL');
  const [pa] = await pool.execute(
    "INSERT INTO page_accounts (company_id, page_id, page_name, access_token_enc, token_status, status) VALUES (?, 'SMOKE_M_PAGE', 'Page Smoke M', ?, 'ACTIVE', 'CONNECTED')",
    [companyId, enc]
  );
  const now = Math.floor(Date.now() / 1000);
  const [th] = await pool.execute(
    "INSERT INTO page_threads (company_id, page_account_id, fb_thread_id, recipient_psid, last_message_at, last_message_preview, unread_count) VALUES (?, ?, ?, ?, FROM_UNIXTIME(?), ?, ?)",
    [companyId, pa.insertId, 't_smoke_m', 'psid_smoke_m', now, 'Tin smoke mobile', 2]
  );
  const threadId = th.insertId;
  for (let i = 0; i < 3; i++) {
    await pool.execute(
      "INSERT INTO page_messages (company_id, thread_id, fb_message_id, direction, sender_name, body, fb_created_time) VALUES (?, ?, ?, ?, 'Khach smoke', ?, FROM_UNIXTIME(?))",
      [companyId, threadId, `m_smoke_m_${i}`, i === 1 ? 'OUT' : 'IN', `Tin ${i}`, now - (3 - i) * 60]
    );
  }

  // ===== Login =====
  const res0 = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'smoke_mobile', password: 'mobile12345' }),
  });
  const cookie = (res0.headers.get('set-cookie') || '').split(';')[0];
  t('login smoke_mobile', res0.status === 200);

  const H = { cookie };

  // ===== Shape list PWA =====
  let res = await fetch(`${base}/api/threads?tab=ALL&source=page_messenger&limit=50&offset=0`, { headers: H });
  let body = await res.json();
  const row = body.threads && body.threads[0];
  t('list -> {threads,total,hasMore}', res.status === 200 && Array.isArray(body.threads) && body.total === 1 && body.hasMore === false);
  t('row: source_type page_messenger + page name/id', row && row.source_type === 'page_messenger' && row.source_name === 'Page Smoke M' && row.source_external_id === 'SMOKE_M_PAGE');
  t('row: last_msg_ts number + unread', row && typeof row.last_msg_ts === 'number' && row.last_msg_ts > 0 && row.is_unread === 1);

  // ===== Shape messages PWA (mang phang) =====
  res = await fetch(`${base}/api/threads/${threadId}/messages`, { headers: H });
  body = await res.json();
  const msgs = Array.isArray(body) ? body : [];
  t('messages -> mang phẳng 3 dong', res.status === 200 && msgs.length === 3);
  t('msg: is_outgoing + timestamp_ms + content', msgs[0] && (msgs[0].is_outgoing === 0 || msgs[0].is_outgoing === 1) && typeof msgs[0].timestamp_ms === 'number' && msgs[0].content === 'Tin 0');
  const outCount = msgs.filter((m) => m.is_outgoing === 1).length;
  t('msg: 1 dong OUT', outCount === 1);

  // ===== Unread =====
  res = await fetch(`${base}/api/threads/${threadId}/unread`, {
    method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ unread: 0 }),
  });
  body = await res.json();
  t('POST unread -> success', res.status === 200 && body.success === true);
  const [chk] = await pool.execute('SELECT unread_count FROM page_threads WHERE id = ?', [threadId]);
  t('unread_count ve 0 trong DB', chk[0].unread_count === 0);

  // ===== Templates / lead-statuses / accounts / campaigns / sync =====
  res = await fetch(`${base}/api/quick-templates`, { headers: H });
  body = await res.json();
  t('quick-templates -> ARRAY', res.status === 200 && Array.isArray(body));
  res = await fetch(`${base}/api/lead-statuses`, { headers: H });
  body = await res.json();
  t('lead-statuses -> ARRAY', res.status === 200 && Array.isArray(body));
  res = await fetch(`${base}/api/accounts`, { headers: H });
  body = await res.json();
  t('accounts -> []', res.status === 200 && Array.isArray(body) && body.length === 0);
  res = await fetch(`${base}/api/campaigns`, { headers: H });
  body = await res.json();
  t('campaigns -> []', res.status === 200 && Array.isArray(body));
  res = await fetch(`${base}/api/page-api/sync-status?sync_id=x`, { headers: H });
  body = await res.json();
  t('page-api/sync-status -> {active:false}', res.status === 200 && body.active === false);
  res = await fetch(`${base}/api/page-api/accounts/1/sync-pages`, { method: 'POST', headers: H });
  body = await res.json();
  t('sync-pages -> 503 desktop only', res.status === 503 && body.success === false);

  // ===== Upload đính kèm + preview + xóa =====
  const fd = new FormData();
  fd.append('file', new Blob([Buffer.from('PNGDATA_SMOKE')], { type: 'image/png' }), 'smoke.png');
  res = await fetch(`${base}/api/threads/${threadId}/outbound-attachments`, { method: 'POST', headers: { cookie }, body: fd });
  body = await res.json();
  const att = body && body.attachment;
  t('upload -> attachment preview_url', res.status === 200 && att && att.preview_url && att.media_type === 'image');
  res = await fetch(`${base}${att.preview_url}`, { headers: H });
  t('preview media -> 200 image/png', res.status === 200 && res.headers.get('content-type') === 'image/png');
  res = await fetch(`${base}${att.preview_url}`, {});
  t('preview media khong cookie -> 401', res.status === 401);
  res = await fetch(`${base}/api/threads/${threadId}/outbound-attachments/${att.id}`, { method: 'DELETE', headers: H });
  t('delete attachment -> success', res.status === 200);

  // ===== Socket: không cookie -> từ chối =====
  let denied = false;
  await new Promise((resolve) => {
    const s = io(base, { transports: ['websocket'], reconnectionAttempts: 1 });
    s.on('connect', () => { s.close(); resolve(); });
    s.on('connect_error', () => { denied = true; resolve(); });
    setTimeout(() => resolve(), 4000);
  });
  t('socket khong cookie -> tu choi', denied);

  // ===== Socket: SEND_MESSAGE token giả -> Graph từ chối (không gửi tới ai) =====
  const s = io(base, { transports: ['websocket'], extraHeaders: { cookie }, reconnectionAttempts: 3 });
  await new Promise((resolve) => {
    if (s.connected) return resolve();
    s.on('connect', resolve);
    setTimeout(() => resolve(), 5000);
  });
  t('socket co cookie -> connected', s.connected);

  const failedEvt = await new Promise((resolve) => {
    s.once('MESSAGE_SEND_FAILED', (p) => resolve(p));
    s.emit('SEND_MESSAGE', { thread_id: threadId, content: 'xin chao smoke', client_message_id: 'cmid_1' });
    setTimeout(() => resolve(null), 15000);
  });
  t('SEND_MESSAGE token gia -> MESSAGE_SEND_FAILED', Boolean(failedEvt) && failedEvt.thread_id === threadId && failedEvt.client_message_id === 'cmid_1' && Boolean(failedEvt.error));
  console.log('[smoke] loi gui that su:', failedEvt && failedEvt.error);
  t('loi nay la loi Graph (khong gui duoc di dau)', Boolean(failedEvt) && /token|Token|access|Graph|190|ECONN|fetch/i.test(failedEvt.error || ''));

  // Row FAILED da ghi
  const [failedRows] = await pool.execute(
    "SELECT COUNT(*) n FROM page_messages WHERE company_id = ? AND thread_id = ? AND send_status = 'FAILED'",
    [companyId, threadId]
  );
  t('row FAILED ghi nhan DB', failedRows[0].n >= 1);

  // SEND_MESSAGE attachment -> tu choi ca hai
  const attFail = await new Promise((resolve) => {
    s.once('MESSAGE_SEND_FAILED', (p) => resolve(p));
    s.emit('SEND_MESSAGE', { thread_id: threadId, content: 'x', client_message_id: 'cmid_2', attachment_id: '1' });
    setTimeout(() => resolve(null), 5000);
  });
  t('SEND_MESSAGE attachment -> tu choi pilot', Boolean(attFail) && /pilot|PC|chưa|chua/i.test(attFail.error || ''));

  s.close();

  // ===== Cleanup =====
  await pool.execute('DELETE FROM page_messages WHERE company_id = ?', [companyId]);
  await pool.execute('DELETE FROM page_threads WHERE company_id = ?', [companyId]);
  await pool.execute('DELETE FROM media_files WHERE company_id = ?', [companyId]);
  await pool.execute('DELETE FROM page_accounts WHERE company_id = ?', [companyId]);
  await pool.execute('DELETE FROM sessions WHERE user_id = ?', [mu.insertId]);
  await pool.execute('DELETE FROM users WHERE company_id = ?', [companyId]);
  await pool.execute('DELETE FROM companies WHERE id = ?', [companyId]);

  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} - ${r.name}${r.detail ? ` (${r.detail})` : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} pass`);
  server.close();
  await pool.end();
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('SMOKE LOI:', err);
  process.exit(1);
});
