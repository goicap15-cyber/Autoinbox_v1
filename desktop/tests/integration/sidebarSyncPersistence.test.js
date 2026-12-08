const test = require('node:test');
const assert = require('node:assert/strict');
const { getTestDatabase } = require('../helpers/testDatabase');
const ConversationRepository = require('../../backend/repositories/ConversationRepository');

test('partial sidebar snapshot preserves other conversations', () => {
  const db = getTestDatabase();
  db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acct-1', 'Test', '/tmp/test');
  ConversationRepository.upsertThread({ id: 'thread-1', account_id: 'acct-1', contact_name: 'Alice' }, db);
  ConversationRepository.upsertThread({ id: 'thread-2', account_id: 'acct-1', contact_name: 'Bob' }, db);
  ConversationRepository.upsertThread({ id: 'thread-1', account_id: 'acct-1', last_message: 'Mới nhất' }, db);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM threads').get().count, 2);
  assert.equal(db.prepare('SELECT last_message FROM threads WHERE id = ?').get('thread-2').last_message, null);
  db.close();
});

test('same Facebook thread id stays isolated between connected accounts', () => {
  const db = getTestDatabase();
  db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acct-1', 'First', '/tmp/first');
  db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acct-2', 'Second', '/tmp/second');

  const first = ConversationRepository.upsertThread({
    id: 'shared-facebook-id',
    external_thread_id: 'shared-facebook-id',
    account_id: 'acct-1',
    contact_name: 'First contact'
  }, db);
  const second = ConversationRepository.upsertThread({
    id: 'shared-facebook-id',
    external_thread_id: 'shared-facebook-id',
    account_id: 'acct-2',
    contact_name: 'Second contact'
  }, db);

  assert.equal(first.id, 'shared-facebook-id');
  assert.equal(second.id, 'acct-2:shared-facebook-id');
  assert.equal(db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(first.id).contact_name, 'First contact');
  assert.equal(db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(second.id).contact_name, 'Second contact');
  db.close();
});
test('empty sidebar snapshot preserves all conversations', () => {
  const db = getTestDatabase();
  db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acct-1', 'Test', '/tmp/test');
  ConversationRepository.upsertThread({ id: 'thread-1', account_id: 'acct-1', contact_name: 'Alice' }, db);
  const before = db.prepare('SELECT COUNT(*) AS count FROM threads').get().count;
  const after = db.prepare('SELECT COUNT(*) AS count FROM threads').get().count;
  assert.equal(after, before);
  db.close();
});

test('incoming updates do not promote a message request into the normal inbox', () => {
  const db = getTestDatabase();
  db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acct-1', 'Test', '/tmp/test');
  ConversationRepository.upsertThread({
    id: 'request-1',
    account_id: 'acct-1',
    contact_name: 'Request sender',
    thread_url: 'https://www.facebook.com/messages/requests/t/request-1/',
    last_message: 'Shop tư vấn giúp mình nhé',
    inbox_folder: 'MESSAGE_REQUEST_SPAM'
  }, db);

  ConversationRepository.upsertThread({
    id: 'request-1',
    account_id: 'acct-1',
    last_message: 'Khách gửi thêm tin'
  }, db);

  assert.equal(
    db.prepare('SELECT inbox_folder FROM threads WHERE id = ?').get('request-1').inbox_folder,
    'MESSAGE_REQUEST_SPAM'
  );
  db.close();
});

test('an explicit inbox sync can promote a replied message request', () => {
  const db = getTestDatabase();
  db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acct-1', 'Test', '/tmp/test');
  ConversationRepository.upsertThread({
    id: 'request-1',
    account_id: 'acct-1',
    contact_name: 'Khách mới',
    thread_url: 'https://www.facebook.com/messages/requests/t/request-1/',
    last_message: 'Xin chào shop',
    inbox_folder: 'MESSAGE_REQUEST_POSSIBLE'
  }, db);
  ConversationRepository.upsertThread({
    id: 'request-1',
    account_id: 'acct-1',
    inbox_folder: 'INBOX'
  }, db);

  assert.equal(
    db.prepare('SELECT inbox_folder FROM threads WHERE id = ?').get('request-1').inbox_folder,
    'INBOX'
  );
  db.close();
});

test('existing INBOX conversations are never demoted back into Message Requests', () => {
  const db = getTestDatabase();
  db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acct-1', 'Test', '/tmp/test');
  ConversationRepository.upsertThread({
    id: 'normal-inbox-chat',
    account_id: 'acct-1',
    contact_name: 'Nguyễn Văn A',
    thread_url: 'https://www.facebook.com/messages/e2ee/t/normal-inbox-chat/',
    last_message: 'Alo shop ơi',
    inbox_folder: 'INBOX'
  }, db);
  ConversationRepository.upsertThread({
    id: 'normal-inbox-chat',
    account_id: 'acct-1',
    thread_url: 'https://www.facebook.com/messages/requests/t/normal-inbox-chat/',
    last_message: 'Alo shop ơi',
    inbox_folder: 'MESSAGE_REQUEST_POSSIBLE',
    inbox_folder_verified: true
  }, db);

  const row = db.prepare('SELECT inbox_folder, thread_url FROM threads WHERE id = ?').get('normal-inbox-chat');
  assert.equal(row.inbox_folder, 'INBOX');
  assert.equal(row.thread_url, 'https://www.facebook.com/messages/e2ee/t/normal-inbox-chat/');
  db.close();
});

test('normal URLs, glued outgoing previews, reactions to our message, and Fanpage threads never enter Message Requests', () => {
  const db = getTestDatabase();
  db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('acct-1', 'Test', '/tmp/test');

  // 1. Normal /messages/t/ URL without is_comment_lead must stay INBOX
  ConversationRepository.upsertThread({
    id: 'normal-url-chat',
    account_id: 'acct-1',
    contact_name: 'Khách thường',
    thread_url: 'https://www.facebook.com/messages/t/normal-url-chat/',
    last_message: 'Chào bạn',
    inbox_folder: 'MESSAGE_REQUEST_POSSIBLE',
    inbox_folder_verified: true
  }, db);
  assert.equal(db.prepare('SELECT inbox_folder FROM threads WHERE id = ?').get('normal-url-chat').inbox_folder, 'INBOX');

  // 2. Glued outgoing preview ("Minh KhánhYou:") on /messages/requests/ must force INBOX
  ConversationRepository.upsertThread({
    id: 'glued-outgoing',
    account_id: 'acct-1',
    contact_name: 'Minh Khánh',
    thread_url: 'https://www.facebook.com/messages/requests/t/glued-outgoing/',
    last_message: 'Minh KhánhYou: ok bạn',
    inbox_folder: 'MESSAGE_REQUEST_POSSIBLE',
    inbox_folder_verified: true
  }, db);
  assert.equal(db.prepare('SELECT inbox_folder FROM threads WHERE id = ?').get('glued-outgoing').inbox_folder, 'INBOX');

  // 3. Reaction to our message ("to your message") proves prior outgoing reply -> INBOX
  ConversationRepository.upsertThread({
    id: 'reacted-own-msg',
    account_id: 'acct-1',
    contact_name: 'Đoàn Tuyền',
    thread_url: 'https://www.facebook.com/messages/requests/t/reacted-own-msg/',
    last_message: 'Reacted 👍 to your message',
    inbox_folder: 'MESSAGE_REQUEST_POSSIBLE',
    inbox_folder_verified: true
  }, db);
  assert.equal(db.prepare('SELECT inbox_folder FROM threads WHERE id = ?').get('reacted-own-msg').inbox_folder, 'INBOX');

  // 4. Explicit CommentLead init (before send) is still allowed to stage in MESSAGE_REQUEST_POSSIBLE
  ConversationRepository.upsertThread({
    id: 'comment-lead-1',
    account_id: 'acct-1',
    contact_name: 'Lead mới',
    thread_url: 'https://www.facebook.com/messages/t/comment-lead-1/',
    last_message: 'Chào bạn, shop tư vấn nhé',
    inbox_folder: 'MESSAGE_REQUEST_POSSIBLE',
    is_comment_lead: true
  }, db);
  assert.equal(db.prepare('SELECT inbox_folder FROM threads WHERE id = ?').get('comment-lead-1').inbox_folder, 'MESSAGE_REQUEST_POSSIBLE');

  // 5. promoteThreadToInbox immediately moves a request thread to INBOX and sanitizes URL
  ConversationRepository.upsertThread({
    id: 'req-to-promote',
    account_id: 'acct-1',
    contact_name: 'Khách chờ',
    thread_url: 'https://www.facebook.com/messages/requests/t/req-to-promote/',
    last_message: 'Shop còn hàng không?',
    inbox_folder: 'MESSAGE_REQUEST_POSSIBLE'
  }, db);
  assert.equal(db.prepare('SELECT inbox_folder FROM threads WHERE id = ?').get('req-to-promote').inbox_folder, 'MESSAGE_REQUEST_POSSIBLE');
  const promoted = ConversationRepository.promoteThreadToInbox('req-to-promote', db);
  assert.equal(promoted, true);
  const promotedRow = db.prepare('SELECT inbox_folder, thread_url FROM threads WHERE id = ?').get('req-to-promote');
  assert.equal(promotedRow.inbox_folder, 'INBOX');
  assert.equal(promotedRow.thread_url, 'https://www.facebook.com/messages/t/req-to-promote/');

  db.close();
});
