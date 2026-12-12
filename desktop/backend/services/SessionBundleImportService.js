/**
 * SessionBundleImportService — Nhập tài khoản Facebook 1-chạm bằng:
 *   - Mã phiên EASYCHAT_SESSION_V1:<base64> (xuất từ tiện ích EasyChat Session Exporter)
 *   - JSON phiên / JSON mảng Cookie (Cookie-Editor / EditThisCookie)
 *   - Chuỗi Cookie thô ("c_user=...; xs=...; datr=...; sb=...")
 *   + Proxy riêng tùy chọn (host:port | host:port:user:pass | http://user:pass@host:port | socks5://...)
 *
 * Lưu thông số môi trường Chrome (.crm-chrome-env.json) ngay trong thư mục profile
 * để ProcessManager tự áp dụng User-Agent, Language, Timezone, Window Size và Proxy
 * cho cả lần mở đầu tiên lẫn mọi lần khởi động lại sau này.
 */
const fs = require('fs');
const path = require('path');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');

let defaultDb;
function getDb() {
  if (!defaultDb) defaultDb = require('../database/db');
  return defaultDb;
}

const CHROME_ENV_FILENAME = '.crm-chrome-env.json';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rejectAfter(ms, message) {
  return new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms));
}

function parseProxySpec(rawProxy) {
  const text = String(rawProxy || '').trim();
  if (!text) return null;

  // Format 1: protocol://[user:pass@]host:port
  if (/^(?:https?|socks5h?|socks4):\/\//i.test(text)) {
    try {
      const u = new URL(text);
      const scheme = u.protocol.replace(/:$/, '').toLowerCase();
      const server = `${scheme}://${u.hostname}${u.port ? ':' + u.port : ''}`;
      return {
        raw: text,
        server,
        username: u.username ? decodeURIComponent(u.username) : null,
        password: u.password ? decodeURIComponent(u.password) : null
      };
    } catch (_) {
      return null;
    }
  }

  // Format 2: host:port:user:pass (phổ biến tại VN)
  const parts = text.split(':');
  if (parts.length === 4 && parts[0] && /^\d+$/.test(parts[1])) {
    return {
      raw: text,
      server: `http://${parts[0]}:${parts[1]}`,
      username: parts[2],
      password: parts[3]
    };
  }

  // Format 3: host:port
  if (parts.length === 2 && parts[0] && /^\d+$/.test(parts[1])) {
    return {
      raw: text,
      server: `http://${parts[0]}:${parts[1]}`,
      username: null,
      password: null
    };
  }

  return null;
}

function readProfileChromeEnv(profileDir) {
  if (!profileDir) return null;
  try {
    const filePath = path.join(profileDir, CHROME_ENV_FILENAME);
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function writeProfileChromeEnv(profileDir, env) {
  if (!profileDir || !env || typeof env !== 'object') return;
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(
      path.join(profileDir, CHROME_ENV_FILENAME),
      JSON.stringify(env, null, 2),
      'utf8'
    );
  } catch (_) {}
}

function normalizeCookiesList(rawCookies) {
  const out = [];
  const seen = new Set();

  const push = (name, value, extra = {}) => {
    const n = String(name || '').trim();
    const v = value == null ? '' : String(value).trim();
    if (!n || !v) return;
    const domain = String(extra.domain || '.facebook.com').trim();
    if (!/facebook\.com|messenger\.com/i.test(domain)) return;
    const cookiePath = String(extra.path || '/').trim() || '/';
    const key = `${domain}|${cookiePath}|${n}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      name: n,
      value: v,
      domain,
      path: cookiePath,
      secure: extra.secure !== false,
      httpOnly: Boolean(extra.httpOnly),
      sameSite: extra.sameSite || undefined,
      ...(extra.expirationDate && Number(extra.expirationDate) > 0 ? { expires: Number(extra.expirationDate) } : {})
    });
  };

  if (typeof rawCookies === 'string') {
    for (const part of rawCookies.split(';')) {
      const eq = part.indexOf('=');
      if (eq <= 0) continue;
      push(part.slice(0, eq), part.slice(eq + 1));
    }
  } else if (Array.isArray(rawCookies)) {
    for (const c of rawCookies) {
      if (!c || typeof c !== 'object') continue;
      push(c.name || c.key, c.value, c);
    }
  } else if (rawCookies && typeof rawCookies === 'object') {
    for (const [name, val] of Object.entries(rawCookies)) {
      if (val && typeof val === 'object') push(name, val.value, val);
      else push(name, val);
    }
  }
  return out;
}

function parseSessionBundle(rawSession, rawProxy = '') {
  const input = String(rawSession || '').trim();
  if (!input) {
    throw new Error('Vui lòng dán Mã Phiên EasyChat hoặc Cookie Facebook.');
  }

  let parsedObj = null;
  if (input.startsWith('EASYCHAT_SESSION_V1:')) {
    const b64 = input.slice('EASYCHAT_SESSION_V1:'.length).trim();
    try {
      const jsonText = Buffer.from(b64, 'base64').toString('utf8');
      parsedObj = JSON.parse(jsonText);
    } catch (_) {
      throw new Error('Mã Phiên EASYCHAT_SESSION_V1 không hợp lệ hoặc bị cắt thiếu ký tự.');
    }
  } else if (input.startsWith('{') || input.startsWith('[')) {
    try {
      parsedObj = JSON.parse(input);
    } catch (_) {
      throw new Error('Chuỗi JSON không hợp lệ.');
    }
  }

  let cookies = [];
  let env = {};
  let bundledProxy = '';

  if (Array.isArray(parsedObj)) {
    cookies = normalizeCookiesList(parsedObj);
  } else if (parsedObj && typeof parsedObj === 'object') {
    cookies = normalizeCookiesList(parsedObj.cookies || parsedObj.cookie || parsedObj);
    if (parsedObj.env && typeof parsedObj.env === 'object') {
      env = {
        userAgent: typeof parsedObj.env.userAgent === 'string' ? parsedObj.env.userAgent.trim() : '',
        language: typeof parsedObj.env.language === 'string' ? parsedObj.env.language.trim() : '',
        languages: Array.isArray(parsedObj.env.languages) ? parsedObj.env.languages : [],
        timezone: typeof parsedObj.env.timezone === 'string' ? parsedObj.env.timezone.trim() : '',
        platform: typeof parsedObj.env.platform === 'string' ? parsedObj.env.platform.trim() : '',
        screen: parsedObj.env.screen && typeof parsedObj.env.screen === 'object'
          ? {
              width: Number(parsedObj.env.screen.width || 0) || undefined,
              height: Number(parsedObj.env.screen.height || 0) || undefined
            }
          : undefined
      };
    }
    if (typeof parsedObj.proxy === 'string') bundledProxy = parsedObj.proxy.trim();
  } else {
    cookies = normalizeCookiesList(input);
  }

  const cUser = cookies.find((c) => c.name === 'c_user' && /^\d+$/.test(c.value));
  const xs = cookies.find((c) => c.name === 'xs' && c.value.length > 5);
  if (!cUser || !xs) {
    throw new Error('Không tìm thấy cookie đăng nhập hợp lệ (thiếu c_user hoặc xs). Hãy kiểm tra lại Facebook đã đăng nhập chưa.');
  }

  const effectiveProxyStr = String(rawProxy || bundledProxy || '').trim();
  const proxySpec = effectiveProxyStr ? parseProxySpec(effectiveProxyStr) : null;
  if (effectiveProxyStr && !proxySpec) {
    throw new Error('Định dạng Proxy không hợp lệ. Hỗ trợ: host:port, host:port:user:pass hoặc http://user:pass@host:port');
  }

  return {
    uid: cUser.value,
    cookies,
    env: {
      ...env,
      proxy: proxySpec ? effectiveProxyStr : ''
    },
    proxySpec
  };
}

function newPendingKey() {
  const now = new Date();
  const dateStr = now.toISOString().replace(/[-T:.Z]/g, '').substring(0, 14);
  const randomStr = Math.random().toString(36).substring(2, 7);
  return `pending_${dateStr}_${randomStr}`;
}

function saveCookieCacheToDb(accountId, cookies) {
  try {
    const database = getDb();
    database.exec(`
      CREATE TABLE IF NOT EXISTS page_api_config (
        key TEXT PRIMARY KEY,
        value TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);
    const normalized = cookies.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain || '.facebook.com',
      path: c.path || '/',
      secure: c.secure !== false,
      httpOnly: Boolean(c.httpOnly)
    }));
    database.prepare(`
      INSERT INTO page_api_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(`fb_cookies:${accountId}`, JSON.stringify(normalized));
  } catch (_) {}
}

async function waitForAttachedBrowser(processManager, pendingKey, timeoutMs = 35000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const browser = processManager.getAttachedBrowser(pendingKey);
    if (browser) return browser;
    await sleep(400);
  }
  return null;
}

async function waitForAccountRow(pendingKey, expectedUid, timeoutMs = 65000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(1800);
    const database = getDb();
    let row = database.prepare(
      'SELECT id, name FROM accounts WHERE profile_dir LIKE ? ORDER BY rowid DESC LIMIT 1'
    ).get(`%${pendingKey}%`);
    if (!row && expectedUid) {
      row = database.prepare('SELECT id, name FROM accounts WHERE id = ? LIMIT 1').get(String(expectedUid));
    }
    if (row) return row;
  }
  return null;
}

async function importSessionBundle({
  rawSession,
  proxy = '',
  ownerUserId,
  processManager,
  registerOwner,
  releaseOwner
}) {
  const bundle = parseSessionBundle(rawSession, proxy);
  const pendingKey = newPendingKey();
  const pendingProfileDir = path.join(APP_DATA_ROOT, 'profiles', pendingKey);
  fs.mkdirSync(pendingProfileDir, { recursive: true });

  // 1. Lưu owner marker + thông số môi trường Chrome (.crm-chrome-env.json) TRƯỚC khi mở Chrome
  fs.writeFileSync(
    path.join(pendingProfileDir, '.crm-pending-owner.json'),
    JSON.stringify({ owner_user_id: ownerUserId, created_at: new Date().toISOString(), source: 'session_bundle' })
  );
  writeProfileChromeEnv(pendingProfileDir, bundle.env);

  try {
    registerOwner(pendingKey, ownerUserId);

    // 2. Mở Chrome với profile mới (mở about:blank trước để bơm cookie xong mới vào Facebook)
    const launched = await Promise.race([
      processManager.startNewAccountProcess(pendingKey, { initialUrl: 'about:blank' }),
      rejectAfter(90000, 'Không khởi chạy được Chrome (quá thời gian chờ).')
    ]);
    if (!launched) throw new Error('Không khởi chạy được Chrome cho phiên nhập.');

    const browser = await waitForAttachedBrowser(processManager, pendingKey);
    if (!browser) throw new Error('Chrome không kết nối được CDP.');

    const pages = await Promise.race([
      browser.pages(),
      rejectAfter(20000, 'Không lấy được tab Chrome.')
    ]);
    const page = pages.find((p) => String(p.url() || '').includes('facebook.com')) || pages[0];
    if (!page) throw new Error('Không tìm thấy tab trình duyệt.');

    if (bundle.proxySpec?.username) {
      await page.authenticate({
        username: bundle.proxySpec.username,
        password: bundle.proxySpec.password || ''
      }).catch(() => {});
    }
    if (bundle.env.timezone) {
      try {
        const cdp = await page.createCDPSession();
        await cdp.send('Emulation.setTimezoneOverride', { timezoneId: bundle.env.timezone }).catch(() => {});
      } catch (_) {}
    }

    // 3. Xóa cookie ẩn danh tạm do lần mở đầu tạo ra, rồi bơm toàn bộ Cookie Facebook qua CDP Network.setCookie
    const cdp = await page.createCDPSession();
    await cdp.send('Network.enable').catch(() => {});
    await cdp.send('Network.clearBrowserCookies').catch(() => {});

    const mapSameSite = (val) => {
      const s = String(val || '').toLowerCase();
      if (s === 'strict') return 'Strict';
      if (s === 'lax') return 'Lax';
      if (s === 'no_restriction' || s === 'none') return 'None';
      return undefined;
    };

    let injectedCount = 0;
    for (const c of bundle.cookies) {
      const isMsgr = /messenger\.com/i.test(String(c.domain || ''));
      const cookieUrl = isMsgr ? 'https://www.messenger.com/' : 'https://www.facebook.com/';
      const cleanDomain = String(c.domain || (isMsgr ? '.messenger.com' : '.facebook.com')).trim();
      const sameSite = mapSameSite(c.sameSite);
      const isHostPrefix = String(c.name || '').startsWith('__Host-');
      const params = {
        name: c.name,
        value: c.value,
        url: cookieUrl,
        path: isHostPrefix ? '/' : (c.path || '/'),
        secure: (c.secure !== false) || sameSite === 'None' || isHostPrefix,
        httpOnly: Boolean(c.httpOnly)
      };
      if (!isHostPrefix && cleanDomain) params.domain = cleanDomain;
      if (sameSite) params.sameSite = sameSite;
      if (c.expires && Number(c.expires) > Date.now() / 1000) {
        params.expires = Math.floor(Number(c.expires));
      }
      try {
        const res = await cdp.send('Network.setCookie', params);
        if (res?.success) injectedCount += 1;
      } catch (cookieErr) {
        // Fallback tối giản không kèm domain/sameSite cho cookie đặc biệt
        try {
          const fbRes = await cdp.send('Network.setCookie', {
            name: c.name,
            value: c.value,
            url: cookieUrl,
            secure: true
          });
          if (fbRes?.success) injectedCount += 1;
        } catch (_) {}
      }
    }

    const jarCheck = await cdp.send('Network.getCookies', { urls: ['https://www.facebook.com/'] }).catch(() => ({ cookies: [] }));
    const jarList = jarCheck?.cookies || [];
    const hasInjectedAuth = jarList.some((c) => c.name === 'c_user') && jarList.some((c) => c.name === 'xs');
    console.log(`[SessionImport] Đã bơm ${injectedCount}/${bundle.cookies.length} cookie vào Chrome (c_user+xs=${hasInjectedAuth})`);
    if (!hasInjectedAuth) {
      throw new Error('Không thể ghi cookie đăng nhập (c_user/xs) vào Chrome.');
    }

    // 4. Mở Facebook Messenger kèm crm_pending_key để Extension tự nhận diện và đăng ký tài khoản vào CRM
    await Promise.race([
      page.goto(`https://www.facebook.com/messages/?crm_pending_key=${encodeURIComponent(pendingKey)}`, {
        waitUntil: 'domcontentloaded',
        timeout: 45000
      }),
      rejectAfter(60000, 'Không tải được facebook.com (kiểm tra lại mạng hoặc Proxy).')
    ]);

    await sleep(2200);
    const currentUrl = String(page.url() || '');
    const loginFormVisible = await page.evaluate(() => {
      const email = document.querySelector('input[name="email"]');
      const pass = document.querySelector('input[name="pass"]');
      return Boolean(email && pass);
    }).catch(() => false);
    if (/facebook\.com\/(login|checkpoint)/i.test(currentUrl) || loginFormVisible) {
      throw new Error(
        /checkpoint/i.test(currentUrl)
          ? 'Facebook yêu cầu xác minh Checkpoint cho phiên này. Hãy kiểm tra trên cửa sổ Chrome vừa mở.'
          : 'Cookie đã hết hạn hoặc bị Facebook từ chối — Chrome đang ở màn hình đăng nhập.'
      );
    }

    const row = await waitForAccountRow(pendingKey, bundle.uid);
    if (!row) {
      throw new Error('Hết thời gian chờ Extension nhận diện tài khoản — hãy kiểm tra cửa sổ Chrome xem Facebook đã vào trang chủ chưa.');
    }

    saveCookieCacheToDb(String(row.id), bundle.cookies);
    return {
      account_id: String(row.id),
      name: row.name || `FB ${bundle.uid}`,
      uid: bundle.uid,
      cookie_count: bundle.cookies.length,
      has_proxy: Boolean(bundle.proxySpec),
      env_applied: {
        userAgent: Boolean(bundle.env.userAgent),
        timezone: bundle.env.timezone || null,
        language: bundle.env.language || null
      }
    };
  } catch (err) {
    // Nếu không phải checkpoint để user tự xử lý, đóng Chrome lỗi cho gọn
    if (!/checkpoint/i.test(String(err?.message || ''))) {
      try { await processManager.stopAccountProcess(pendingKey); } catch (_) {}
    }
    throw err;
  } finally {
    releaseOwner(pendingKey);
  }
}

module.exports = {
  CHROME_ENV_FILENAME,
  parseProxySpec,
  readProfileChromeEnv,
  writeProfileChromeEnv,
  parseSessionBundle,
  importSessionBundle
};
