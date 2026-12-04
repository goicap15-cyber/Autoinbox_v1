const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { getTestDatabase } = require('../helpers/testDatabase');

const contentSrc = fs.readFileSync(path.resolve(__dirname, '../../extension/content.js'), 'utf8');
const backgroundSrc = fs.readFileSync(path.resolve(__dirname, '../../extension/background.js'), 'utf8');
const profileHeaderSrc = fs.readFileSync(
  path.resolve(__dirname, '../../frontend/components/leadDetails/LeadProfileHeader.jsx'),
  'utf8'
);

function loadNormalizerFromContentJs() {
  const start = contentSrc.indexOf('const CONTACT_PROFILE_HREF_ID_RE =');
  const end = contentSrc.indexOf('function extractCustomerProfileUrlFromDom');
  assert.ok(start > 0 && end > start, 'Phải tìm thấy khối normalizePersonalProfileHref trong content.js');
  const snippet = contentSrc.slice(start, end) + '\nmodule.exports = { normalizePersonalProfileHref, normalizeBarePersonalThreadId };';
  const mod = { exports: {} };
  vm.runInNewContext(snippet, { URL, module: mod, exports: mod.exports });
  return mod.exports;
}

test('normalizePersonalProfileHref chuẩn hóa đúng UID, /user/, vanity và chặn đường hệ thống + selfUid', () => {
  const { normalizePersonalProfileHref, normalizeBarePersonalThreadId } = loadNormalizerFromContentJs();

  assert.equal(
    normalizePersonalProfileHref('/100034206860298/'),
    'https://www.facebook.com/profile.php?id=100034206860298'
  );
  assert.equal(
    normalizePersonalProfileHref('https://www.facebook.com/profile.php?id=100034206860298&sk=about'),
    'https://www.facebook.com/profile.php?id=100034206860298'
  );
  assert.equal(
    normalizePersonalProfileHref('https://www.facebook.com/user/100034206860298/'),
    'https://www.facebook.com/profile.php?id=100034206860298'
  );
  assert.equal(
    normalizePersonalProfileHref('https://www.facebook.com/nguyen.van.a'),
    'https://www.facebook.com/nguyen.van.a'
  );

  // Loại trừ chính nick chủ (selfUid)
  assert.equal(normalizePersonalProfileHref('/100091876592610/', '100091876592610'), null);
  assert.equal(normalizePersonalProfileHref('https://www.facebook.com/profile.php?id=100091876592610', '100091876592610'), null);

  // Chặn link hệ thống & /messages/
  assert.equal(normalizePersonalProfileHref('/messages/e2ee/t/123456789'), null);
  assert.equal(normalizePersonalProfileHref('https://www.facebook.com/help'), null);
  assert.equal(normalizePersonalProfileHref('https://www.facebook.com/groups'), null);
  assert.equal(normalizePersonalProfileHref('javascript:void(0)'), null);

  // Chuẩn hóa bare thread ID từ URL e2ee
  assert.equal(normalizeBarePersonalThreadId('https://www.facebook.com/messages/e2ee/t/1411372724455599/'), '1411372724455599');
  assert.equal(normalizeBarePersonalThreadId('1411372724455599'), '1411372724455599');
});

test('SQL upsert contacts.profile_url ghi đè chuỗi rỗng và giữ nguyên link hợp lệ đã có', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-profile-url-sql-'));
  const db = getTestDatabase(path.join(dir, 'test.db'));
  try {
    db.prepare("INSERT INTO accounts (id, name, profile_dir) VALUES ('acc_1', 'Demo', '/tmp/p1')").run();
    db.prepare("INSERT INTO threads (id, account_id, contact_name) VALUES ('t1', 'acc_1', 'Khách 1')").run();
    db.prepare("INSERT INTO contacts (thread_id, name, profile_url) VALUES ('t1', 'Khách 1', '   ')").run();

    const upsert = db.prepare(`
      INSERT INTO contacts (thread_id, name, profile_url)
      VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        profile_url = COALESCE(NULLIF(TRIM(contacts.profile_url), ''), excluded.profile_url)
    `);
    upsert.run('t1', 'Khách 1', 'https://www.facebook.com/profile.php?id=100034206860298');
    assert.equal(
      db.prepare("SELECT profile_url FROM contacts WHERE thread_id = 't1'").get().profile_url,
      'https://www.facebook.com/profile.php?id=100034206860298'
    );

    // Không ghi đè nếu đã có link hợp lệ
    upsert.run('t1', 'Khách 1', 'https://www.facebook.com/other.user');
    assert.equal(
      db.prepare("SELECT profile_url FROM contacts WHERE thread_id = 't1'").get().profile_url,
      'https://www.facebook.com/profile.php?id=100034206860298'
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('background.js và LeadProfileHeader.jsx đã nối đủ luồng REQUEST_PERSONAL_PROFILE_SCRAPE và nút Lấy link profile', () => {
  assert.match(backgroundSrc, /case 'REQUEST_PERSONAL_PROFILE_SCRAPE':/);
  assert.match(backgroundSrc, /source_type: msgData\.source_type \|\| 'personal_messenger'/);
  assert.match(contentSrc, /SCRAPE_PERSONAL_PROFILE_URL/);
  assert.match(profileHeaderSrc, /\/fetch-profile-url/);
  assert.match(profileHeaderSrc, /Lấy link profile/);
});
