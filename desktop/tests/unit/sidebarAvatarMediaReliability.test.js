const { readFrontendAppSource } = require('../helpers/frontendSourceReader');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { readBackendServerSource, readBackendDbSource } = require('../helpers/backendSourceReader');

test('client normalizes SQLite UTC timestamps in every sidebar ordering path', () => {
  const app = readFrontendAppSource();
  const item = fs.readFileSync('desktop/frontend/components/ConversationItem.jsx', 'utf8');
  const util = fs.readFileSync('desktop/frontend/utils/threadActivity.js', 'utf8');
  assert.match(util, /SQLITE_UTC_TIMESTAMP/);
  assert.match(util, /replace\(' ', 'T'\).*Z/);
  assert.ok((app.match(/sortThreadsByActivity\(/g) || []).length >= 3);
  assert.match(item, /new Date\(normalizeThreadTimestamp\(value\)\)/);
});

test('REST starts bounded background media hydration and downloader follows Facebook redirects', () => {
  const server = readBackendServerSource();
  const downloader = fs.readFileSync('desktop/backend/services/RobustMediaDownloader.js', 'utf8');
  assert.match(server, /const mediaDownloader = require\('\.\/services\/RobustMediaDownloader'\)/);
  assert.match(server, /app\.get\('\/api\/threads\/:id\/messages', async/);
  assert.match(server, /inboundMediaHydration\.hydrateThread\((?:req\.params\.id|threadId)\)/);
  assert.doesNotMatch(server, /await inboundMediaHydration\.hydrateThreadAndWait\(req\.params\.id\)/);
  assert.match(downloader, /\[301, 302, 303, 307, 308\]/);
});

test('Facebook account avatar is persisted instead of reverting to a letter', () => {
  const schema = fs.readFileSync('desktop/backend/database/schema.sql', 'utf8');
  const database = readBackendDbSource();
  const server = readBackendServerSource();
  assert.match(schema, /CREATE TABLE IF NOT EXISTS accounts \([\s\S]*?avatar_url TEXT/);
  assert.match(database, /version: 60[\s\S]*?ALTER TABLE accounts ADD COLUMN avatar_url TEXT/);
  assert.match(server, /saveAvatarFromBase64OrUrl\(avatar_url, `account_\$\{account_id\}`\)/);
  assert.match(server, /avatar_url = COALESCE\(excluded\.avatar_url, accounts\.avatar_url\)/);
});
