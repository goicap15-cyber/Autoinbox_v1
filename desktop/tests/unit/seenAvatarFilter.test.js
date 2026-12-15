const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');

test('content.js blocks Seen-receipt avatars and never falls back to naturalWidth for non-photo hidden imgs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'desktop', 'extension', 'content.js'), 'utf8');

  assert.match(src, /isSeenOrAvatarAlt\s*=\s*!isOpenPhotoAlt/);
  assert.match(src, /đã xem\|seen by\|\\bseen\\b\|ảnh đại diện\|profile picture\|avatar/i);
  assert.match(src, /const hasVisibleLayout = rectW > 0 && rectH > 0;/);
  assert.match(src, /const width = hasVisibleLayout \? rectW : \(isOpenPhotoAlt \? Number\(img\.naturalWidth \|\| 0\) : 0\);/);
  assert.match(src, /const isFbAvatarCdnUrl = !isOpenPhotoAlt/);
  assert.match(src, /isCircularAvatar/);
  assert.match(src, /\(hasVisibleLayout && width >= 52 && height >= 52\)/);
});

test('background.js blocks Seen-receipt avatars in both outbound media confirmation and history sync dimension stamping', () => {
  const src = fs.readFileSync(path.join(ROOT, 'desktop', 'extension', 'background.js'), 'utf8');

  assert.match(src, /const w = rw > 0 \? rw : \(isOpenPhoto \? Number\(img\.naturalWidth \|\| 0\) : 0\);/);
  assert.match(src, /const w = \(ir\.width > 0\) \? Math\.round\(ir\.width\) : \(isOpenPhoto \? Math\.round\(img\.naturalWidth \|\| 0\) : 0\);/);
  assert.match(src, /if \(img\.tagName\?\.toLowerCase\(\) === 'img' && !isSeenOrAvatar && !hasSmallAttr\)/);
});

test('migrations v20261215004 and v20261215006 clear both media_url and local_media_path for avatar-poisoned videos while keeping real mp4 videos', () => {
  const Database = require('better-sqlite3');
  const migrations = require('../../backend/database/migrations/03_enterpriseAndPageApi');
  const m4 = migrations.find((m) => m.version === 20261215004);
  const m6 = migrations.find((m) => m.version === 20261215006);
  assert.ok(m4 && m6, 'Both v20261215004 and v20261215006 migrations must exist');

  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      media_type TEXT,
      media_url TEXT,
      local_media_path TEXT
    );
  `);
  // Row 1: fresh avatar-poisoned video (cleared by m4)
  db.prepare("INSERT INTO messages (media_type, media_url, local_media_path) VALUES ('video', 'https://scontent.xx.fbcdn.net/v/t39.30808-1/123_s100x100.jpg', '/data/media/t1/avatar1.jpg')").run();
  // Row 2: already had media_url cleared by older m4, but still has orphan .jpg local_media_path (cleared by m5)
  db.prepare("INSERT INTO messages (media_type, media_url, local_media_path) VALUES ('video', NULL, '/data/media/t1/avatar2.jpg')").run();
  // Row 3: real playable mp4 video (MUST be preserved 100%)
  db.prepare("INSERT INTO messages (media_type, media_url, local_media_path) VALUES ('video', NULL, '/data/media/t1/real_video.mp4')").run();

  m4.up(db);
  m6.up(db);

  const rows = db.prepare('SELECT id, media_url, local_media_path FROM messages ORDER BY id ASC').all();
  assert.equal(rows[0].media_url, null);
  assert.equal(rows[0].local_media_path, null);
  assert.equal(rows[1].media_url, null);
  assert.equal(rows[1].local_media_path, null);
  assert.equal(rows[2].local_media_path, '/data/media/t1/real_video.mp4');
  db.close();
});
