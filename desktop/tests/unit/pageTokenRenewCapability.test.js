const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getTestDatabase } = require('../helpers/testDatabase');
const { encryptToken } = require('../../backend/utils/tokenEncryption');
const RichMessageCapabilityService = require('../../backend/services/RichMessageCapabilityService');

async function withCapabilityDb(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-token-renew-cap-'));
  const db = getTestDatabase(path.join(dir, 'test.db'));
  db.prepare("INSERT INTO accounts (id, name, profile_dir) VALUES ('acc_1', 'Demo', '/tmp/p1')").run();
  const enc = encryptToken('EAAG_PAGE_TOKEN_123456');
  db.prepare(`
    INSERT INTO inbox_sources (id, source_type, owner_account_id, external_id, display_name, access_token_encrypted, status)
    VALUES ('src_page_1', 'page_messenger', 'acc_1', '652842241254773', 'Lăng Quán', ?, 'TOKEN_EXPIRED')
  `).run(enc);
  db.prepare(`
    INSERT INTO threads (id, account_id, source_id, external_thread_id, contact_name)
    VALUES ('t_page_1', 'acc_1', 'src_page_1', '1234567890', 'Hà Vy')
  `).run();
  try {
    return await run(db);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('RichMessageCapabilityService trả disabled_code TOKEN_EXPIRED rõ ràng và mở khóa ngay khi về ACTIVE', () =>
  withCapabilityDb((db) => {
    const expiredCap = RichMessageCapabilityService.getForThread('t_page_1', {
      database: db,
      getConnection: () => null,
    });
    assert.equal(expiredCap.text.enabled, false);
    assert.equal(expiredCap.source_status, 'TOKEN_EXPIRED');
    assert.equal(expiredCap.disabled_code, 'TOKEN_EXPIRED');
    assert.match(expiredCap.disabled_reason, /Token của Fanpage đã hết hạn/);

    // Chuyển lại ACTIVE -> mở khóa ô chat ngay
    db.prepare("UPDATE inbox_sources SET status = 'ACTIVE' WHERE id = 'src_page_1'").run();
    const activeCap = RichMessageCapabilityService.getForThread('t_page_1', {
      database: db,
      getConnection: () => null,
    });
    assert.equal(activeCap.text.enabled, true);
    assert.equal(activeCap.source_status, 'ACTIVE');
    assert.equal(activeCap.disabled_code, null);
    assert.equal(activeCap.disabled_reason, null);
  }));

test('AttachmentStagingBar và useSidebarThreads đã nối nút Lấy lại token và sự kiện crm:refresh-capabilities', () => {
  const barSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/components/composer/AttachmentStagingBar.jsx'),
    'utf8'
  );
  const hookSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/hooks/useSidebarThreads.js'),
    'utf8'
  );
  const socketSrc = fs.readFileSync(
    path.resolve(__dirname, '../../frontend/hooks/useCrmSocketEvents.js'),
    'utf8'
  );
  assert.match(barSrc, /Lấy lại token/);
  assert.match(barSrc, /\/api\/page-api\/accounts\//);
  assert.match(barSrc, /job\.status === 'success'/);
  assert.match(barSrc, /job\.message \|\| job\.step/);
  assert.match(barSrc, /crm:refresh-capabilities/);
  assert.match(hookSrc, /crm:refresh-capabilities/);
  assert.match(socketSrc, /INBOX_SOURCES_UPDATED/);
});
