const https = require('https');
const { decryptToken } = require('../utils/tokenEncryption');
const { generateTotp } = require('../utils/totp');
const { readProfileChromeEnv } = require('./SessionBundleImportService');

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function ensureConfigTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS page_api_config (
      key TEXT PRIMARY KEY,
      value TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

function normalizeCookieList(cookies) {
  if (!Array.isArray(cookies)) return [];
  const out = [];
  const seen = new Set();
  for (const c of cookies) {
    if (!c || typeof c !== 'object') continue;
    const name = String(c.name || '').trim();
    const value = c.value == null ? '' : String(c.value).trim();
    if (!name || !value) continue;
    const domain = String(c.domain || '.facebook.com').trim();
    if (!/facebook\.com|messenger\.com/i.test(domain)) continue;
    const cookiePath = String(c.path || '/').trim() || '/';
    const dedupKey = `${domain}|${cookiePath}|${name}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({
      name,
      value,
      domain,
      path: cookiePath,
      expires: Number(c.expires || c.expirationDate || 0),
      secure: c.secure !== false,
      httpOnly: Boolean(c.httpOnly),
      ...(c.sameSite ? { sameSite: c.sameSite } : {}),
    });
  }
  return out;
}

function hasRequiredAuthCookies(cookies, expectedAccountId = null) {
  if (!Array.isArray(cookies) || !cookies.length) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  const cUser = cookies.find((c) => c && c.name === 'c_user' && String(c.value || '').trim());
  const xs = cookies.find((c) => c && c.name === 'xs' && String(c.value || '').trim().length > 4);
  if (!cUser || !xs) return false;
  if (expectedAccountId && /^[0-9]+$/.test(String(expectedAccountId)) && String(cUser.value) !== String(expectedAccountId)) {
    return false;
  }
  if (Number(cUser.expires) > 0 && Number(cUser.expires) < nowSec - 60) return false;
  if (Number(xs.expires) > 0 && Number(xs.expires) < nowSec - 60) return false;
  return true;
}

function setCookieMeta(db, accountId, patch = {}) {
  try {
    const accId = String(accountId || '').trim();
    if (!accId) return null;
    ensureConfigTable(db);
    const prevRow = db.prepare('SELECT value FROM page_api_config WHERE key = ?').get(`fb_cookie_meta:${accId}`);
    let prev = {};
    if (prevRow?.value) {
      try { prev = JSON.parse(prevRow.value) || {}; } catch (_) {}
    }
    const next = {
      ...prev,
      ...patch,
      updated_at: patch.updated_at || prev.updated_at || new Date().toISOString(),
      checked_at: patch.checked_at || new Date().toISOString(),
    };
    db.prepare(`
      INSERT INTO page_api_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(`fb_cookie_meta:${accId}`, JSON.stringify(next));
    return next;
  } catch (_) {
    return null;
  }
}

function getCookieMeta(db, accountId) {
  try {
    const accId = String(accountId || '').trim();
    if (!accId) return { status: 'UNKNOWN', has_saved_cookies: false };
    const cookieRow = db.prepare('SELECT value, updated_at FROM page_api_config WHERE key = ?').get(`fb_cookies:${accId}`);
    let cookies = null;
    if (cookieRow?.value) {
      try { cookies = JSON.parse(cookieRow.value); } catch (_) {}
    }
    const hasValidSaved = hasRequiredAuthCookies(cookies, accId);
    const metaRow = db.prepare('SELECT value FROM page_api_config WHERE key = ?').get(`fb_cookie_meta:${accId}`);
    let meta = {};
    if (metaRow?.value) {
      try { meta = JSON.parse(metaRow.value) || {}; } catch (_) {}
    }
    const status = meta.status || (hasValidSaved ? 'LIVE' : 'DIE');
    return {
      status,
      reason: meta.reason || null,
      checked_at: meta.checked_at || cookieRow?.updated_at || null,
      updated_at: meta.updated_at || cookieRow?.updated_at || null,
      has_saved_cookies: Boolean(Array.isArray(cookies) && cookies.length > 0),
      has_valid_auth_cookies: hasValidSaved,
    };
  } catch (_) {
    return { status: 'UNKNOWN', has_saved_cookies: false, has_valid_auth_cookies: false };
  }
}

function saveAccountCookies(db, accountId, rawCookies, metaPatch = {}) {
  try {
    const accId = String(accountId || '').trim();
    if (!/^[0-9]+$/.test(accId)) return false;
    const normalized = normalizeCookieList(rawCookies);
    if (!hasRequiredAuthCookies(normalized, accId)) return false;
    ensureConfigTable(db);
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO page_api_config (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(`fb_cookies:${accId}`, JSON.stringify(normalized));
    setCookieMeta(db, accId, {
      status: 'LIVE',
      reason: 'SAVED_LIVE_SESSION',
      updated_at: nowIso,
      checked_at: nowIso,
      ...metaPatch,
    });
    return true;
  } catch (_) {
    return false;
  }
}

function loadSavedAccountCookies(db, accountId) {
  try {
    const accId = String(accountId || '').trim();
    const row = db.prepare('SELECT value FROM page_api_config WHERE key = ?').get(`fb_cookies:${accId}`);
    if (!row?.value) return null;
    const cookies = JSON.parse(row.value);
    if (!Array.isArray(cookies) || !cookies.length) return null;
    return hasRequiredAuthCookies(cookies, accId) ? cookies : null;
  } catch (_) {
    return null;
  }
}

function markAccountCookieDie(db, accountId, reason = 'SESSION_EXPIRED', isCheckpoint = false) {
  const accId = String(accountId || '').trim();
  if (!accId) return null;
  const meta = setCookieMeta(db, accId, {
    status: 'DIE',
    reason,
    is_checkpoint: Boolean(isCheckpoint),
    checked_at: new Date().toISOString(),
  });
  try {
    const nextStatus = isCheckpoint ? 'CHECKPOINT' : 'DISCONNECTED';
    db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(nextStatus, accId);
  } catch (_) {}
  return meta;
}

function buildFacebookCookieHeader(cookies) {
  const seen = new Map();
  for (const c of cookies || []) {
    if (!c || !c.name || c.value == null) continue;
    const domain = String(c.domain || '.facebook.com').replace(/^\./, '').toLowerCase();
    if (!domain.endsWith('facebook.com')) continue;
    seen.set(c.name, String(c.value));
  }
  return [...seen.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function probeCookiesLiveHttp(accountId, cookies, options = {}) {
  const accId = String(accountId || '').trim();
  if (!hasRequiredAuthCookies(cookies, accId)) {
    return Promise.resolve({
      live: false,
      status: 'DIE',
      isCheckpoint: false,
      reason: 'MISSING_OR_EXPIRED_COOKIE',
    });
  }

  if (options.profileDir) {
    const env = readProfileChromeEnv(options.profileDir);
    if (env?.proxy && String(env.proxy).trim()) {
      return Promise.resolve({
        live: true,
        status: 'DEFER_TO_CDP',
        isCheckpoint: false,
        reason: 'ACCOUNT_HAS_CUSTOM_PROXY',
      });
    }
  }

  const cookieHeader = buildFacebookCookieHeader(cookies);
  if (!cookieHeader) {
    return Promise.resolve({
      live: false,
      status: 'DIE',
      isCheckpoint: false,
      reason: 'EMPTY_FB_COOKIE_HEADER',
    });
  }

  const userAgent = (() => {
    if (options.profileDir) {
      const env = readProfileChromeEnv(options.profileDir);
      if (env?.userAgent) return env.userAgent;
    }
    return DEFAULT_UA;
  })();

  return new Promise((resolve) => {
    let authDeletedByServer = false;

    const follow = (targetUrl, hopsLeft) => {
      if (hopsLeft <= 0) {
        return resolve({ live: true, status: 'LIVE', isCheckpoint: false, reason: 'MAX_REDIRECTS_ASSUME_LIVE' });
      }
      if (/facebook\.com\/(?:checkpoint|recover)/i.test(targetUrl)) {
        return resolve({ live: false, status: 'DIE', isCheckpoint: true, reason: 'CHECKPOINT_REDIRECT' });
      }
      if (/facebook\.com\/login(?:\.php|\/|\?|$)/i.test(targetUrl)) {
        return resolve({ live: false, status: 'DIE', isCheckpoint: false, reason: 'LOGIN_REDIRECT' });
      }

      const req = https.get(targetUrl, {
        timeout: 8000,
        headers: {
          'User-Agent': userAgent,
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7',
          'Sec-Fetch-Dest': 'document',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'none',
          'Upgrade-Insecure-Requests': '1',
          'Cookie': cookieHeader,
        },
      }, (res) => {
        const setCookies = Array.isArray(res.headers['set-cookie']) ? res.headers['set-cookie'] : [];
        for (const sc of setCookies) {
          if (/^(?:c_user|xs)=(?:deleted|;|\s*$)/i.test(String(sc || '').trim())
            || (/\b(?:c_user|xs)=/i.test(String(sc || '')) && /Max-Age=0/i.test(String(sc || '')))) {
            authDeletedByServer = true;
          }
        }

        if (authDeletedByServer) {
          res.resume();
          return resolve({ live: false, status: 'DIE', isCheckpoint: false, reason: 'SERVER_CLEARED_AUTH_COOKIE' });
        }

        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, targetUrl).toString();
          } catch (_) {
            return resolve({ live: true, status: 'LIVE', isCheckpoint: false, reason: 'REDIRECT_PARSE_SKIP' });
          }
          return follow(nextUrl, hopsLeft - 1);
        }

        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          if (total < 512 * 1024) {
            chunks.push(chunk);
            total += chunk.length;
          }
        });
        res.on('end', () => {
          if (res.statusCode >= 500) {
            return resolve({ live: true, status: 'NETWORK_TRANSIENT', isCheckpoint: false, reason: `HTTP_${res.statusCode}` });
          }
          const html = Buffer.concat(chunks).toString('utf8');
          if (/facebook\.com\/checkpoint/i.test(html) && !html.includes(`"USER_ID":"${accId}"`)) {
            return resolve({ live: false, status: 'DIE', isCheckpoint: true, reason: 'CHECKPOINT_HTML' });
          }
          const explicitlyLoggedOut = (
            /"USER_ID"\s*:\s*"0"/.test(html)
            || /"ACCOUNT_ID"\s*:\s*"0"/.test(html)
            || (/name="email"/i.test(html) && /name="pass"/i.test(html) && !html.includes(`"${accId}"`))
          );
          if (explicitlyLoggedOut) {
            return resolve({ live: false, status: 'DIE', isCheckpoint: false, reason: 'LOGGED_OUT_HTML' });
          }
          return resolve({ live: true, status: 'LIVE', isCheckpoint: false, reason: 'VERIFIED_HTTP' });
        });
        res.on('error', () => {
          resolve({ live: true, status: 'NETWORK_TRANSIENT', isCheckpoint: false, reason: 'STREAM_ERROR' });
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve({ live: true, status: 'NETWORK_TRANSIENT', isCheckpoint: false, reason: 'HTTP_TIMEOUT' });
      });
      req.on('error', (err) => {
        resolve({ live: true, status: 'NETWORK_TRANSIENT', isCheckpoint: false, reason: err?.code || 'NETWORK_ERROR' });
      });
    };

    follow('https://www.facebook.com/messages/', 5);
  });
}

async function injectCookiesIntoBrowser(browser, cookies) {
  if (!browser || !Array.isArray(cookies) || !cookies.length) return 0;
  let cdp = null;
  try {
    const pages = await browser.pages().catch(() => []);
    const page = pages[0] || await browser.newPage().catch(() => null);
    if (!page) return 0;
    cdp = await page.createCDPSession();
    await cdp.send('Network.enable').catch(() => {});

    const mapSameSite = (val) => {
      const s = String(val || '').toLowerCase();
      if (s === 'strict') return 'Strict';
      if (s === 'lax') return 'Lax';
      if (s === 'no_restriction' || s === 'none') return 'None';
      return undefined;
    };

    let injected = 0;
    const nowSec = Date.now() / 1000;
    for (const c of cookies) {
      if (!c || !c.name || c.value == null) continue;
      const isMsgr = /messenger\.com/i.test(String(c.domain || ''));
      const cookieUrl = isMsgr ? 'https://www.messenger.com/' : 'https://www.facebook.com/';
      const cleanDomain = String(c.domain || (isMsgr ? '.messenger.com' : '.facebook.com')).trim();
      const sameSite = mapSameSite(c.sameSite);
      const isHostPrefix = String(c.name).startsWith('__Host-');
      const params = {
        name: String(c.name),
        value: String(c.value),
        url: cookieUrl,
        path: isHostPrefix ? '/' : (c.path || '/'),
        secure: (c.secure !== false) || sameSite === 'None' || isHostPrefix,
        httpOnly: Boolean(c.httpOnly),
      };
      if (!isHostPrefix && cleanDomain) params.domain = cleanDomain;
      if (sameSite) params.sameSite = sameSite;
      if (c.expires && Number(c.expires) > nowSec) {
        params.expires = Math.floor(Number(c.expires));
      }
      try {
        const res = await cdp.send('Network.setCookie', params);
        if (res?.success) injected += 1;
      } catch (_) {
        try {
          const fallbackRes = await cdp.send('Network.setCookie', {
            name: String(c.name),
            value: String(c.value),
            url: cookieUrl,
            secure: true,
          });
          if (fallbackRes?.success) injected += 1;
        } catch (__) {}
      }
    }
    return injected;
  } catch (_) {
    return 0;
  } finally {
    if (cdp) {
      try { await cdp.detach(); } catch (_) {}
    }
  }
}

async function tryAutoLoginWithSavedCredentials(page, db, accountId) {
  try {
    const row = db.prepare(`
      SELECT id, email, fb_login_id, fb_password_encrypted, fb_2fa_secret_encrypted
      FROM accounts WHERE id = ?
    `).get(String(accountId));
    if (!row?.fb_password_encrypted) return false;
    const password = decryptToken(row.fb_password_encrypted);
    const loginId = String(row.fb_login_id || row.email || row.id || '').trim();
    if (!password || !loginId) return false;

    const currentUrl = String(page.url() || '');
    if (!/facebook\.com\/login/i.test(currentUrl)) {
      const hasForm = await page.evaluate(() => Boolean(document.querySelector('input[name="email"]') && document.querySelector('input[name="pass"]'))).catch(() => false);
      if (!hasForm) {
        await page.goto('https://www.facebook.com/login/', { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
      }
    }

    const emailInput = await page.$('input[name="email"]');
    const passInput = await page.$('input[name="pass"]');
    if (!emailInput || !passInput) return false;

    await emailInput.click({ clickCount: 3 }).catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await emailInput.type(loginId, { delay: 25 });
    await passInput.click({ clickCount: 3 }).catch(() => {});
    await page.keyboard.press('Backspace').catch(() => {});
    await passInput.type(password, { delay: 25 });

    const loginBtn = await page.$('button[name="login"], button[type="submit"], input[type="submit"]');
    if (loginBtn) {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {}),
        loginBtn.click().catch(() => {}),
      ]);
    } else {
      await page.keyboard.press('Enter').catch(() => {});
      await new Promise((r) => setTimeout(r, 4000));
    }

    if (row.fb_2fa_secret_encrypted) {
      const secret = decryptToken(row.fb_2fa_secret_encrypted);
      if (secret) {
        const codeInput = await page.$('input[name="approvals_code"], input[autocomplete="one-time-code"], input[type="tel"], input[inputmode="numeric"]');
        if (codeInput) {
          const otp = generateTotp(secret);
          if (otp) {
            await codeInput.type(String(otp), { delay: 30 });
            await page.keyboard.press('Enter').catch(() => {});
            await new Promise((r) => setTimeout(r, 4500));
          }
        }
      }
    }

    await page.goto('https://www.facebook.com/messages/', { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 2000));
    return true;
  } catch (_) {
    return false;
  }
}

async function verifyBrowserSessionAndHarvestCookies(browser, page, db, accountId, options = {}) {
  const accId = String(accountId || '').trim();
  if (!browser || !page || !accId) return { live: false, reason: 'NO_BROWSER_OR_PAGE' };

  const inspectCurrentState = async () => {
    const currentUrl = String(page.url() || '');
    const isCheckpointUrl = /facebook\.com\/(?:checkpoint|recover)/i.test(currentUrl);
    const isLoginUrl = /facebook\.com\/login(?:\.php|\/|\?|$)/i.test(currentUrl);
    const hasLoginForm = await page.evaluate(() => {
      const email = document.querySelector('input[name="email"]');
      const pass = document.querySelector('input[name="pass"]');
      return Boolean(email && pass);
    }).catch(() => false);

    let fbCookies = [];
    let cdp = null;
    try {
      cdp = await page.createCDPSession();
      const res = await cdp.send('Network.getAllCookies');
      fbCookies = normalizeCookieList(res?.cookies || []);
    } catch (_) {
    } finally {
      if (cdp) {
        try { await cdp.detach(); } catch (_) {}
      }
    }

    const hasAuth = hasRequiredAuthCookies(fbCookies, accId);
    if (isCheckpointUrl) {
      return { live: false, isCheckpoint: true, reason: 'CHECKPOINT_PAGE', cookies: fbCookies };
    }
    if (isLoginUrl || hasLoginForm || !hasAuth) {
      return { live: false, isCheckpoint: false, reason: isLoginUrl || hasLoginForm ? 'LOGIN_REQUIRED' : 'MISSING_AUTH_COOKIES', cookies: fbCookies };
    }
    return { live: true, isCheckpoint: false, reason: 'VERIFIED_CDP', cookies: fbCookies };
  };

  await new Promise((r) => setTimeout(r, 1800));
  let state = await inspectCurrentState();

  if (!state.live && !state.isCheckpoint && options.allowCredentialRelogin !== false && db) {
    const relogged = await tryAutoLoginWithSavedCredentials(page, db, accId);
    if (relogged) {
      state = await inspectCurrentState();
    }
  }

  if (state.live && db && state.cookies.length) {
    saveAccountCookies(db, accId, state.cookies, { reason: 'HARVESTED_FROM_LIVE_SESSION' });
  }
  return state;
}

module.exports = {
  normalizeCookieList,
  hasRequiredAuthCookies,
  getCookieMeta,
  setCookieMeta,
  saveAccountCookies,
  loadSavedAccountCookies,
  markAccountCookieDie,
  probeCookiesLiveHttp,
  injectCookiesIntoBrowser,
  verifyBrowserSessionAndHarvestCookies,
};
