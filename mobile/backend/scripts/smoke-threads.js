const bcrypt = require('bcryptjs');
const { pool } = require('../models/db');
const graph = require('../services/graph.service');

async function main() {
  const app = require('../app');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const results = [];
  const t = (name, ok, detail = '') => results.push({ name, ok, detail });

  // ===== Seed du lieu gia trong cong ty demo (id=1) =====
  const enc = graph.encryptToken('FAKE_TOKEN_SMOKE_NOT_REAL');
  const [pa] = await pool.execute(
    "INSERT INTO page_accounts (company_id, page_id, page_name, access_token_enc, token_status, status) VALUES (1, 'SMOKE_PAGE', 'Page Smoke', ?, 'ACTIVE', 'CONNECTED')",
    [enc]
  );
  const pageAccountId = pa.insertId;
  const now = Math.floor(Date.now() / 1000);
  const threadIds = [];
  for (let i = 0; i < 3; i++) {
    const [th] = await pool.execute(
      "INSERT INTO page_threads (company_id, page_account_id, fb_thread_id, recipient_psid, last_message_at, last_message_preview, unread_count) VALUES (1, ?, ?, ?, FROM_UNIXTIME(?), ?, ?)",
      [pageAccountId, `t_smoke_${i}`, `psid_smoke_${i}`, now - i * 60, `Tin smoke ${i}`, i === 0 ? 3 : 0]
    );
    threadIds.push(th.insertId);
  }
  for (let i = 0; i < 5; i++) {
    await pool.execute(
      "INSERT INTO page_messages (company_id, thread_id, fb_message_id, direction, sender_name, body, fb_created_time) VALUES (1, ?, ?, 'IN', 'Khach smoke', ?, FROM_UNIXTIME(?))",
      [threadIds[0], `m_smoke_${i}`, `Tin ${i}`, now - (5 - i) * 60]
    );
  }
  const hash = await bcrypt.hash('other12345', 10);
  const [oc] = await pool.execute("INSERT INTO companies (name, slug) VALUES ('Other Co', 'other-co')");
  const [ou] = await pool.execute(
    "INSERT INTO users (company_id, username, password_hash, role) VALUES (?, 'smoke_other', ?, 'ADMIN')",
    [oc.insertId, hash]
  );

  const login = async (u, p) => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: u, password: p }),
    });
    return { res, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
  };
  const A = await login('admin', 'admin123');
  t('login admin (demo)', A.res.status === 200);
  const B = await login('smoke_other', 'other12345');
  t('login cong ty khac', B.res.status === 200);

  // ===== Auth guard =====
  let res = await fetch(`${base}/api/threads`);
  t('list khong cookie -> 401', res.status === 401);

  // ===== List + phan trang =====
  res = await fetch(`${base}/api/threads?limit=2`, { headers: { cookie: A.cookie } });
  let body = await res.json();
  t('list trang 1 -> 2 dong, total 3', res.status === 200 && body.threads.length === 2 && body.total === 3);
  t('list tin moi nhat truoc', body.threads[0].fb_thread_id === 't_smoke_0');
  res = await fetch(`${base}/api/threads?limit=2&offset=2`, { headers: { cookie: A.cookie } });
  body = await res.json();
  t('list trang 2 -> 1 dong', res.status === 200 && body.threads.length === 1);

  // ===== Detail + cach ly cong ty =====
  res = await fetch(`${base}/api/threads/${threadIds[0]}`, { headers: { cookie: A.cookie } });
  body = await res.json();
  t('detail -> 200 + psid + page_name', res.status === 200 && body.thread.recipient_psid === 'psid_smoke_0' && body.thread.page_name === 'Page Smoke');
  res = await fetch(`${base}/api/threads/${threadIds[0]}`, { headers: { cookie: B.cookie } });
  t('detail cong ty khac -> 404', res.status === 404);
  res = await fetch(`${base}/api/threads/${threadIds[0]}/messages`, { headers: { cookie: B.cookie } });
  t('messages cong ty khac -> 404', res.status === 404);
  res = await fetch(`${base}/api/threads`, { headers: { cookie: B.cookie } });
  body = await res.json();
  t('list cong ty khac -> 0 thread', res.status === 200 && body.total === 0);

  // ===== Messages phan trang before_id =====
  res = await fetch(`${base}/api/threads/${threadIds[0]}/messages?limit=2`, { headers: { cookie: A.cookie } });
  body = await res.json();
  t('messages trang 1 -> 2 tin moi nhat tang dan', res.status === 200 && body.messages.length === 2 && body.messages[0].body === 'Tin 3' && body.messages[1].body === 'Tin 4' && body.hasMore === true);
  const oldest = body.oldest_id;
  res = await fetch(`${base}/api/threads/${threadIds[0]}/messages?limit=2&before_id=${oldest}`, { headers: { cookie: A.cookie } });
  body = await res.json();
  t('messages trang 2 (before_id) -> Tin 1 + Tin 2', res.status === 200 && body.messages.length === 2 && body.messages[0].body === 'Tin 1' && body.messages[1].body === 'Tin 2');

  // ===== Send voi token gia -> Graph tu choi -> ghi FAILED, KHONG gui den ai =====
  res = await fetch(`${base}/api/threads/${threadIds[0]}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: A.cookie },
    body: JSON.stringify({ text: 'Tin test token gia — khong gui den ai' }),
  });
  body = await res.json();
  t('send token gia -> 502 GRAPH_ERROR', res.status === 502 && body.code === 'GRAPH_ERROR');
  const [failRows] = await pool.execute("SELECT send_error FROM page_messages WHERE thread_id = ? AND send_status = 'FAILED'", [threadIds[0]]);
  t('tin that bai duoc ghi log FAILED + loi', failRows.length === 1 && (failRows[0].send_error || '').length > 0);

  // ===== Send khi token chua ACTIVE -> 409 =====
  await pool.execute("UPDATE page_accounts SET token_status = 'NONE' WHERE id = ?", [pageAccountId]);
  res = await fetch(`${base}/api/threads/${threadIds[0]}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: A.cookie },
    body: JSON.stringify({ text: 'x' }),
  });
  t('send token chua ACTIVE -> 409', res.status === 409);
  await pool.execute("UPDATE page_accounts SET token_status = 'ACTIVE' WHERE id = ?", [pageAccountId]);

  // ===== Mark read =====
  res = await fetch(`${base}/api/threads/${threadIds[1]}/read`, { method: 'POST', headers: { cookie: A.cookie } });
  const [ur] = await pool.execute('SELECT unread_count FROM page_threads WHERE id = ?', [threadIds[1]]);
  t('mark read -> unread 0', res.status === 200 && ur[0].unread_count === 0);

  // ===== Quick templates CRUD =====
  res = await fetch(`${base}/api/quick-templates`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: A.cookie },
    body: JSON.stringify({ title: 'smoke-tpl', content: 'Noi dung 🔥' }),
  });
  body = await res.json();
  const tplId = body.id;
  t('tao template -> 200', res.status === 200 && tplId > 0);
  res = await fetch(`${base}/api/quick-templates`, { headers: { cookie: A.cookie } });
  body = await res.json();
  t('list template giu dung emoji', res.status === 200 && body.templates.some((x) => x.id === tplId && x.content.includes('🔥')));
  res = await fetch(`${base}/api/quick-templates/${tplId}`, { method: 'DELETE', headers: { cookie: A.cookie } });
  t('xoa template -> 200', res.status === 200);
  res = await fetch(`${base}/api/quick-templates/${tplId}`, { method: 'DELETE', headers: { cookie: A.cookie } });
  t('xoa template lan 2 -> 404', res.status === 404);
  res = await fetch(`${base}/api/quick-templates`, { headers: { cookie: B.cookie } });
  body = await res.json();
  t('template cong ty khac -> rong', res.status === 200 && body.templates.length === 0);

  // ===== Cleanup =====
  const idList = threadIds.join(',');
  await pool.query(`DELETE FROM page_messages WHERE thread_id IN (${idList})`);
  await pool.query(`DELETE FROM page_threads WHERE id IN (${idList})`);
  await pool.execute('DELETE FROM page_accounts WHERE id = ?', [pageAccountId]);
  await pool.execute("DELETE FROM quick_templates WHERE company_id = 1 AND title = 'smoke-tpl'");
  await pool.execute('DELETE FROM sessions WHERE user_id = ?', [ou.insertId]);
  await pool.execute('DELETE FROM users WHERE id = ?', [ou.insertId]);
  await pool.execute('DELETE FROM companies WHERE id = ?', [oc.insertId]);

  let fails = 0;
  for (const r of results) {
    if (!r.ok) fails++;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}`);
  }
  console.log(`\n[smoke-threads] ${results.length - fails}/${results.length} pass`);

  server.close();
  await pool.end();
  process.exit(fails ? 1 : 0);
}

main().catch(async (err) => {
  console.error('[smoke-threads] LOI:', err);
  try { await pool.end(); } catch (_) {}
  process.exit(1);
});
