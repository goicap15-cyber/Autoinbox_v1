const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const InboundMediaHydrationService = require('../../backend/services/InboundMediaHydrationService');

function createTestDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      fb_message_id TEXT,
      media_type TEXT,
      media_url TEXT,
      local_media_path TEXT
    );
  `);
  return db;
}

test('InboundMediaHydrationService tự làm mới link hết hạn (403) qua refreshMediaUrl và tải local thành công', async () => {
  const db = createTestDb();
  const info = db.prepare(`
    INSERT INTO messages (thread_id, fb_message_id, media_type, media_url, local_media_path)
    VALUES ('t1', 'm_real_fb_123', 'image', 'https://scontent.fbcdn.net/expired.jpg', NULL)
  `).run();

  const downloadCalls = [];
  const hydrated = [];
  let refreshCalls = 0;

  const service = new InboundMediaHydrationService({
    database: db,
    downloader: {
      async downloadNewMessageMedia(threadId, url) {
        downloadCalls.push(url);
        if (url.includes('expired')) return null;
        return `/data/media/${threadId}/fresh.jpg`;
      },
    },
    refreshMediaUrl: async (row) => {
      refreshCalls += 1;
      assert.equal(row.fb_message_id, 'm_real_fb_123');
      return { url: 'https://scontent.fbcdn.net/fresh.jpg', code: null, error: null };
    },
    onHydrated: (row) => hydrated.push(row),
    logger: { log: () => {}, warn: () => {} },
  });

  await service.hydrateThreadAndWait('t1');

  assert.equal(refreshCalls, 1);
  assert.deepEqual(downloadCalls, [
    'https://scontent.fbcdn.net/expired.jpg',
    'https://scontent.fbcdn.net/fresh.jpg',
  ]);
  const stored = db.prepare('SELECT * FROM messages WHERE id = ?').get(info.lastInsertRowid);
  assert.equal(stored.media_url, 'https://scontent.fbcdn.net/fresh.jpg');
  assert.equal(stored.local_media_path, '/data/media/t1/fresh.jpg');
  assert.equal(hydrated.length, 1);
  assert.equal(hydrated[0].local_media_path, '/data/media/t1/fresh.jpg');
});

test('InboundMediaHydrationService không lặp vô hạn khi refreshMediaUrl thất bại và trả lỗi rõ ở refreshSingleMessage', async () => {
  const db = createTestDb();
  const info = db.prepare(`
    INSERT INTO messages (thread_id, fb_message_id, media_type, media_url, local_media_path)
    VALUES ('t2', 'm_real_fb_456', 'image', 'https://scontent.fbcdn.net/expired2.jpg', '/data/media/t2/missing_on_disk.jpg')
  `).run();

  let refreshCalls = 0;
  const service = new InboundMediaHydrationService({
    database: db,
    dataRoot: path.join(__dirname, '__non_existent_data_root__'),
    downloader: {
      async downloadNewMessageMedia() {
        return null;
      },
    },
    refreshMediaUrl: async () => {
      refreshCalls += 1;
      return { url: null, code: 'TOKEN_EXPIRED', error: 'Token Fanpage đã hết hạn.' };
    },
    logger: { log: () => {}, warn: () => {} },
  });

  const res = await service.refreshSingleMessage('t2', info.lastInsertRowid);
  assert.equal(res.success, false);
  assert.equal(res.code, 'TOKEN_EXPIRED');
  assert.match(res.error, /Token Fanpage đã hết hạn/);
  assert.equal(refreshCalls, 1);

  const row = db.prepare('SELECT local_media_path FROM messages WHERE id = ?').get(info.lastInsertRowid);
  assert.equal(row.local_media_path, null);
});

test('API refresh-media và MediaViewer/MessageBubble/ChatArea đã nối đầy đủ luồng tự tải lại + fallback', () => {
  const routesSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/routes/threads.routes.js'), 'utf8');
  const viewerSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/components/MediaViewer.jsx'), 'utf8');
  const bubbleSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/components/MessageBubble.jsx'), 'utf8');
  const chatAreaSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/components/ChatArea.jsx'), 'utf8');

  assert.match(routesSrc, /\/api\/threads\/:id\/messages\/:messageId\/refresh-media/);
  assert.match(viewerSrc, /onError=\{handleImageError\}/);
  assert.match(viewerSrc, /autoRetriedRef/);
  assert.match(viewerSrc, /Không tải được ảnh/);
  assert.match(viewerSrc, /Tải lại/);
  assert.match(bubbleSrc, /<MediaViewer[^>]*messageId=\{msg\.id\}[^>]*threadId=\{msg\.thread_id\}/);
  assert.match(chatAreaSrc, /<MediaViewer[^>]*messageId=\{msg\.id\}[^>]*threadId=\{msg\.thread_id\}/);
  assert.match(viewerSrc, /HTTP \$\{res\.status\}/);
  assert.match(viewerSrc, /Ảnh trả về không hợp lệ hoặc không thể hiển thị/);

  const viteCfgSrc = fs.readFileSync(path.resolve(__dirname, '../../../vite.config.js'), 'utf8');
  assert.match(viteCfgSrc, /'\/data':\s*\{[\s\S]*target:\s*'http:\/\/localhost:5050'[\s\S]*cookieDomainRewrite:\s*'localhost'/);
});
