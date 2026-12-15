const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');

const ConversationRepository = require('../../backend/repositories/ConversationRepository');
const { deduplicateGroupRescanMessages } = require('../../backend/bootstrap/startupDataHealer');

function createTestDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      account_id TEXT,
      contact_name TEXT,
      last_message TEXT,
      last_activity INTEGER
    );
    CREATE TABLE group_members (
      thread_id TEXT,
      name TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_id TEXT NOT NULL,
      fb_message_id TEXT,
      client_message_id TEXT,
      sender_id TEXT,
      sender_name TEXT,
      content TEXT,
      media_type TEXT DEFAULT 'text',
      media_url TEXT,
      attachment_id TEXT,
      timestamp_ms INTEGER,
      timestamp_source TEXT,
      is_outgoing INTEGER DEFAULT 0,
      sender_role TEXT,
      sequence_order INTEGER,
      direction_status TEXT DEFAULT 'confirmed',
      delivery_status TEXT,
      delivery_error TEXT,
      created_at TEXT,
      reply_to_text TEXT,
      UNIQUE(thread_id, fb_message_id)
    );
  `);
  db.prepare("INSERT INTO threads (id, account_id, contact_name) VALUES ('thread_mtb', 'acc_mtb', '00. DNC TỰ PAY')").run();
  return db;
}

test('saveMessagesTransaction collapses ::threadId family bubbles, 👍 re-renders, and delayed dom_/preview_ rescans into 1 row', () => {
  const db = createTestDb();
  const text = '@Trường Giang anh ơi , em xin50K , e buff 1k fl page mới ạ';
  const t0 = 1797230000000;

  // Wave 1: sidebar/preview temp ID with shortened sender name
  ConversationRepository.saveMessagesTransaction('thread_mtb', [{
    fb_message_id: 'preview_mtb_001',
    member_name: 'Hoài Phương',
    content: text,
    timestamp_ms: t0,
    timestamp_source: 'sync',
    is_outgoing: false,
  }], db);

  // Wave 2: canonical mid with ::threadId suffix (2nd account in same group) and full sender name
  ConversationRepository.saveMessagesTransaction('thread_mtb', [{
    fb_message_id: 'mid.$gAAa1234567890::thread_mtb',
    member_name: 'Hề Hoài Phương',
    content: text,
    timestamp_ms: t0 + 1000,
    timestamp_source: 'facebook_payload',
    is_outgoing: false,
  }], db);

  // Wave 3: __bubble_1 re-render with ::threadId suffix
  ConversationRepository.saveMessagesTransaction('thread_mtb', [{
    fb_message_id: 'mid.$gAAa1234567890__bubble_1::thread_mtb',
    member_name: 'Hề Hoài Phương',
    content: text,
    timestamp_ms: t0 + 2000,
    timestamp_source: 'dom_order',
    is_outgoing: false,
  }], db);

  // Wave 4: delayed dom_ hash rescan 15 minutes later with shortened name
  ConversationRepository.saveMessagesTransaction('thread_mtb', [{
    fb_message_id: 'dom_thread_mtb_hash_abc123_2',
    member_name: 'Hoài Phương',
    content: text,
    timestamp_ms: t0 + 15 * 60 * 1000,
    timestamp_source: 'dom_order',
    is_outgoing: false,
  }], db);

  const textRows = db.prepare('SELECT fb_message_id, sender_name, content FROM messages WHERE thread_id = ?').all('thread_mtb');
  assert.equal(textRows.length, 1);
  assert.equal(textRows[0].fb_message_id, 'mid.$gAAa1234567890::thread_mtb');
  assert.equal(textRows[0].sender_name, 'Hề Hoài Phương');

  // Same-family 👍 re-renders + dom_ rescan collapse to 1 row
  ConversationRepository.saveMessagesTransaction('thread_mtb', [
    { fb_message_id: 'mid.$gLike1111111111::thread_mtb', member_name: 'Giang', content: '👍', timestamp_ms: t0 + 5000, timestamp_source: 'facebook_payload', is_outgoing: false },
    { fb_message_id: 'mid.$gLike1111111111__bubble_1::thread_mtb', member_name: 'Giang', content: '👍', timestamp_ms: t0 + 6000, timestamp_source: 'dom_order', is_outgoing: false },
    { fb_message_id: 'dom_thread_mtb_hash_like_1', member_name: 'Giang', content: '👍', timestamp_ms: t0 + 900000, timestamp_source: 'dom_order', is_outgoing: false },
  ], db);

  // A genuinely second 👍 with a DIFFERENT mid.$ MUST be preserved
  ConversationRepository.saveMessagesTransaction('thread_mtb', [
    { fb_message_id: 'mid.$gLike2222222222::thread_mtb', member_name: 'Giang', content: '👍', timestamp_ms: t0 + 10000, timestamp_source: 'facebook_payload', is_outgoing: false },
  ], db);

  const thumbRows = db.prepare("SELECT fb_message_id FROM messages WHERE thread_id = 'thread_mtb' AND content = '👍'").all();
  assert.equal(thumbRows.length, 2);
});

test('deduplicateGroupRescanMessages cleans existing x3 duplicates while preserving distinct canonical mids', () => {
  const db = createTestDb();
  const ins = db.prepare(`
    INSERT INTO messages (thread_id, fb_message_id, sender_name, content, is_outgoing, timestamp_ms, sequence_order)
    VALUES ('thread_mtb', ?, ?, ?, 0, ?, ?)
  `);

  const text = '@Trường Giang anh ơi , em xin50K , e buff 1k fl page mới ạ';
  ins.run('mid.$gAAa1234567890::thread_mtb', 'Hoài Phương', text, 1000, 1);
  ins.run('mid.$gAAa1234567890__bubble_1::thread_mtb', 'Hề Hoài Phương', text, 1001, 2);
  ins.run('dom_thread_mtb_hash_xyz_1', 'Hoài Phương', text, 900000, 3);

  ins.run('mid.$gLike1111111111::thread_mtb', 'Giang', '👍', 2000, 4);
  ins.run('mid.$gLike1111111111__bubble_1::thread_mtb', 'Giang', '👍', 2001, 5);
  ins.run('preview_thread_mtb_like', 'Giang', '👍', 900001, 6);

  // Two genuinely distinct canonical mids with identical text "ok" MUST both survive
  ins.run('mid.$gRealOk111111111::thread_mtb', 'Giang', 'ok', 3000, 7);
  ins.run('mid.$gRealOk222222222::thread_mtb', 'Giang', 'ok', 3500, 8);

  const removed = deduplicateGroupRescanMessages(db);
  assert.equal(removed, 4);

  const remaining = db.prepare('SELECT fb_message_id, sender_name, content FROM messages WHERE thread_id = ? ORDER BY sequence_order ASC').all('thread_mtb');
  assert.equal(remaining.length, 4);
  assert.equal(remaining[0].fb_message_id, 'mid.$gAAa1234567890::thread_mtb');
  assert.equal(remaining[0].sender_name, 'Hề Hoài Phương');
  assert.equal(remaining[1].fb_message_id, 'mid.$gLike1111111111::thread_mtb');
  assert.equal(remaining[2].content, 'ok');
  assert.equal(remaining[3].content, 'ok');
});
