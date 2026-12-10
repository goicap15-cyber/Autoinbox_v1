const test = require('node:test');
const assert = require('node:assert/strict');

const { isFacebookLoginUrl } = require('../../backend/services/appSetup/chromeRunner');
const {
  tryAutoReloginIfLoggedOut,
  resetAutoReloginStateForTests,
} = require('../../backend/runtime/accountAutoRelogin');

function createMockPage(url) {
  const gotoCalls = [];
  return {
    gotoCalls,
    isClosed: () => false,
    url: () => url,
    goto: async (target) => { gotoCalls.push(target); },
  };
}

test('isFacebookLoginUrl recognizes Facebook Quick Login index.php?next=...&deoia=1 URLs', () => {
  assert.equal(
    isFacebookLoginUrl('https://www.facebook.com/index.php?next=https%3A%2F%2Fwww.facebook.com%2Fmessages%2F&deoia=1&no_universal_links=1'),
    true
  );
  assert.equal(isFacebookLoginUrl('https://www.facebook.com/login.php'), true);
  assert.equal(isFacebookLoginUrl('https://www.facebook.com/messages/t/12345'), false);
});

test('skips auto-relogin when account already has live Facebook cookies', async () => {
  resetAutoReloginStateForTests();
  let loginCalled = false;
  const res = await tryAutoReloginIfLoggedOut({
    accountId: 'acc_live',
    page: createMockPage('https://www.facebook.com/messages/'),
    settleDelayMs: 0,
    deps: {
      hasLiveFacebookCookies: async () => ({ ok: true }),
      isFacebookLoginUrl: () => false,
      isFacebookCheckpointOr2faUrl: () => false,
      detectCaptchaOrCheckpoint: async () => false,
      getSavedLoginCredentials: () => ({ loginId: 'u', password: 'p' }),
      attemptAutoFacebookLogin: async () => { loginCalled = true; return { status: 'logged_in' }; },
    },
  });
  assert.equal(res.status, 'already_logged_in');
  assert.equal(loginCalled, false);
});

test('auto-relogs in on Quick Login URL, navigates to /messages/, and enforces 30-min cooldown', async () => {
  resetAutoReloginStateForTests();
  const page = createMockPage('https://www.facebook.com/index.php?next=https%3A%2F%2Fwww.facebook.com%2Fmessages%2F&deoia=1');
  let loginCalls = 0;
  const emitted = [];
  const deps = {
    hasLiveFacebookCookies: async () => ({ ok: false }),
    isFacebookLoginUrl,
    isFacebookCheckpointOr2faUrl: () => false,
    detectCaptchaOrCheckpoint: async () => false,
    getSavedLoginCredentials: () => ({ loginId: 'u', password: 'p', twoFaSecret: 'SECRET' }),
    attemptAutoFacebookLogin: async () => { loginCalls += 1; return { status: 'logged_in' }; },
  };
  const io = { emit: (evt, payload) => emitted.push({ evt, payload }) };

  const first = await tryAutoReloginIfLoggedOut({ accountId: 'acc_qhm', page, io, settleDelayMs: 0, deps });
  assert.equal(first.status, 'logged_in');
  assert.equal(loginCalls, 1);
  assert.deepEqual(page.gotoCalls, ['https://www.facebook.com/messages/']);
  assert.ok(emitted.some((e) => e.evt === 'ACCOUNT_RELOGIN_STATUS' && e.payload.status === 'logged_in'));

  // Second attempt within cooldown must be blocked
  const second = await tryAutoReloginIfLoggedOut({ accountId: 'acc_qhm', page, io, settleDelayMs: 0, deps });
  assert.equal(second.status, 'cooldown');
  assert.equal(loginCalls, 1);
});

test('stops immediately and unhides Chrome when CAPTCHA/Checkpoint or wrong_password occurs', async () => {
  resetAutoReloginStateForTests();
  const unhidden = [];
  const pm = { unhideWindow: (id) => unhidden.push(id) };

  const captchaRes = await tryAutoReloginIfLoggedOut({
    accountId: 'acc_cp',
    page: createMockPage('https://www.facebook.com/checkpoint/12345'),
    processManager: pm,
    settleDelayMs: 0,
    deps: {
      hasLiveFacebookCookies: async () => ({ ok: false }),
      isFacebookLoginUrl: () => false,
      isFacebookCheckpointOr2faUrl: () => true,
      detectCaptchaOrCheckpoint: async () => true,
      getSavedLoginCredentials: () => ({ loginId: 'u', password: 'p' }),
      attemptAutoFacebookLogin: async () => { throw new Error('must not run on checkpoint'); },
    },
  });
  assert.equal(captchaRes.status, 'manual_required');
  assert.deepEqual(unhidden, ['acc_cp']);

  const wrongPassRes = await tryAutoReloginIfLoggedOut({
    accountId: 'acc_wp',
    page: createMockPage('https://www.facebook.com/login.php'),
    processManager: pm,
    settleDelayMs: 0,
    deps: {
      hasLiveFacebookCookies: async () => ({ ok: false }),
      isFacebookLoginUrl: () => true,
      isFacebookCheckpointOr2faUrl: () => false,
      detectCaptchaOrCheckpoint: async () => false,
      getSavedLoginCredentials: () => ({ loginId: 'u', password: 'bad' }),
      attemptAutoFacebookLogin: async () => ({ status: 'wrong_password', reason: 'Sai mật khẩu' }),
    },
  });
  assert.equal(wrongPassRes.status, 'wrong_password');
  assert.deepEqual(unhidden, ['acc_cp', 'acc_wp']);
});

test('skips safely when account has no saved auto-login credentials', async () => {
  resetAutoReloginStateForTests();
  const res = await tryAutoReloginIfLoggedOut({
    accountId: 'acc_nocreds',
    page: createMockPage('https://www.facebook.com/login.php'),
    settleDelayMs: 0,
    deps: {
      hasLiveFacebookCookies: async () => ({ ok: false }),
      isFacebookLoginUrl: () => true,
      isFacebookCheckpointOr2faUrl: () => false,
      detectCaptchaOrCheckpoint: async () => false,
      getSavedLoginCredentials: () => null,
      attemptAutoFacebookLogin: async () => { throw new Error('must not run without creds'); },
    },
  });
  assert.equal(res.status, 'no_creds');
});

test('temporarily unhides hidden Chrome during relogin, re-hides on success, and honors bypassCooldown', async () => {
  resetAutoReloginStateForTests();
  const events = [];
  const pm = {
    unhideWindow: (id) => events.push(`unhide:${id}`),
    hideAccountProcess: async (id) => { events.push(`hide:${id}`); return { success: true }; },
  };
  const page = createMockPage('https://www.facebook.com/index.php?next=https%3A%2F%2Fwww.facebook.com%2Fmessages%2F&deoia=1');
  let calls = 0;
  const deps = {
    hasLiveFacebookCookies: async () => ({ ok: false }),
    isFacebookLoginUrl,
    isFacebookCheckpointOr2faUrl: () => false,
    detectCaptchaOrCheckpoint: async () => false,
    getSavedLoginCredentials: () => ({ loginId: 'u', password: 'p' }),
    attemptAutoFacebookLogin: async () => { calls += 1; events.push('login'); return { status: 'logged_in' }; },
  };

  const r1 = await tryAutoReloginIfLoggedOut({
    accountId: 'acc_hidden',
    page,
    processManager: pm,
    wasStartedHidden: true,
    settleDelayMs: 0,
    deps,
  });
  assert.equal(r1.status, 'logged_in');
  assert.deepEqual(events, ['unhide:acc_hidden', 'login', 'hide:acc_hidden']);

  // Manual retry with bypassCooldown=true succeeds even within 30-min cooldown
  const r2 = await tryAutoReloginIfLoggedOut({
    accountId: 'acc_hidden',
    page,
    processManager: pm,
    bypassCooldown: true,
    settleDelayMs: 0,
    deps,
  });
  assert.equal(r2.status, 'logged_in');
  assert.equal(calls, 2);

  // Verify chromeRunner uses real page.mouse.click, visible input detection, standard /login/ fallback, and button[name="login"]
  const fs = require('node:fs');
  const path = require('node:path');
  const runnerSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/appSetup/chromeRunner.js'), 'utf8');
  assert.match(runnerSrc, /page\.mouse\.click\(coords\.x, coords\.y\)/);
  assert.match(runnerSrc, /async function findVisibleElement\(page, selector\)/);
  assert.match(runnerSrc, /async function hasVisiblePasswordInput\(page\)/);
  assert.match(runnerSrc, /https:\/\/www\.facebook\.com\/login\//);
  assert.match(runnerSrc, /button\[name="login"\]/);

  // Verify crmResources.controller.js does not query non-existent avatar_url column on threads
  const crmCtrlSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/controllers/crmResources.controller.js'), 'utf8');
  assert.doesNotMatch(crmCtrlSrc, /SELECT[^;]*avatar_url[^;]*FROM threads/i);

  // Verify AccountCookieSessionService delegates relogin to tryAutoReloginIfLoggedOut and recognizes Quick Login URLs
  const cookieSvcSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/AccountCookieSessionService.js'), 'utf8');
  assert.match(cookieSvcSrc, /tryAutoReloginIfLoggedOut/);
  assert.match(cookieSvcSrc, /index\\\.php/);
});
