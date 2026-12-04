const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getTestDatabase } = require('../helpers/testDatabase');
const { encryptToken } = require('../../backend/utils/tokenEncryption');
const { isPermanentPageTokenError } = require('../../backend/services/pageApi/pageGraphClient');
const {
  watchPageConversations,
  isPageBackedOff,
  _clearAllPageBackoffForTests,
} = require('../../backend/services/pageApi/pageWebhookAndPoller');

async function withPageDb(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-page-watcher-test-'));
  const dbFile = path.join(dir, 'test.db');
  const db = getTestDatabase(dbFile);
  _clearAllPageBackoffForTests();
  const enc = encryptToken('EAAG_FAKE_PAGE_TOKEN_123456');
  db.prepare(`
    INSERT INTO inbox_sources (id, source_type, owner_account_id, external_id, display_name, access_token_encrypted, status)
    VALUES ('src_page_1', 'page_messenger', NULL, '793288097352405', 'Page Demo', ?, 'ACTIVE')
  `).run(enc);
  const source = db.prepare('SELECT id, external_id, display_name, owner_account_id FROM inbox_sources WHERE id = ?').get('src_page_1');
  try {
    return await run(db, source);
  } finally {
    _clearAllPageBackoffForTests();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('isPermanentPageTokenError nhận diện đúng lỗi token/app chết và không gắn nhầm lỗi tạm thời', () => {
  assert.equal(
    isPermanentPageTokenError({
      code: 190,
      message: 'Error validating access token: The session has been invalidated because the user changed their password.',
    }),
    true
  );
  assert.equal(
    isPermanentPageTokenError({
      code: 190,
      message: 'Error validating application. Application has been deleted.',
    }),
    true
  );
  assert.equal(
    isPermanentPageTokenError({
      message: 'Error validating application. Application has been deleted.',
    }),
    true
  );
  assert.equal(isPermanentPageTokenError({ code: 102, message: 'Session key invalid' }), true);

  // Lỗi tạm thời không phải token chết
  assert.equal(isPermanentPageTokenError({ code: 4, message: 'Application request limit reached' }), false);
  assert.equal(isPermanentPageTokenError({ code: 2, message: 'An unexpected error has occurred. Please retry.' }), false);
  assert.equal(isPermanentPageTokenError(null), false);
});

test('watchPageConversations tự động đánh dấu TOKEN_EXPIRED và emit INBOX_SOURCES_UPDATED khi token chết', () =>
  withPageDb(async (db, source) => {
    const emitted = [];
    const mockIo = { emit: (ev, payload) => emitted.push({ ev, payload }) };

    await watchPageConversations(source, mockIo, db, {
      now: 1000000,
      graphGetFn: async () => ({
        error: {
          code: 190,
          message: 'Error validating access token: The session has been invalidated because the user changed their password.',
        },
      }),
    });

    const updated = db.prepare('SELECT status FROM inbox_sources WHERE id = ?').get(source.id);
    assert.equal(updated.status, 'TOKEN_EXPIRED');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].ev, 'INBOX_SOURCES_UPDATED');
    assert.equal(emitted[0].payload.status, 'TOKEN_EXPIRED');
    assert.equal(emitted[0].payload.page_id, '793288097352405');
  }));

test('watchPageConversations áp dụng exponential backoff cho lỗi tạm thời và reset khi thành công', () =>
  withPageDb(async (db, source) => {
    let apiCalls = 0;

    // Lỗi tạm thời lần 1 -> backoff 15s, giữ status ACTIVE
    await watchPageConversations(source, null, db, {
      now: 1000000,
      graphGetFn: async () => {
        apiCalls++;
        return { error: { code: 4, message: 'Application request limit reached' } };
      },
    });
    assert.equal(apiCalls, 1);
    assert.equal(db.prepare('SELECT status FROM inbox_sources WHERE id = ?').get(source.id).status, 'ACTIVE');
    assert.equal(isPageBackedOff(source.id, 1005000), true);

    // Gọi lại trong thời gian backoff -> bị bỏ qua, không gọi Graph API
    const skipped = await watchPageConversations(source, null, db, {
      now: 1005000,
      graphGetFn: async () => {
        apiCalls++;
        return { data: [] };
      },
    });
    assert.equal(skipped?.skipped, true);
    assert.equal(apiCalls, 1);

    // Sau khi hết 15s và gọi thành công -> xóa backoff
    await watchPageConversations(source, null, db, {
      now: 1016000,
      graphGetFn: async () => {
        apiCalls++;
        return { data: [] };
      },
    });
    assert.equal(apiCalls, 2);
    assert.equal(isPageBackedOff(source.id, 1016000), false);
  }));
