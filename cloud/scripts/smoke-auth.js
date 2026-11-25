const { pool } = require('../src/db');

const BASE_USER = { username: 'admin', password: 'admin123' };

function cookieFrom(res) {
  const raw = res.headers.get('set-cookie') || '';
  const pair = raw.split(';')[0];
  return pair || '';
}

async function main() {
  const app = require('../src/app');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const results = [];
  const t = (name, ok, detail = '') => results.push({ name, ok, detail });

  // 1. Thieu body -> 400
  let res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  t('login thieu du lieu -> 400', res.status === 400);

  // 2. Sai mat khau -> 401 INVALID_CREDENTIALS
  res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: BASE_USER.username, password: 'sai-roi' }) });
  let body = await res.json();
  t('login sai mat khau -> 401', res.status === 401 && body.code === 'INVALID_CREDENTIALS');

  // 3. Dung mat khau -> 200 + cookie HttpOnly
  res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(BASE_USER) });
  body = await res.json();
  const cookie = cookieFrom(res);
  t('login dung -> 200 + user + cookie', res.status === 200 && body.success && body.user.username === BASE_USER.username && cookie.startsWith('crm_session='));
  t('cookie HttpOnly + SameSite=Strict', /HttpOnly/i.test(res.headers.get('set-cookie')) && /SameSite=Strict/i.test(res.headers.get('set-cookie')));

  // 4. me khong cookie -> 401
  res = await fetch(`${base}/api/auth/me`);
  t('me khong cookie -> 401', res.status === 401);

  // 5. me co cookie -> 200 + company
  res = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
  body = await res.json();
  t('me co cookie -> 200 + company_name', res.status === 200 && body.user.company_id > 0 && Boolean(body.user.company_name));

  // 6. logout -> 200
  res = await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: { cookie } });
  t('logout -> 200', res.status === 200);

  // 7. cookie sau logout -> 401 (session da thu hoi)
  res = await fetch(`${base}/api/auth/me`, { headers: { cookie } });
  t('me sau logout -> 401', res.status === 401);

  let fails = 0;
  for (const r of results) {
    if (!r.ok) fails++;
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? ' — ' + r.detail : ''}`);
  }
  console.log(`\n[smoke-auth] ${results.length - fails}/${results.length} pass`);

  server.close();
  await pool.end();
  process.exit(fails ? 1 : 0);
}

main().catch((err) => {
  console.error('[smoke-auth] LOI:', err);
  process.exit(1);
});
