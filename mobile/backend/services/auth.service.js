const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { pool } = require('../models/db');

const COOKIE_NAME = 'crm_session';
const SESSION_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

class AuthError extends Error {
  constructor(code, message, status = 401) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > -1) {
      try {
        out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
      } catch (_) {
        out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
      }
    }
  }
  return out;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function publicUser(row) {
  return {
    id: Number(row.id),
    username: row.username,
    role: row.role,
    company_id: Number(row.company_id),
    company_name: row.company_name || null,
  };
}

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);
  await pool.execute(
    'INSERT INTO sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)',
    [userId, hashToken(token), expiresAt]
  );
  return { token, expiresAt };
}

async function getUserByToken(token) {
  if (!token) return null;
  await pool.execute('DELETE FROM sessions WHERE expires_at <= NOW()');
  const [rows] = await pool.execute(
    `SELECT s.id AS session_id, u.id, u.username, u.role, u.company_id, c.name AS company_name
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     JOIN companies c ON c.id = u.company_id
     WHERE s.token_hash = ? AND s.expires_at > NOW()`,
    [hashToken(token)]
  );
  if (!rows.length) return null;
  await pool.execute('UPDATE sessions SET last_seen_at = NOW() WHERE id = ?', [rows[0].session_id]);
  return publicUser(rows[0]);
}

async function login(username, password) {
  if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
    throw new AuthError('BAD_REQUEST', 'Nhập đủ tên đăng nhập và mật khẩu.', 400);
  }
  const [rows] = await pool.execute(
    'SELECT id, username, role, company_id, password_hash, status FROM users WHERE username = ? LIMIT 1',
    [username]
  );
  const row = rows[0];
  const ok = row && row.status === 'ACTIVE' && (await bcrypt.compare(password, row.password_hash));
  if (!ok) throw new AuthError('INVALID_CREDENTIALS', 'Sai tên đăng nhập hoặc mật khẩu.');
  const session = await createSession(row.id);
  return { user: publicUser(row), ...session };
}

async function revokeSession(token) {
  if (!token) return;
  await pool.execute('DELETE FROM sessions WHERE token_hash = ?', [hashToken(token)]);
}

function middleware() {
  return async (req, res, next) => {
    try {
      const token = parseCookies(req.headers.cookie || '')[COOKIE_NAME];
      const user = await getUserByToken(token);
      if (!user) {
        return res.status(401).json({ success: false, code: 'AUTH_REQUIRED', message: 'Vui lòng đăng nhập để tiếp tục.' });
      }
      req.user = user;
      req.sessionToken = token;
      next();
    } catch (err) {
      next(err);
    }
  };
}

function sessionCookie(token) {
  const parts = [`${COOKIE_NAME}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(SESSION_LIFETIME_MS / 1000)}`];
  if (String(process.env.COOKIE_SECURE || '').toLowerCase() === 'true') parts.push('Secure');
  return parts.join('; ');
}

function clearSessionCookie() {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (String(process.env.COOKIE_SECURE || '').toLowerCase() === 'true') parts.push('Secure');
  return parts.join('; ');
}

module.exports = {
  COOKIE_NAME,
  AuthError,
  createSession,
  getUserByToken,
  login,
  revokeSession,
  middleware,
  sessionCookie,
  clearSessionCookie,
  parseCookies,
};
