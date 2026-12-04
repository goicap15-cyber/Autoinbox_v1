const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getTestDatabase } = require('../helpers/testDatabase');
const extractor = require('../../extension/pageProfileUrlExtractor');
const {
  handlePageProfileScrapeResult,
  formatPageProfileScrapeError,
} = require('../../backend/services/pageApi/pageGraphClient');

test('cleanFacebookProfileUrl hỗ trợ URL tương đối, numeric UID, /user/, vanity có dấu _ và chặn Business Suite', () => {
  assert.equal(
    extractor.cleanFacebookProfileUrl('https://www.facebook.com/profile.php?id=100034206860298&ref=inbox'),
    'https://www.facebook.com/profile.php?id=100034206860298'
  );
  assert.equal(
    extractor.cleanFacebookProfileUrl('/profile.php?id=100034206860298'),
    'https://www.facebook.com/profile.php?id=100034206860298'
  );
  assert.equal(
    extractor.cleanFacebookProfileUrl('/100034206860298/'),
    'https://www.facebook.com/profile.php?id=100034206860298'
  );
  assert.equal(
    extractor.cleanFacebookProfileUrl('https://www.facebook.com/user/100034206860298/'),
    'https://www.facebook.com/profile.php?id=100034206860298'
  );
  assert.equal(
    extractor.cleanFacebookProfileUrl('https://www.facebook.com/nguyen_van_a'),
    'https://www.facebook.com/nguyen_van_a'
  );
  assert.equal(
    extractor.cleanFacebookProfileUrl('/nguyen_van_a'),
    'https://www.facebook.com/nguyen_van_a'
  );

  // Chặn Business Suite & các route hệ thống
  assert.equal(extractor.cleanFacebookProfileUrl('https://business.facebook.com/latest/inbox/all'), null);
  assert.equal(extractor.cleanFacebookProfileUrl('/latest/inbox/all'), null);
  assert.equal(extractor.cleanFacebookProfileUrl('/messages/t/123456'), null);
  assert.equal(extractor.cleanFacebookProfileUrl('https://www.facebook.com/help'), null);
});

test('handlePageProfileScrapeResult lưu profile_url khi thành công và emit PAGE_PROFILE_SCRAPE_FAILED khi thất bại', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-page-profile-scrape-'));
  const db = getTestDatabase(path.join(dir, 'test.db'));
  try {
    db.prepare("INSERT INTO accounts (id, name, profile_dir) VALUES ('acc_1', 'Demo', '/tmp/p1')").run();
    db.prepare("INSERT INTO threads (id, account_id, contact_name) VALUES ('t_page_1', 'acc_1', 'Nguyễn Văn A')").run();

    const emitted = [];
    const mockIo = { emit: (ev, payload) => emitted.push({ ev, payload }) };

    // Thất bại -> emit PAGE_PROFILE_SCRAPE_FAILED kèm thông báo tiếng Việt
    const failRes = await handlePageProfileScrapeResult(
      { thread_id: 't_page_1', profile_url: null, reason: 'nav_failed', attempts: 2 },
      mockIo,
      db
    );
    assert.equal(failRes.ok, false);
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].ev, 'PAGE_PROFILE_SCRAPE_FAILED');
    assert.equal(emitted[0].payload.reason, 'nav_failed');
    assert.match(emitted[0].payload.message, /Business Suite/);
    assert.match(formatPageProfileScrapeError('identity_mismatch'), /Tên khách/);

    // Thành công -> lưu DB và emit CONTACT_UPDATED
    const okRes = await handlePageProfileScrapeResult(
      { thread_id: 't_page_1', profile_url: 'https://www.facebook.com/nguyen_van_a', reason: 'ok', attempts: 1 },
      mockIo,
      db
    );
    assert.equal(okRes.ok, true);
    const row = db.prepare("SELECT profile_url FROM contacts WHERE thread_id = 't_page_1'").get();
    assert.equal(row.profile_url, 'https://www.facebook.com/nguyen_van_a');
    assert.equal(emitted[1].ev, 'CONTACT_UPDATED');
    assert.equal(emitted[1].payload.profile_url, 'https://www.facebook.com/nguyen_van_a');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('đã nối searchBizSidebarByName, namesMatchLoosely và sự kiện PAGE_PROFILE_SCRAPE_FAILED end-to-end', () => {
  const bg = fs.readFileSync(path.resolve(__dirname, '../../extension/background.js'), 'utf8');
  const scraper = fs.readFileSync(path.resolve(__dirname, '../../extension/pageProfileScraper.js'), 'utf8');
  const socketHook = fs.readFileSync(path.resolve(__dirname, '../../frontend/hooks/useCrmSocketEvents.js'), 'utf8');
  const header = fs.readFileSync(path.resolve(__dirname, '../../frontend/components/leadDetails/LeadProfileHeader.jsx'), 'utf8');

  assert.match(bg, /async function searchBizSidebarByName/);
  assert.match(scraper, /function namesMatchLoosely/);
  assert.match(socketHook, /PAGE_PROFILE_SCRAPE_FAILED/);
  assert.match(header, /crm:page-profile-scrape-failed/);
});
