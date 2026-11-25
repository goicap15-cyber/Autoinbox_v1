const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const geoip = require('geoip-lite');
const { UAParser } = require('ua-parser-js');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3006;
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const DATA_DIR = path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const LICENSE_BASE = (process.env.LICENSE_ADMIN_URL || '').replace(/\/+$/, '');
const LICENSE_PASSWORD = process.env.LICENSE_ADMIN_PASSWORD || '';

const app = express();
app.use(express.json());
app.disable('x-powered-by');

/* ---------- Database ---------- */

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'downloads.db'));

db.exec(`
  CREATE TABLE IF NOT EXISTS app_downloads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip_address TEXT,
    country TEXT,
    city TEXT,
    region TEXT,
    os_name TEXT,
    browser TEXT,
    referrer TEXT,
    source TEXT,
    user_agent TEXT,
    downloaded_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_downloads_time ON app_downloads(downloaded_at);
  CREATE INDEX IF NOT EXISTS idx_downloads_ip ON app_downloads(ip_address);
  CREATE INDEX IF NOT EXISTS idx_downloads_city ON app_downloads(city);
  CREATE TABLE IF NOT EXISTS site_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER
  );
`);

const DEFAULT_CONTACT_CONFIG = {
  phone: { enabled: true, number: '0976347697', label: 'Gọi Hotline: 0976.347.697' },
  zalo: { enabled: true, url: 'https://zalo.me/0976347697', label: 'Chat Zalo ngay' },
  telegram: { enabled: true, url: 'https://t.me/ADSUP_SUPPORT', label: 'Telegram @ADSUP_SUPPORT' },
  messenger: { enabled: false, url: '', label: 'Chat Facebook Messenger' },
};

function normalizeContactConfig(raw = {}) {
  const cleanStr = (v, max = 240) => String(v || '').trim().slice(0, max);
  const phoneRaw = cleanStr(raw.phone?.number ?? DEFAULT_CONTACT_CONFIG.phone.number, 32);
  const phoneDigits = phoneRaw.replace(/[^\d+]/g, '');

  let zaloRaw = cleanStr(raw.zalo?.url ?? DEFAULT_CONTACT_CONFIG.zalo.url, 240);
  if (zaloRaw && !/^https?:\/\//i.test(zaloRaw)) {
    const zDigits = zaloRaw.replace(/[^\d]/g, '');
    zaloRaw = zDigits ? 'https://zalo.me/' + zDigits : 'https://' + zaloRaw;
  }

  let tgRaw = cleanStr(raw.telegram?.url ?? DEFAULT_CONTACT_CONFIG.telegram.url, 240);
  if (tgRaw && !/^https?:\/\//i.test(tgRaw)) {
    const handle = tgRaw.replace(/^@+/, '').replace(/^t\.me\//i, '');
    tgRaw = handle ? 'https://t.me/' + handle : '';
  }

  let msgRaw = cleanStr(raw.messenger?.url ?? '', 240);
  if (msgRaw && !/^https?:\/\//i.test(msgRaw)) {
    msgRaw = 'https://m.me/' + msgRaw.replace(/^@+/, '').replace(/^m\.me\//i, '');
  }

  return {
    phone: {
      enabled: raw.phone?.enabled !== undefined ? Boolean(raw.phone.enabled) : DEFAULT_CONTACT_CONFIG.phone.enabled,
      number: phoneDigits,
      label: cleanStr(raw.phone?.label, 80) || (phoneRaw ? 'Gọi Hotline: ' + phoneRaw : 'Gọi Hotline'),
    },
    zalo: {
      enabled: raw.zalo?.enabled !== undefined ? Boolean(raw.zalo.enabled) : DEFAULT_CONTACT_CONFIG.zalo.enabled,
      url: zaloRaw,
      label: cleanStr(raw.zalo?.label, 80) || 'Chat Zalo ngay',
    },
    telegram: {
      enabled: raw.telegram?.enabled !== undefined ? Boolean(raw.telegram.enabled) : DEFAULT_CONTACT_CONFIG.telegram.enabled,
      url: tgRaw,
      label: cleanStr(raw.telegram?.label, 80) || 'Chat Telegram ngay',
    },
    messenger: {
      enabled: Boolean(raw.messenger?.enabled),
      url: msgRaw,
      label: cleanStr(raw.messenger?.label, 80) || 'Chat Facebook Messenger',
    },
  };
}

function getContactConfig() {
  try {
    const row = db.prepare('SELECT value FROM site_settings WHERE key = ?').get('contact_config');
    if (row && row.value) return normalizeContactConfig(JSON.parse(row.value));
  } catch (err) {
    console.error('[contact-config] read error:', err.message);
  }
  return DEFAULT_CONTACT_CONFIG;
}

function saveContactConfig(input) {
  const cfg = normalizeContactConfig(input);
  db.prepare(`
    INSERT INTO site_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run('contact_config', JSON.stringify(cfg), Date.now());
  return cfg;
}

const insertDownload = db.prepare(`
  INSERT INTO app_downloads (ip_address, country, city, region, os_name, browser, referrer, source, user_agent, downloaded_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

/* ---------- Helpers ---------- */

const VN_OFFSET_MS = 7 * 60 * 60 * 1000;

function vnDayStartMs(offsetDays = 0) {
  const vn = new Date(Date.now() + VN_OFFSET_MS);
  const y = vn.getUTCFullYear();
  const m = vn.getUTCMonth();
  const d = vn.getUTCDate();
  return Date.UTC(y, m, d - offsetDays) - VN_OFFSET_MS;
}

function vnMonthStartMs() {
  const vn = new Date(Date.now() + VN_OFFSET_MS);
  return Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), 1) - VN_OFFSET_MS;
}

function getClientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (cf) return String(cf).trim();
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function getLatestInstaller() {
  const dir = path.join(PUBLIC_DIR, 'tai-app');
  const files = fs.readdirSync(dir)
    .filter((f) => /^EasyChat-Setup-.*\.exe$/i.test(f))
    .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? files[0].f : null;
}

function sanitizeSource(raw) {
  const s = String(raw || '').trim().slice(0, 100);
  return s ? s.replace(/[^\w\-.:@ ]+/g, '') : null;
}

function logDownload({ ip, ua, referrer, source }) {
  try {
    const geo = geoip.lookup(ip) || {};
    const r = new UAParser(ua).getResult();
    const os = r.os.name ? [r.os.name, r.os.version].filter(Boolean).join(' ') : 'Khác';
    const browser = r.browser.name ? [r.browser.name, r.browser.major].filter(Boolean).join(' ') : 'Khác';
    insertDownload.run(
      ip,
      geo.country || null,
      geo.city || null,
      geo.region || null,
      os,
      browser,
      referrer || null,
      source,
      ua || null,
      Date.now()
    );
  } catch (err) {
    console.error('[download-log]', err.message);
  }
}

/* ---------- License Admin (VPS) client — dữ liệu phễu khách hàng ---------- */

const LICENSE_CACHE_MS = 120e3;
let licenseToken = null;
let licenseCache = { at: 0, users: [], licenses: [] };

async function licenseLogin() {
  const res = await fetch(LICENSE_BASE + '/api/admin/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: LICENSE_PASSWORD }),
  });
  const json = await res.json().catch(() => ({}));
  if (!json.success) throw new Error(json.message || 'Đăng nhập License Admin thất bại');
  licenseToken = json.token;
}

async function licenseFetch(pathname) {
  if (!licenseToken) await licenseLogin();
  let res = await fetch(LICENSE_BASE + pathname, { headers: { Authorization: 'Bearer ' + licenseToken } });
  if (res.status === 401) {
    licenseToken = null;
    await licenseLogin();
    res = await fetch(LICENSE_BASE + pathname, { headers: { Authorization: 'Bearer ' + licenseToken } });
  }
  const json = await res.json().catch(() => ({}));
  if (!json.success) throw new Error(json.message || 'License Admin trả lỗi');
  return json.data || [];
}

async function getLicenseData() {
  if (Date.now() - licenseCache.at < LICENSE_CACHE_MS && licenseCache.users.length) return licenseCache;
  if (!LICENSE_BASE || !LICENSE_PASSWORD) throw new Error('Chưa cấu hình LICENSE_ADMIN_URL / LICENSE_ADMIN_PASSWORD trong .env');
  const [users, licenses] = await Promise.all([
    licenseFetch('/api/admin/client-users'),
    licenseFetch('/api/admin/licenses'),
  ]);
  licenseCache = { at: Date.now(), users, licenses };
  return licenseCache;
}

/* ---------- Tracking endpoint ---------- */

app.get('/api/downloads/windows', (req, res) => {
  const file = getLatestInstaller();
  if (!file) return res.status(404).send('Installer khong ton tai');
  const ctx = {
    ip: getClientIp(req),
    ua: req.headers['user-agent'],
    referrer: req.headers.referer,
    source: sanitizeSource(req.query.src),
  };
  res.redirect(302, '/tai-app/' + encodeURIComponent(file));
  setImmediate(() => logDownload(ctx));
});

/* ---------- Admin auth ---------- */

const adminSessions = new Set();

app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) {
    return res.status(500).json({ success: false, message: 'Chua cau hinh ADMIN_PASSWORD trong .env' });
  }
  if (String(req.body?.password || '') !== ADMIN_PASSWORD) {
    return res.status(401).json({ success: false, message: 'Mat khau khong dung' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.add(token);
  res.json({ success: true, token });
});

function requireAdmin(req, res, next) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !adminSessions.has(token)) {
    return res.status(401).json({ success: false, message: 'Chua dang nhap' });
  }
  next();
}

/* ---------- Admin stats API ---------- */

app.get('/api/admin/downloads/summary', requireAdmin, (req, res) => {
  const bounds = {
    today: [vnDayStartMs(0), Date.now()],
    yesterday: [vnDayStartMs(1), vnDayStartMs(0)],
    week: [Date.now() - 7 * 24 * 60 * 60 * 1000, Date.now()],
    month: [vnMonthStartMs(), Date.now()],
  };
  const period = {};
  for (const [key, [from, to]] of Object.entries(bounds)) {
    const row = db
      .prepare(
        'SELECT COUNT(*) AS clicks, COUNT(DISTINCT ip_address) AS uniqueIps FROM app_downloads WHERE downloaded_at >= ? AND downloaded_at <= ?'
      )
      .get(from, to);
    period[key] = { clicks: row.clicks, uniqueIps: row.uniqueIps };
  }

  const cityTotalRow = db
    .prepare('SELECT COUNT(*) AS n FROM app_downloads WHERE downloaded_at >= ? AND city IS NOT NULL')
    .get(bounds.month[0]);
  const cities = db
    .prepare(
      `SELECT COALESCE(city, 'Không xác định') AS city, country, COUNT(*) AS count
       FROM app_downloads WHERE downloaded_at >= ?
       GROUP BY COALESCE(city, 'Không xác định'), country
       ORDER BY count DESC LIMIT 10`
    )
    .all(bounds.month[0])
    .map((r) => ({
      ...r,
      pct: cityTotalRow.n ? Math.round((r.count / cityTotalRow.n) * 100) : 0,
    }));

  const sources = db
    .prepare(
      `SELECT COALESCE(source, '(Trực tiếp / Không rõ)') AS source, COUNT(*) AS count
       FROM app_downloads WHERE downloaded_at >= ?
       GROUP BY source ORDER BY count DESC LIMIT 10`
    )
    .all(bounds.month[0]);

  const hourly = new Array(24).fill(0);
  for (const row of db.prepare('SELECT downloaded_at FROM app_downloads WHERE downloaded_at >= ?').all(vnDayStartMs(6))) {
    const vnHour = new Date(row.downloaded_at + VN_OFFSET_MS).getUTCHours();
    hourly[vnHour]++;
  }

  res.json({
    success: true,
    data: {
      period,
      topCities: cities,
      topSources: sources,
      hourly,
      latestInstaller: getLatestInstaller(),
    },
  });
});

app.get('/api/admin/downloads/logs', requireAdmin, (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const q = String(req.query.q || '').trim();
  const from = req.query.from ? new Date(`${req.query.from}T00:00:00+07:00`).getTime() : null;
  const to = req.query.to ? new Date(`${req.query.to}T00:00:00+07:00`).getTime() + 24 * 60 * 60 * 1000 : null;

  const where = [];
  const params = [];
  if (q) {
    where.push('(ip_address LIKE ? OR city LIKE ? OR source LIKE ? OR referrer LIKE ? OR os_name LIKE ? OR browser LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like, like, like, like);
  }
  if (from) {
    where.push('downloaded_at >= ?');
    params.push(from);
  }
  if (to) {
    where.push('downloaded_at <= ?');
    params.push(to);
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const total = db.prepare(`SELECT COUNT(*) AS n FROM app_downloads ${whereSql}`).get(...params).n;
  const rows = db
    .prepare(`SELECT * FROM app_downloads ${whereSql} ORDER BY downloaded_at DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, (page - 1) * limit);

  res.json({ success: true, data: { total, page, limit, rows } });
});

function buildBuckets(period) {
  const buckets = [];
  if (period === 'today' || period === 'yesterday') {
    const from = vnDayStartMs(period === 'today' ? 0 : 1);
    for (let h = 0; h < 24; h++) {
      buckets.push({ from: from + h * 3600e3, to: from + (h + 1) * 3600e3, label: String(h) });
    }
  } else if (period === '7d' || period === '1m') {
    const days = period === '7d' ? 7 : 30;
    for (let i = days - 1; i >= 0; i--) {
      const from = vnDayStartMs(i);
      const vn = new Date(from + VN_OFFSET_MS);
      buckets.push({
        from,
        to: vnDayStartMs(i - 1),
        label: period === '7d' ? `${vn.getUTCDate()}/${vn.getUTCMonth() + 1}` : String(vn.getUTCDate()),
      });
    }
  } else if (period === '3m' || period === '6m' || period === '1y') {
    const months = period === '1y' ? 12 : period === '6m' ? 6 : 3;
    const vn = new Date(Date.now() + VN_OFFSET_MS);
    for (let i = months - 1; i >= 0; i--) {
      const from = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() - i, 1) - VN_OFFSET_MS;
      const to = Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth() - i + 1, 1) - VN_OFFSET_MS;
      const d = new Date(from + VN_OFFSET_MS);
      buckets.push({ from, to, label: `${d.getUTCMonth() + 1}/${d.getUTCFullYear()}` });
    }
  }
  return buckets.length ? buckets : null;
}

function countPerBucket(timestamps, buckets) {
  const counts = new Array(buckets.length).fill(0);
  for (const t of timestamps) {
    for (let i = 0; i < buckets.length; i++) {
      if (t >= buckets[i].from && t < buckets[i].to) {
        counts[i]++;
        break;
      }
    }
  }
  return counts;
}

app.get('/api/admin/downloads/trend', requireAdmin, (req, res) => {
  const buckets = buildBuckets(String(req.query.period || '7d'));
  if (!buckets) return res.status(400).json({ success: false, message: 'period khong hop le' });

  const counts = countPerBucket(
    db.prepare('SELECT downloaded_at FROM app_downloads WHERE downloaded_at >= ? AND downloaded_at < ?')
      .all(buckets[0].from, buckets[buckets.length - 1].to)
      .map((r) => r.downloaded_at),
    buckets
  );
  const uniqueIps = db
    .prepare('SELECT COUNT(DISTINCT ip_address) AS n FROM app_downloads WHERE downloaded_at >= ? AND downloaded_at < ?')
    .get(buckets[0].from, buckets[buckets.length - 1].to).n;

  res.json({
    success: true,
    data: { period: req.query.period || '7d', labels: buckets.map((b) => b.label), counts, total: counts.reduce((a, b) => a + b, 0), uniqueIps },
  });
});

app.get('/api/admin/funnel', requireAdmin, async (req, res) => {
  const buckets = buildBuckets(String(req.query.period || '7d'));
  if (!buckets) return res.status(400).json({ success: false, message: 'period khong hop le' });
  const rangeFrom = buckets[0].from;
  const rangeTo = buckets[buckets.length - 1].to;

  const downloads = countPerBucket(
    db.prepare('SELECT downloaded_at FROM app_downloads WHERE downloaded_at >= ? AND downloaded_at < ?')
      .all(rangeFrom, rangeTo)
      .map((r) => r.downloaded_at),
    buckets
  );

  let registrations = null;
  let keys = null;
  let logins = null;
  let licenseError = null;
  try {
    const { users, licenses } = await getLicenseData();
    registrations = countPerBucket(
      users.map((u) => (u.created_at ? Date.parse(u.created_at) : NaN)).filter((t) => !Number.isNaN(t)),
      buckets
    );
    keys = countPerBucket(
      licenses.map((l) => (l.created_at ? Date.parse(l.created_at) : NaN)).filter((t) => !Number.isNaN(t)),
      buckets
    );
    let inRange = 0;
    let ever = 0;
    let lastMs = 0;
    for (const u of users) {
      const t = u.last_login_at ? Date.parse(u.last_login_at) : NaN;
      if (Number.isNaN(t)) continue;
      ever++;
      if (t >= rangeFrom && t < rangeTo) inRange++;
      if (t > lastMs) lastMs = t;
    }
    logins = { total: users.length, inRange, ever, lastMs: lastMs || null };
  } catch (err) {
    licenseError = err.message;
  }

  const sum = (a) => (a ? a.reduce((x, y) => x + y, 0) : null);
  res.json({
    success: true,
    data: {
      period: req.query.period || '7d',
      labels: buckets.map((b) => b.label),
      downloads,
      registrations,
      keys,
      logins,
      licenseError,
      totals: { downloads: sum(downloads), registrations: sum(registrations), keys: sum(keys) },
    },
  });
});

app.get('/api/admin/license-data', requireAdmin, async (req, res) => {
  try {
    const data = await getLicenseData();
    res.json({ success: true, data: { users: data.users, licenses: data.licenses, cachedAt: data.at } });
  } catch (err) {
    res.status(502).json({ success: false, message: 'License Admin: ' + err.message });
  }
});

/* ---------- Contact Floating Icons Config ---------- */
app.get('/api/public/contact-config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, data: getContactConfig() });
});

app.get('/api/admin/contact-config', requireAdmin, (_req, res) => {
  res.json({ success: true, data: getContactConfig() });
});

app.put('/api/admin/contact-config', requireAdmin, (req, res) => {
  try {
    const saved = saveContactConfig(req.body || {});
    res.json({ success: true, data: saved });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

/* ---------- Static site + legacy path ---------- */

app.get(['/gioi-thieu', '/gioi-thieu.html'], (_req, res) => res.redirect(301, '/'));
app.get(['/huong-dan-dang-nhap', '/huong-dan-dang-nhap.html'], (_req, res) => res.redirect(301, '/huong-dan#buoc-1'));
app.get(['/huong-dan-ket-noi', '/huong-dan-ket-noi.html'], (_req, res) => res.redirect(301, '/huong-dan#buoc-2'));
app.get(['/huong-dan-tra-loi-tin-nhan', '/huong-dan-tra-loi-tin-nhan.html'], (_req, res) => res.redirect(301, '/huong-dan#buoc-4'));
app.get(['/huong-dan-tu-dong-hoa', '/huong-dan-tu-dong-hoa.html'], (_req, res) => res.redirect(301, '/huong-dan#buoc-6'));
app.get(['/huong-dan-gui-chien-dich', '/huong-dan-gui-chien-dich.html'], (_req, res) => res.redirect(301, '/huong-dan#buoc-7'));
app.get(['/huong-dan-phan-quyen', '/huong-dan-phan-quyen.html'], (_req, res) => res.redirect(301, '/huong-dan#buoc-8'));
app.get(['/goi-spam-tin-nhan', '/goi-spam-tin-nhan.html'], (_req, res) => res.redirect(301, '/bang-gia#goi-1'));
app.get(['/goi-dong-bo-page', '/goi-dong-bo-page.html'], (_req, res) => res.redirect(301, '/bang-gia#goi-2'));
app.get(['/goi-dong-bo-nick', '/goi-dong-bo-nick.html'], (_req, res) => res.redirect(301, '/bang-gia#goi-3'));
app.get(['/goi-full-combo', '/goi-full-combo.html'], (_req, res) => res.redirect(301, '/bang-gia#goi-4'));
app.use(express.static(PUBLIC_DIR, { extensions: ['html'] }));

app.listen(PORT, () => {
  console.log(`Site server: http://localhost:${PORT}`);
  console.log(`Admin tai:   http://localhost:${PORT}/admin`);
  if (!ADMIN_PASSWORD) console.warn('CANH BAO: ADMIN_PASSWORD chua set trong site_server/.env');
});
