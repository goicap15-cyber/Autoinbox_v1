const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const geoip = require('geoip-lite');
const { UAParser } = require('ua-parser-js');
const { DatabaseSync } = require('node:sqlite');
const nodemailer = require('nodemailer');

const PORT = process.env.PORT || 3006;
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const DATA_DIR = path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const LICENSE_BASE = (process.env.LICENSE_ADMIN_URL || '').replace(/\/+$/, '');
const LICENSE_PASSWORD = process.env.LICENSE_ADMIN_PASSWORD || '';
const SITE_PUBLIC_URL = (process.env.SITE_PUBLIC_URL || 'https://easychat.vn').replace(/\/+$/, '');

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
  CREATE TABLE IF NOT EXISTS support_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    topic TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    scale TEXT,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'new',
    admin_note TEXT,
    ip_address TEXT,
    city TEXT,
    country TEXT,
    referrer TEXT,
    user_agent TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_support_status ON support_requests(status);
  CREATE INDEX IF NOT EXISTS idx_support_created ON support_requests(created_at);
`);

// Safe migration for email notification tracking columns on existing DBs
(() => {
  const cols = new Set(db.prepare('PRAGMA table_info(support_requests)').all().map((c) => c.name));
  if (!cols.has('email_status')) db.exec('ALTER TABLE support_requests ADD COLUMN email_status TEXT');
  if (!cols.has('email_error')) db.exec('ALTER TABLE support_requests ADD COLUMN email_error TEXT');
})();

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

/* ---------- Quick Support Requests (Contact Form -> Admin) ---------- */

const ALLOWED_REQUEST_STATUSES = new Set(['new', 'contacted', 'done', 'spam']);
const REQUEST_RATE_WINDOW_MS = 10 * 60 * 1000;
const REQUEST_RATE_MAX = 5;
const requestRateMap = new Map();

function checkRequestRateLimit(ip) {
  const key = ip || 'unknown';
  const now = Date.now();
  const list = (requestRateMap.get(key) || []).filter((t) => now - t < REQUEST_RATE_WINDOW_MS);
  if (list.length >= REQUEST_RATE_MAX) {
    requestRateMap.set(key, list);
    return false;
  }
  list.push(now);
  requestRateMap.set(key, list);
  if (requestRateMap.size > 2000) {
    for (const [k, arr] of requestRateMap.entries()) {
      const fresh = arr.filter((t) => now - t < REQUEST_RATE_WINDOW_MS);
      if (fresh.length) requestRateMap.set(k, fresh);
      else requestRateMap.delete(k);
    }
  }
  return true;
}

function getSupportRequestCounts() {
  const counts = { all: 0, new: 0, contacted: 0, done: 0, spam: 0 };
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM support_requests GROUP BY status').all();
  for (const r of rows) {
    const n = Number(r.n) || 0;
    counts.all += n;
    if (Object.prototype.hasOwnProperty.call(counts, r.status)) {
      counts[r.status] = n;
    }
  }
  return counts;
}

const insertSupportRequest = db.prepare(`
  INSERT INTO support_requests (
    topic, name, phone, scale, note, status, admin_note,
    ip_address, city, country, referrer, user_agent, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, 'new', '', ?, ?, ?, ?, ?, ?, ?)
`);

/* ---------- Gmail Notification Config & Mailer ---------- */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function parseEmailList(raw) {
  return String(raw || '')
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getRawNotifyEmailConfig() {
  try {
    const row = db.prepare('SELECT value FROM site_settings WHERE key = ?').get('notify_email_config');
    if (row && row.value) return JSON.parse(row.value);
  } catch (err) {
    console.error('[notify-email] read config error:', err.message);
  }
  return null;
}

function getEffectiveNotifyEmailConfig() {
  const saved = getRawNotifyEmailConfig() || {};
  const envHost = String(process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const envPort = parseInt(process.env.SMTP_PORT || '465', 10) || 465;
  const envUser = String(process.env.SMTP_USER || '').trim();
  const envPass = String(process.env.SMTP_PASS || '').trim();
  const envTo = String(process.env.NOTIFY_EMAIL || envUser || '').trim();

  const savedUser = String(saved.smtp_user || '').trim();
  const savedPass = String(saved.smtp_pass || '').trim();
  const smtp_user = savedUser || envUser;
  const smtp_pass = savedPass || envPass;
  const to_email = saved.to_email !== undefined ? String(saved.to_email || '').trim() : envTo;
  const enabled = saved.enabled !== undefined ? Boolean(saved.enabled) : Boolean(smtp_user && smtp_pass && to_email);
  const smtp_source = (savedUser && savedPass) ? 'admin' : (envUser && envPass ? 'env' : 'none');

  return {
    enabled,
    to_email,
    smtp_host: String(saved.smtp_host || envHost || 'smtp.gmail.com').trim(),
    smtp_port: Number(saved.smtp_port) || envPort,
    smtp_user,
    smtp_pass,
    smtp_source,
  };
}

function getSafeNotifyEmailConfig() {
  const c = getEffectiveNotifyEmailConfig();
  return {
    enabled: c.enabled,
    to_email: c.to_email,
    smtp_host: c.smtp_host,
    smtp_port: c.smtp_port,
    smtp_user: c.smtp_user,
    has_smtp_pass: Boolean(c.smtp_pass),
    smtp_source: c.smtp_source,
  };
}

function saveNotifyEmailConfig(input = {}) {
  const prev = getRawNotifyEmailConfig() || {};
  const enabled = Boolean(input.enabled);
  const toEmails = parseEmailList(input.to_email);
  for (const em of toEmails) {
    if (!EMAIL_RE.test(em)) {
      throw new Error('Địa chỉ Gmail nhận không hợp lệ: ' + em);
    }
  }
  const smtpUser = String(input.smtp_user || '').trim();
  if (smtpUser && !EMAIL_RE.test(smtpUser)) {
    throw new Error('Địa chỉ Gmail gửi (SMTP) không hợp lệ: ' + smtpUser);
  }
  const smtpPassRaw = typeof input.smtp_pass === 'string' ? input.smtp_pass.replace(/\s+/g, '') : '';
  const smtpPass = input.clear_smtp_pass ? '' : (smtpPassRaw || prev.smtp_pass || '');

  const next = {
    enabled,
    to_email: toEmails.join(', '),
    smtp_host: String(input.smtp_host || prev.smtp_host || process.env.SMTP_HOST || 'smtp.gmail.com').trim(),
    smtp_port: parseInt(input.smtp_port, 10) || prev.smtp_port || parseInt(process.env.SMTP_PORT || '465', 10) || 465,
    smtp_user: smtpUser,
    smtp_pass: smtpPass,
  };

  db.prepare(`
    INSERT INTO site_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run('notify_email_config', JSON.stringify(next), Date.now());

  return getSafeNotifyEmailConfig();
}

function escHtmlEmail(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function formatVnTime(ms) {
  return new Date(ms || Date.now()).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}

function createSmtpTransporter(cfg) {
  return nodemailer.createTransport({
    host: cfg.smtp_host || 'smtp.gmail.com',
    port: cfg.smtp_port || 465,
    secure: (cfg.smtp_port || 465) === 465,
    auth: { user: cfg.smtp_user, pass: cfg.smtp_pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000,
  });
}

async function sendSupportRequestEmail(record, { force = false } = {}) {
  const cfg = getEffectiveNotifyEmailConfig();
  if (!force && !cfg.enabled) {
    return { status: 'skipped', error: null };
  }
  const recipients = parseEmailList(cfg.to_email);
  if (!recipients.length) {
    return { status: 'skipped', error: 'Chưa cấu hình Gmail nhận thông báo' };
  }
  if (!cfg.smtp_user || !cfg.smtp_pass) {
    return { status: 'failed', error: 'Chưa cấu hình tài khoản Gmail gửi (SMTP_USER / App Password)' };
  }

  const digits = String(record.phone || '').replace(/\D/g, '');
  const loc = [record.city, record.country].filter(Boolean).join(', ') || 'Không xác định';
  const timeStr = formatVnTime(record.created_at);
  const subject = `[EasyChat] Yêu cầu mới #${record.id}: ${record.topic} — ${record.name} (${record.phone})`;

  const textLines = [
    `YÊU CẦU HỖ TRỢ MỚI #${record.id} — EASYCHAT`,
    `----------------------------------------`,
    `Nhu cầu:   ${record.topic}`,
    `Khách hàng: ${record.name}`,
    `SĐT / Zalo: ${record.phone}`,
    `Quy mô:    ${record.scale || '(Không ghi)'}`,
    `Ghi chú:   ${record.note || '(Không có)'}`,
    `Thời gian: ${timeStr} (Giờ VN)`,
    `Vị trí:    ${loc}`,
    `Quản lý:   ${SITE_PUBLIC_URL}/admin`,
  ];

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:580px;margin:0 auto;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden;background:#ffffff;color:#111827;">
      <div style="background:linear-gradient(135deg,#2563eb,#1d4ed8);padding:18px 22px;color:#ffffff;">
        <div style="font-size:12px;opacity:.88;letter-spacing:.05em;text-transform:uppercase;">EasyChat — Yêu cầu hỗ trợ mới #${record.id}</div>
        <div style="font-size:19px;font-weight:700;margin-top:4px;">${escHtmlEmail(record.topic)}</div>
      </div>
      <div style="padding:20px 22px;">
        <table style="width:100%;border-collapse:collapse;font-size:14px;">
          <tr><td style="padding:8px 0;color:#6b7280;width:130px;">Khách hàng</td><td style="padding:8px 0;font-weight:700;">${escHtmlEmail(record.name)}</td></tr>
          <tr><td style="padding:8px 0;color:#6b7280;border-top:1px solid #f1f5f9;">SĐT / Zalo</td><td style="padding:8px 0;border-top:1px solid #f1f5f9;font-weight:700;color:#1d4ed8;font-size:15px;">${escHtmlEmail(record.phone)}</td></tr>
          <tr><td style="padding:8px 0;color:#6b7280;border-top:1px solid #f1f5f9;">Quy mô</td><td style="padding:8px 0;border-top:1px solid #f1f5f9;">${escHtmlEmail(record.scale || '—')}</td></tr>
          <tr><td style="padding:8px 0;color:#6b7280;border-top:1px solid #f1f5f9;vertical-align:top;">Ghi chú</td><td style="padding:8px 0;border-top:1px solid #f1f5f9;white-space:pre-wrap;">${escHtmlEmail(record.note || '—')}</td></tr>
          <tr><td style="padding:8px 0;color:#6b7280;border-top:1px solid #f1f5f9;">Thời gian</td><td style="padding:8px 0;border-top:1px solid #f1f5f9;">${escHtmlEmail(timeStr)} · ${escHtmlEmail(loc)}</td></tr>
        </table>
        <div style="margin-top:18px;display:flex;gap:10px;flex-wrap:wrap;">
          ${digits ? `<a href="tel:${digits}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#16a34a;color:#fff;text-decoration:none;font-weight:700;font-size:13px;margin-right:8px;">📞 Gọi ngay</a>` : ''}
          ${digits ? `<a href="https://zalo.me/${digits}" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#0068ff;color:#fff;text-decoration:none;font-weight:700;font-size:13px;margin-right:8px;">💬 Nhắn Zalo</a>` : ''}
          <a href="${escHtmlEmail(SITE_PUBLIC_URL)}/admin" style="display:inline-block;padding:10px 16px;border-radius:8px;background:#f1f5f9;color:#1e293b;text-decoration:none;font-weight:700;font-size:13px;">Mở trang Admin →</a>
        </div>
      </div>
    </div>
  `;

  try {
    const transporter = createSmtpTransporter(cfg);
    await transporter.sendMail({
      from: `"EasyChat Support" <${cfg.smtp_user}>`,
      to: recipients.join(', '),
      subject,
      text: textLines.join('\n'),
      html,
    });
    return { status: 'sent', error: null };
  } catch (err) {
    return { status: 'failed', error: String(err.message || err).slice(0, 300) };
  }
}

async function notifySupportRequestByEmail(record) {
  const result = await sendSupportRequestEmail(record);
  try {
    db.prepare('UPDATE support_requests SET email_status = ?, email_error = ? WHERE id = ?')
      .run(result.status, result.error, record.id);
  } catch (err) {
    console.error('[notify-email] update status error:', err.message);
  }
  if (result.status === 'failed') {
    console.error(`[notify-email] request #${record.id} failed:`, result.error);
  }
  return result;
}

app.post('/api/public/support-requests', (req, res) => {
  try {
    const body = req.body || {};
    // Honeypot anti-bot field: silently accept without saving
    if (String(body.website || '').trim()) {
      return res.status(201).json({ success: true, data: { id: 0 } });
    }

    const ip = getClientIp(req);
    if (!checkRequestRateLimit(ip)) {
      return res.status(429).json({
        success: false,
        message: 'Bạn đã gửi quá nhiều yêu cầu trong thời gian ngắn. Vui lòng thử lại sau vài phút.',
      });
    }

    const clean = (v, max) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, max);
    const topic = clean(body.topic, 160) || 'Tư vấn báo giá Gói Full Combo';
    const name = clean(body.name, 120);
    const phoneRaw = clean(body.phone, 40);
    const phoneDigits = phoneRaw.replace(/[^\d+]/g, '');
    const scale = clean(body.scale, 160);
    const note = String(body.note || '').trim().slice(0, 1000);

    if (!name) {
      return res.status(400).json({ success: false, message: 'Vui lòng nhập Tên / Shop của bạn.' });
    }
    const digitCount = phoneDigits.replace(/\D/g, '').length;
    if (digitCount < 8 || digitCount > 15) {
      return res.status(400).json({
        success: false,
        message: 'Vui lòng nhập Số điện thoại / Zalo hợp lệ (8–15 chữ số).',
      });
    }

    const geo = geoip.lookup(ip) || {};
    const now = Date.now();
    const referrer = String(body.referrer || req.headers.referer || '').trim().slice(0, 400) || null;
    const ua = String(req.headers['user-agent'] || '').trim().slice(0, 400) || null;

    const info = insertSupportRequest.run(
      topic,
      name,
      phoneRaw,
      scale || null,
      note || null,
      ip || null,
      geo.city || null,
      geo.country || null,
      referrer,
      ua,
      now,
      now
    );

    const newId = Number(info.lastInsertRowid);
    const savedRecord = {
      id: newId,
      topic,
      name,
      phone: phoneRaw,
      scale: scale || null,
      note: note || null,
      city: geo.city || null,
      country: geo.country || null,
      created_at: now,
    };

    res.status(201).json({
      success: true,
      data: { id: newId, created_at: now },
    });

    setImmediate(() => {
      notifySupportRequestByEmail(savedRecord).catch((e) => console.error('[notify-email]', e.message));
    });
  } catch (err) {
    console.error('[support-requests] create error:', err.message);
    res.status(500).json({ success: false, message: 'Không thể gửi yêu cầu lúc này. Vui lòng thử lại sau.' });
  }
});

app.get('/api/admin/support-requests', requireAdmin, (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 25));
  const q = String(req.query.q || '').trim();
  const status = String(req.query.status || 'all').trim();

  const where = [];
  const params = [];
  if (status && status !== 'all' && ALLOWED_REQUEST_STATUSES.has(status)) {
    where.push('status = ?');
    params.push(status);
  }
  if (q) {
    where.push('(name LIKE ? OR phone LIKE ? OR topic LIKE ? OR scale LIKE ? OR note LIKE ? OR admin_note LIKE ? OR city LIKE ?)');
    const like = `%${q}%`;
    params.push(like, like, like, like, like, like, like);
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const total = db.prepare(`SELECT COUNT(*) AS n FROM support_requests ${whereSql}`).get(...params).n;
  const rows = db
    .prepare(`SELECT * FROM support_requests ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, (page - 1) * limit);

  res.json({
    success: true,
    data: { total, page, limit, rows, counts: getSupportRequestCounts() },
  });
});

app.patch('/api/admin/support-requests/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ success: false, message: 'ID không hợp lệ' });
  }
  const existing = db.prepare('SELECT * FROM support_requests WHERE id = ?').get(id);
  if (!existing) {
    return res.status(404).json({ success: false, message: 'Không tìm thấy yêu cầu' });
  }

  const body = req.body || {};
  let nextStatus = existing.status;
  if (body.status !== undefined) {
    const s = String(body.status).trim();
    if (!ALLOWED_REQUEST_STATUSES.has(s)) {
      return res.status(400).json({ success: false, message: 'Trạng thái không hợp lệ' });
    }
    nextStatus = s;
  }
  const nextNote = body.admin_note !== undefined
    ? String(body.admin_note || '').trim().slice(0, 1000)
    : (existing.admin_note || '');
  const now = Date.now();

  db.prepare('UPDATE support_requests SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?')
    .run(nextStatus, nextNote, now, id);

  const updated = db.prepare('SELECT * FROM support_requests WHERE id = ?').get(id);
  res.json({ success: true, data: { row: updated, counts: getSupportRequestCounts() } });
});

app.delete('/api/admin/support-requests/:id', requireAdmin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ success: false, message: 'ID không hợp lệ' });
  }
  const info = db.prepare('DELETE FROM support_requests WHERE id = ?').run(id);
  if (!info.changes) {
    return res.status(404).json({ success: false, message: 'Không tìm thấy yêu cầu' });
  }
  res.json({ success: true, data: { counts: getSupportRequestCounts() } });
});

app.post('/api/admin/support-requests/:id/resend-email', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ success: false, message: 'ID không hợp lệ' });
  }
  const record = db.prepare('SELECT * FROM support_requests WHERE id = ?').get(id);
  if (!record) {
    return res.status(404).json({ success: false, message: 'Không tìm thấy yêu cầu' });
  }
  const result = await sendSupportRequestEmail(record, { force: true });
  db.prepare('UPDATE support_requests SET email_status = ?, email_error = ? WHERE id = ?')
    .run(result.status, result.error, id);
  if (result.status !== 'sent') {
    return res.status(400).json({ success: false, message: result.error || 'Gửi email thất bại' });
  }
  res.json({ success: true, message: 'Đã gửi lại thông báo Gmail thành công.' });
});

app.get('/api/admin/notify-email-config', requireAdmin, (_req, res) => {
  res.json({ success: true, data: getSafeNotifyEmailConfig() });
});

app.put('/api/admin/notify-email-config', requireAdmin, (req, res) => {
  try {
    const saved = saveNotifyEmailConfig(req.body || {});
    res.json({ success: true, data: saved });
  } catch (err) {
    res.status(400).json({ success: false, message: err.message });
  }
});

app.post('/api/admin/notify-email-config/test', requireAdmin, async (_req, res) => {
  const cfg = getEffectiveNotifyEmailConfig();
  const recipients = parseEmailList(cfg.to_email);
  if (!recipients.length) {
    return res.status(400).json({ success: false, message: 'Vui lòng nhập Gmail nhận thông báo rồi bấm Lưu trước khi test.' });
  }
  if (!cfg.smtp_user || !cfg.smtp_pass) {
    return res.status(400).json({ success: false, message: 'Chưa có Gmail gửi hoặc App Password (16 ký tự). Vui lòng nhập rồi bấm Lưu trước.' });
  }
  try {
    const transporter = createSmtpTransporter(cfg);
    await transporter.sendMail({
      from: `"EasyChat Support" <${cfg.smtp_user}>`,
      to: recipients.join(', '),
      subject: '[EasyChat] Email kiểm tra kết nối Gmail thành công',
      text: `Kết nối gửi thông báo Gmail từ EasyChat Admin hoạt động tốt.\nThời gian: ${formatVnTime(Date.now())}\nTrang quản lý: ${SITE_PUBLIC_URL}/admin`,
      html: `<div style="font-family:Arial,sans-serif;padding:16px;border:1px solid #d1fae5;border-radius:10px;background:#ecfdf5;color:#065f46;"><strong>✓ Kết nối Gmail thành công!</strong><p style="margin:8px 0 0;font-size:13px;">Từ giờ khi có khách gửi form trên trang <b>/lien-he</b>, hệ thống sẽ tự động lưu vào Admin và bắn thông báo tới địa chỉ này.<br>Thời gian test: ${escHtmlEmail(formatVnTime(Date.now()))}</p></div>`,
    });
    res.json({ success: true, message: 'Đã gửi email test tới ' + recipients.join(', ') });
  } catch (err) {
    res.status(400).json({ success: false, message: 'Gửi test thất bại: ' + (err.message || err) });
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
