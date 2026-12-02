const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getTestDatabase } = require('../helpers/testDatabase');
const { AssignmentManager } = require('../../desktop/backend/services/AssignmentManager');

test('sidebar orders mixed SQLite and ISO activity timestamps by real time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-thread-order-'));
  const db = getTestDatabase(path.join(dir, 'database.db'));
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('account-order', 'Order account', '/tmp/order');
    db.prepare('INSERT INTO threads (id, account_id, contact_name, last_activity) VALUES (?, ?, ?, ?)')
      .run('older-iso', 'account-order', 'Older ISO', '2026-09-12T09:01:00.000Z');
    db.prepare('INSERT INTO threads (id, account_id, contact_name, last_activity) VALUES (?, ?, ?, ?)')
      .run('newer-sqlite', 'account-order', 'Newer SQLite', '2026-09-12 11:10:00');

    const rows = new AssignmentManager(db).getThreadsByFilter('admin', 'ADMIN');
    assert.deepEqual(rows.map((row) => row.id), ['newer-sqlite', 'older-iso']);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('threads without any message row sink below threads with real messages', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-thread-order-'));
  const db = getTestDatabase(path.join(dir, 'database.db'));
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('account-order', 'Order account', '/tmp/order');
    db.prepare('INSERT INTO threads (id, account_id, contact_name, last_activity) VALUES (?, ?, ?, ?)')
      .run('has-msg-old', 'account-order', 'Has old msg', '2026-09-10 08:00:00');
    db.prepare('INSERT INTO messages (thread_id, fb_message_id, sender_id, content, timestamp_ms) VALUES (?, ?, ?, ?, ?)')
      .run('has-msg-old', 'mid-order-1', 'ps-1', 'xin chao', Date.parse('2026-09-10T08:00:00Z'));
    // Thread 0 tin bị bump last_activity tới "bây giờ" (sync/seen/mở hội thoại)
    db.prepare('INSERT INTO threads (id, account_id, contact_name, last_activity) VALUES (?, ?, ?, ?)')
      .run('no-msg-bumped', 'account-order', 'Empty bumped', new Date().toISOString());

    const rows = new AssignmentManager(db).getThreadsByFilter('admin', 'ADMIN');
    assert.deepEqual(rows.map((row) => row.id), ['has-msg-old', 'no-msg-bumped']);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('server and client agree on pinned, stored, manual unread and empty preview ordering', async () => {
  const { sortThreadsByActivity } = await import('../../desktop/frontend/utils/threadActivity.js');
  const db = getTestDatabase(':memory:');
  try {
    const now = Date.now();
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('parity', 'Parity', '/tmp/parity');
    const insertThread = db.prepare(`INSERT INTO threads
      (id, account_id, last_activity, last_message, is_unread, unread_manual, pinned, pinned_at)
      VALUES (?, 'parity', ?, ?, ?, ?, ?, ?)`);
    insertThread.run('pinned', new Date(now - 9000).toISOString(), '', 0, 0, 1, new Date(now).toISOString());
    insertThread.run('stored-manual', new Date(now - 86400000).toISOString(), 'Old', 0, 1, 0, null);
    insertThread.run('stored-recent', new Date(now - 1000).toISOString(), 'Recent', 0, 0, 0, null);
    insertThread.run('empty-unread', new Date(now - 5000).toISOString(), 'Sidebar preview', 1, 1, 0, null);
    insertThread.run('empty-newer', new Date(now).toISOString(), '', 0, 0, 0, null);
    const insertMessage = db.prepare("INSERT INTO messages (thread_id, fb_message_id, sender_id, content, timestamp_ms) VALUES (?, ?, 'fixture-sender', ?, ?)");
    insertMessage.run('stored-manual', 'mid-manual', 'Old', now - 86400000);
    insertMessage.run('stored-recent', 'mid-recent', 'Recent', now - 1000);
    const rows = new AssignmentManager(db).getThreadsByFilter('admin', 'ADMIN');
    const expected = ['pinned', 'stored-manual', 'stored-recent', 'empty-newer', 'empty-unread'];
    assert.deepEqual(rows.map((row) => row.id), expected);
    assert.deepEqual(sortThreadsByActivity([...rows].reverse()).map((row) => row.id), expected);
  } finally {
    db.close();
  }
});
