const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getTestDatabase } = require('../helpers/testDatabase');
const { generateTotp, isValidBase32Secret } = require('../../backend/utils/totp');
const { encryptToken, decryptToken } = require('../../backend/utils/tokenEncryption');
const { resolveRequiredPermission, PERMISSIONS } = require('../../backend/utils/permissions');

test('totp.js sinh đúng mã 6 chữ số theo vector chuẩn RFC 6238', () => {
  // RFC 6238 test secret (ASCII "12345678901234567890" -> Base32)
  const rfcSecret = 'GEZD GNBV GY3T QOJQ GEZD GNBV GY3T QOJQ';
  assert.equal(isValidBase32Secret(rfcSecret), true);
  assert.equal(generateTotp(rfcSecret, { timestampMs: 59 * 1000 }), '287082');
  assert.equal(generateTotp(rfcSecret.toLowerCase(), { timestampMs: 1111111109 * 1000 }), '081804');
  assert.equal(isValidBase32Secret('INVALID!@#'), false);
  assert.equal(isValidBase32Secret('ABC'), false);
});

test('permissions.js yêu cầu quyền accounts.admin cho PUT/DELETE login-credentials', () => {
  assert.equal(
    resolveRequiredPermission('PUT', '/api/accounts/100091876592610/login-credentials'),
    PERMISSIONS.ACCOUNTS_ADMIN
  );
  assert.equal(
    resolveRequiredPermission('DELETE', '/api/accounts/100091876592610/login-credentials'),
    PERMISSIONS.ACCOUNTS_ADMIN
  );
});

test('mã hóa AES-256-GCM và lưu/đọc credentials trên bảng accounts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-auto-relogin-test-'));
  const db = getTestDatabase(path.join(dir, 'test.db'));
  try {
    const encPwd = encryptToken('MySecretPass!2026');
    const enc2fa = encryptToken('GEZDGNBVGY3TQOJQ');
    db.prepare(`
      INSERT INTO accounts (id, name, profile_dir, fb_login_id, fb_password_encrypted, fb_2fa_secret_encrypted)
      VALUES ('100091876592610', 'Quán Hoàng Mỹ', '/tmp/p1', 'quanhoangmy@example.com', ?, ?)
    `).run(encPwd, enc2fa);

    const row = db.prepare('SELECT fb_login_id, fb_password_encrypted, fb_2fa_secret_encrypted FROM accounts WHERE id = ?')
      .get('100091876592610');
    assert.equal(row.fb_login_id, 'quanhoangmy@example.com');
    assert.notEqual(row.fb_password_encrypted, 'MySecretPass!2026');
    assert.equal(decryptToken(row.fb_password_encrypted), 'MySecretPass!2026');
    assert.equal(decryptToken(row.fb_2fa_secret_encrypted), 'GEZDGNBVGY3TQOJQ');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('listAccounts không rò rỉ fb_password_encrypted và chromeRunner có luồng tự đăng nhập an toàn', () => {
  const ctrlSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/controllers/accounts.controller.js'), 'utf8');
  const runnerSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/appSetup/chromeRunner.js'), 'utf8');
  assert.match(ctrlSrc, /const \{ fb_password_encrypted, fb_2fa_secret_encrypted, \.\.\.safeAcc \} = acc;/);
  assert.match(runnerSrc, /async function attemptAutoFacebookLogin/);
  assert.match(runnerSrc, /async function waitForTwoFactorCodeInput/);
  assert.match(runnerSrc, /async function clickEnabledButtonByText/);
  assert.match(runnerSrc, /data-crm-2fa-input/);
  assert.match(runnerSrc, /aria-disabled/);
  assert.match(runnerSrc, /detectCaptchaOrCheckpoint/);
  assert.match(runnerSrc, /https:\/\/www\.facebook\.com\/login\//);
});


test('isFacebookCheckpointOr2faUrl không nhận nhầm query ?checkpoint_src=any là trang checkpoint', () => {
  const { isFacebookCheckpointOr2faUrl } = require('../../backend/services/appSetup/chromeRunner');
  assert.equal(isFacebookCheckpointOr2faUrl('https://developers.facebook.com/apps/?checkpoint_src=any'), false);
  assert.equal(isFacebookCheckpointOr2faUrl('https://developers.facebook.com/apps/1649902360656141/messenger/messenger_api_settings/?checkpoint_src=any'), false);
  assert.equal(isFacebookCheckpointOr2faUrl('https://www.facebook.com/checkpoint/123456/'), true);
  assert.equal(isFacebookCheckpointOr2faUrl('https://www.facebook.com/two_step_verification/two_factor/?encrypted_context=abc'), true);
});
