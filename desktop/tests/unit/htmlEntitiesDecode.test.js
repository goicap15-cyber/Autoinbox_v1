const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');

const { decodeHtmlEntities, hasEncodedHtmlEntities } = require('../../backend/utils/htmlEntities');
const InboxSourceService = require('../../backend/services/InboxSourceService');

function createIsolatedDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE accounts (
      id TEXT PRIMARY KEY,
      name TEXT,
      avatar_url TEXT
    );
    CREATE TABLE inbox_sources (
      id TEXT PRIMARY KEY,
      source_type TEXT NOT NULL,
      owner_account_id TEXT,
      external_id TEXT,
      display_name TEXT,
      avatar_url TEXT,
      status TEXT DEFAULT 'ACTIVE',
      access_token_encrypted TEXT,
      webhook_verify_token TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      source_id TEXT,
      account_id TEXT
    );
  `);
  return db;
}

test('decodeHtmlEntities decodes hex, decimal, double-encoded and named entities safely', () => {
  assert.equal(decodeHtmlEntities('Qu&#xe1;n Ho&#xe0;ng M&#x1ef9;'), 'Quán Hoàng Mỹ');
  assert.equal(decodeHtmlEntities('Qu&amp;#xe1;n Ho&amp;#xe0;ng M&amp;#x1ef9;'), 'Quán Hoàng Mỹ');
  assert.equal(decodeHtmlEntities('Tr&#224; S&#7919;a &amp; C&#224; Ph&#234;'), 'Trà Sữa & Cà Phê');
  assert.equal(decodeHtmlEntities('&quot;Test&quot; &lt;1&gt; &apos;ok&apos;'), '"Test" <1> \'ok\'');
  assert.equal(decodeHtmlEntities('&#x99999999; safe'), '&#x99999999; safe');
  assert.equal(hasEncodedHtmlEntities('Qu&#xe1;n Ho&#xe0;ng M&#x1ef9;'), true);
  assert.equal(hasEncodedHtmlEntities('Quán Hoàng Mỹ'), false);
});

test('extension background.js decodeFbHtmlEntities decodes Vietnamese hex HTML entities', () => {
  const bgPath = path.resolve(__dirname, '../../extension/background.js');
  const src = fs.readFileSync(bgPath, 'utf8');
  const match = src.match(/function decodeFbHtmlEntities\(value\)\s*\{[\s\S]*?\n\}/);
  assert.ok(match, 'decodeFbHtmlEntities must exist in background.js');
  const sandbox = {};
  vm.runInNewContext(`${match[0]}\nthis.fn = decodeFbHtmlEntities;`, sandbox);
  assert.equal(sandbox.fn('Qu&#xe1;n Ho&#xe0;ng M&#x1ef9;'), 'Quán Hoàng Mỹ');
  assert.equal(sandbox.fn('Tr&#224; &amp; B&#225;nh'), 'Trà & Bánh');
});

test('InboxSourceService decodes HTML entities when creating or updating personal and page sources', () => {
  const db = createIsolatedDb();
  const personal = InboxSourceService.createPersonalSource('10001', 'Qu&#xe1;n Ho&#xe0;ng M&#x1ef9;', db);
  assert.equal(personal.display_name, 'Quán Hoàng Mỹ');

  const page = InboxSourceService.ensurePageSource({
    pageId: '123456789',
    accountId: '10001',
    pageName: 'Qu&#xe1;n Ho&#xe0;ng M&#x1ef9; Official',
  }, db);
  assert.equal(page.display_name, 'Quán Hoàng Mỹ Official');

  // Existing row corrupted with HTML entities gets healed on updatePageDisplayName
  db.prepare('UPDATE inbox_sources SET display_name = ? WHERE id = ?').run('Qu&#xe1;n Ho&#xe0;ng M&#x1ef9;', page.id);
  const updated = InboxSourceService.updatePageDisplayName({
    pageId: '123456789',
    pageName: 'Qu&#xe1;n Ho&#xe0;ng M&#x1ef9;',
  }, db);
  assert.equal(updated.display_name, 'Quán Hoàng Mỹ');
});

test('InboxSourceService.createPageSource persists finalPageId when created via pageAccessToken only', async () => {
  const db = createIsolatedDb();
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    json: async () => ({
      id: '9988776655',
      name: 'Qu&#xe1;n Ho&#xe0;ng M&#x1ef9;',
      picture: { data: { url: 'https://example.com/pic.jpg' } },
    }),
  });
  try {
    const created = await InboxSourceService.createPageSource({
      pageAccessToken: 'EAAG_MOCK_TOKEN',
      ownerAccountId: '10001',
    }, db);
    assert.equal(created.id, 'src_page_9988776655');
    assert.equal(created.external_id, '9988776655');
    assert.equal(created.display_name, 'Quán Hoàng Mỹ');
  } finally {
    global.fetch = originalFetch;
  }
});

test('App.jsx and useAuthAndLicense.js contain no UTF-8 mojibake in license/auth UI strings', () => {
  const appSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/App.jsx'), 'utf8');
  const hookSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/hooks/useAuthAndLicense.js'), 'utf8');
  const mojibakeRe = /Ä ang|KhÃ´ng|MÃ¡y|báº£n|quyá»|Chá»/;
  assert.doesNotMatch(appSrc, mojibakeRe);
  assert.doesNotMatch(hookSrc, mojibakeRe);
});
