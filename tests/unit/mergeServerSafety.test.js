const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { getTestDatabase } = require('../helpers/testDatabase');
const ConversationRepository = require('../../desktop/backend/repositories/ConversationRepository');
const OutboundDomCorrelationService = require('../../desktop/backend/services/OutboundDomCorrelationService');
const { cleanMessageText, isSystemOrMetadataText, isSidebarActivitySummary } = require('../../desktop/backend/utils/textFilter');

const serverSource = fs.readFileSync(path.resolve(__dirname, '../../desktop/backend/server.js'), 'utf8').replace(/\r\n/g, '\n');
const THREAD = 'merge-server-safety';
const FAMILY = 'mid.$merge_safety_family';
const TS = Date.parse('2026-11-01T12:00:00Z');

function withDb(run) {
  const db = getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id, name, profile_dir) VALUES (?, ?, ?)').run('merge-account', 'Operator', '/unused');
    ConversationRepository.upsertThread({ id: THREAD, account_id: 'merge-account', contact_name: 'Test group' }, db);
    return run(db);
  } finally {
    db.close();
  }
}

function message(overrides = {}) {
  return {
    fb_message_id: FAMILY, content: 'Original message', media_type: 'text',
    is_outgoing: 0, sender_id: 'CONTACT', member_name: 'Alice',
    source: 'dom_history_sync', timestamp_source: 'facebook_label', timestamp_ms: TS,
    direction_status: 'confirmed', account_id: 'merge-account', ...overrides
  };
}

function save(db, messages) {
  return ConversationRepository.saveMessagesTransaction(THREAD, messages, db);
}

function rows(db) {
  return db.prepare('SELECT * FROM messages WHERE thread_id = ? ORDER BY id').all(THREAD);
}

function sourceBetween(start, end) {
  const from = serverSource.indexOf(start);
  assert.notEqual(from, -1, `missing source boundary: ${start}`);
  const to = serverSource.indexOf(end, from + start.length);
  assert.ok(to > from, `missing source boundary: ${end}`);
  return serverSource.slice(from, to);
}

// Pin the entire executable cleanup region, not a comment announcing that a
// heal is disabled. No server import/start, network, or production DB is used.
test('automatic startup cleanup is exactly the approved de91066 checkpoint', () => {
  const cleanup = sourceBetween('    // Dọn dẹp các tên rác hệ thống', '  // Drains message_queue');
  assert.equal(createHash('sha256').update(cleanup).digest('hex'),
    '32c3362d8b593278d6ebf2aba700df0c80c9a766d6c658c22f47862a746ece43');
});

test('actual startup 4l keeps distinct media, previews, numbers and sender/direction evidence', () => withDb((db) => {
  const minuteTs = new Date(2026, 10, 1, 12, 17).getTime();
  const fixtures = [
    message({ fb_message_id: 'mid.$mediaFamily', content: 'Original caption', media_type: 'image', media_url: 'https://example.invalid/one.jpg' }),
    message({ fb_message_id: 'mid.$mediaFamily__bubble_1', content: 'Second caption', media_type: 'image', media_url: 'https://example.invalid/two.jpg' }),
    message({ fb_message_id: 'sidebar_preview_unrelated', content: 'Unmatched preview', timestamp_ms: TS }),
    message({ fb_message_id: 'mid.$newerMessage', content: 'Different newer text', timestamp_ms: TS + 1000 }),
    message({ fb_message_id: 'mid.$numericMessage', content: '17', timestamp_ms: minuteTs }),
    message({ fb_message_id: 'mid.$noSender', content: '', member_name: null, media_type: 'image', media_url: 'https://example.invalid/three.jpg', timestamp_ms: TS + 2000 }),
    message({ fb_message_id: 'mid.$caption', content: 'Tôi', media_type: 'image', media_url: 'https://example.invalid/four.jpg' }),
    message({ fb_message_id: 'mid.$video', content: 'A video caption', media_type: 'video' })
  ];
  const insert = db.prepare(`INSERT INTO messages (thread_id, fb_message_id, content, media_type, media_url,
    sender_name, sender_id, is_outgoing, sender_role, direction_status, timestamp_ms)
    VALUES (?, ?, ?, ?, ?, ?, 'CONTACT', 0, 'customer', 'confirmed', ?)`);
  for (const m of fixtures) insert.run(THREAD, m.fb_message_id, m.content, m.media_type, m.media_url || null, m.member_name, m.timestamp_ms);
  db.prepare('UPDATE threads SET sync_cursor = ?, last_message = ? WHERE id = ?')
    .run(JSON.stringify({ oldest_message_id: 'mid.$numericMessage', oldest_is_outgoing: 1 }), 'Bạn: Different newer text', THREAD);
  const before = rows(db);
  insert.run(THREAD, 'mid.$existingJunk', 'drive.google.com', 'text', null, null, TS);
  const cleanup4l = sourceBetween('    // (4l)', '    const activeThreads');
  const runCleanup = new Function('db', 'ConversationRepository', 'isSystemOrMetadataText', 'isSidebarActivitySummary', 'console', cleanup4l);
  runCleanup(db, ConversationRepository, isSystemOrMetadataText, isSidebarActivitySummary, {
    warn: (...args) => { throw new Error(args.join(' ')); }
  });
  assert.deepEqual(rows(db), before);
  assert.equal(rows(db).find((r) => r.fb_message_id === 'mid.$numericMessage').content, '17');
}));

for (const leafFirst of [false, true]) {
  const order = leafFirst ? 'leaf before base' : 'base before leaf';
  test(`native text and quote merge without losing the quote: ${order}`, () => withDb((db) => {
    const base = message({ reply_quote_text: 'Original quote' });
    const leaf = message({ fb_message_id: `${FAMILY}__bubble_2`, reply_quote_text: 'Later quote' });
    save(db, leafFirst ? [leaf, base] : [base, leaf]);
    assert.equal(rows(db).length, 1);
    assert.equal(rows(db)[0].content, base.content);
    assert.equal(rows(db)[0].reply_to_text, 'Original quote');
    assert.equal(rows(db)[0].sender_name, 'Alice');
  }));

  test(`observed leaf sender fills an unnamed base: ${order}`, () => withDb((db) => {
    const base = message({ member_name: null });
    const leaf = message({ fb_message_id: `${FAMILY}__bubble_2`, member_name: "O'Neil", reply_quote_text: "What's next?" });
    save(db, leafFirst ? [leaf, base] : [base, leaf]);
    assert.equal(rows(db).length, 1);
    assert.equal(rows(db)[0].sender_name, "O'Neil");
    assert.equal(rows(db)[0].reply_to_text, "What's next?");
  }));

  test(`anchor occurrences keep repeated emoji and distinct senders: ${order}`, () => withDb((db) => {
    const base = message({ fb_message_id: '123456789@g.us.7523310591226351779', content: '\u{1F44D}' });
    const leaf = message({ fb_message_id: `${base.fb_message_id}__bubble_1`, content: '\u{1F44D}', member_name: 'Bob' });
    save(db, leafFirst ? [leaf, base] : [base, leaf]);
    assert.equal(rows(db).length, 2);
    assert.deepEqual(rows(db).map((r) => r.sender_name).sort(), ['Alice', 'Bob']);
  }));

  test(`distinct text leaves retain content, sender and quote: ${order}`, () => withDb((db) => {
    const base = message();
    const leaf = message({ fb_message_id: `${FAMILY}__bubble_2`, content: 'Separate reply', member_name: 'Bob', reply_quote_text: 'Quoted question' });
    save(db, leafFirst ? [leaf, base] : [base, leaf]);
    assert.equal(rows(db).length, 2);
    const reply = rows(db).find((r) => r.content === 'Separate reply');
    assert.equal(reply.sender_name, 'Bob');
    assert.equal(reply.reply_to_text, 'Quoted question');
    assert.equal(rows(db).find((r) => r.fb_message_id === FAMILY).content, 'Original message');
  }));

  test(`distinct media occurrences survive native family handling: ${order}`, () => withDb((db) => {
    const base = message({ content: '', media_type: 'image', media_url: 'https://example.invalid/a.jpg' });
    const leaf = message({ fb_message_id: `${FAMILY}__bubble_2`, content: '', media_type: 'video', media_url: 'https://example.invalid/b.mp4', member_name: 'Bob', reply_quote_text: 'Media quote' });
    save(db, leafFirst ? [leaf, base] : [base, leaf]);
    assert.equal(rows(db).length, 2);
    assert.deepEqual(rows(db).map((r) => r.media_url).sort(), [base.media_url, leaf.media_url].sort());
    const video = rows(db).find((r) => r.media_type === 'video');
    assert.equal(video.sender_name, 'Bob');
    assert.equal(video.reply_to_text, 'Media quote');
  }));

  test(`deferred text does not overwrite a media caption: ${order}`, () => withDb((db) => {
    const base = message({ content: 'Photo caption', media_type: 'image', media_url: 'https://example.invalid/photo.jpg' });
    const leaf = message({ fb_message_id: `${FAMILY}__bubble_1`, content: 'Separate text', reply_quote_text: 'Question' });
    save(db, leafFirst ? [leaf, base] : [base, leaf]);
    assert.equal(rows(db).length, 2);
    assert.equal(rows(db).find((r) => r.media_type === 'image').content, 'Photo caption');
    assert.equal(rows(db).find((r) => r.content === 'Separate text').reply_to_text, 'Question');
  }));

  test(`call-card chrome is rejected while the call is retained: ${order}`, () => withDb((db) => {
    const base = message({ media_type: 'call', content: 'Call back' });
    const leaf = message({ fb_message_id: `${FAMILY}__bubble_1`, content: '9 secs' });
    save(db, leafFirst ? [leaf, base] : [base, leaf]);
    assert.equal(rows(db).length, 1);
    assert.equal(rows(db)[0].media_type, 'call');
    assert.equal(rows(db)[0].content, 'Cuộc gọi nhỡ');
  }));
}

test('deferred INSERT after rejected base binds all columns including sender and pending status', () => withDb((db) => {
  db.prepare('INSERT INTO group_members (thread_id, name) VALUES (?, ?)').run(THREAD, 'Alice');
  save(db, [
    message({ fb_message_id: `${FAMILY}__bubble_1`, content: 'Real payload', reply_quote_text: 'Question', direction_status: 'pending' }),
    message({ content: 'Alice', member_name: null })
  ]);
  const [row] = rows(db);
  assert.equal(rows(db).length, 1);
  assert.equal(row.fb_message_id, FAMILY);
  assert.equal(row.sender_name, 'Alice');
  assert.equal(row.sender_id, 'CONTACT');
  assert.equal(row.content, 'Real payload');
  assert.equal(row.media_type, 'text');
  assert.equal(row.timestamp_ms, TS);
  assert.equal(row.created_at, new Date(TS).toISOString());
  assert.equal(row.direction_status, 'pending');
  assert.equal(row.reply_to_text, 'Question');
}));

for (const senderName of [null, 'Alice']) {
  test(`geometry cannot change confirmed CONTACT identity (${senderName || 'unnamed'})`, () => withDb((db) => {
    save(db, [message({ member_name: senderName })]);
    // Media enrichment forces the UPSERT branch even when direction is blocked.
    save(db, [message({ is_outgoing: 1, sender_id: 'merge-account', member_name: null,
      direction_evidence: 'geometry', media_type: 'image', media_url: 'https://example.invalid/enriched.jpg' })]);
    const [row] = rows(db);
    assert.equal(row.is_outgoing, 0);
    assert.equal(row.sender_id, 'CONTACT');
    assert.equal(row.sender_role, 'customer');
    assert.equal(row.sender_name, senderName);
    assert.equal(row.media_url, 'https://example.invalid/enriched.jpg');
  }));
}

test('blocked incoming history does not replace confirmed outgoing sender identity', () => withDb((db) => {
  save(db, [message({ is_outgoing: 1, sender_id: 'merge-account', member_name: null })]);
  save(db, [message({ media_type: 'image', media_url: 'https://example.invalid/enriched.jpg' })]);
  const [row] = rows(db);
  assert.equal(row.is_outgoing, 1);
  assert.equal(row.sender_id, 'merge-account');
  assert.equal(row.sender_name, null);
  assert.equal(row.sender_role, 'operator');
}));

test('authoritative outgoing update clears stale sender name without another payload change', () => withDb((db) => {
  save(db, [message({ is_outgoing: 1, sender_id: 'merge-account', member_name: null })]);
  db.prepare('UPDATE messages SET sender_name = ? WHERE thread_id = ?').run('Stale label', THREAD);
  save(db, [message({ is_outgoing: 1, sender_id: 'merge-account', member_name: null, source: 'network_payload' })]);
  assert.equal(rows(db)[0].sender_name, null);
}));

for (const outgoing of [0, 1]) {
  test(`bulk call direction stays locked and only trusted timestamps upgrade (${outgoing})`, () => withDb((db) => {
    const call = message({ media_type: 'call', content: 'Cuộc gọi', is_outgoing: outgoing,
      sender_id: outgoing ? 'merge-account' : 'CONTACT', member_name: outgoing ? null : 'Alice' });
    save(db, [call]);
    save(db, [{ ...call, is_outgoing: 1 - outgoing, sender_id: outgoing ? 'CONTACT' : 'merge-account',
      direction_evidence: 'geometry', timestamp_ms: TS + 3600000 }]);
    assert.equal(rows(db)[0].timestamp_ms, TS);
    assert.equal(rows(db)[0].is_outgoing, outgoing);
    save(db, [{ ...call, is_outgoing: 1 - outgoing, timestamp_source: 'facebook_payload', timestamp_ms: TS + 60000 }]);
    assert.equal(rows(db)[0].timestamp_ms, TS + 60000);
    assert.equal(rows(db)[0].timestamp_source, 'facebook_payload');
    assert.equal(rows(db)[0].is_outgoing, outgoing);
    assert.equal(rows(db)[0].sender_id, call.sender_id);
  }));
}

test('history preprocessing preserves leaf IDs, media and direction before repository persistence', () => withDb((db) => {
  const body = sourceBetween('            let validMessages = messages.map', '            // A successful image/video send');
  const preprocess = new Function('messages', 'thread_id', 'cleanMessageText', 'isRenderableStoredMessage', 'isRecentOutgoingTextEcho', 'db', `${body}\nreturn validMessages;`);
  const input = [
    message({ content: '', media_type: 'image', media_url: 'https://example.invalid/base.jpg' }),
    message({ fb_message_id: `${FAMILY}__bubble_1`, content: '', media_type: 'video', media_url: 'https://example.invalid/leaf.mp4', is_outgoing: 1, member_name: null })
  ];
  const valid = preprocess(input, THREAD, cleanMessageText, () => true, () => false, db);
  assert.equal(valid.length, 2);
  assert.equal(valid[1].fb_message_id, input[1].fb_message_id);
  assert.equal(valid[1].is_outgoing, 1);
  save(db, valid);
  assert.equal(rows(db).length, 2);
}));

test('client snapshot uses per-message senders and thread-scoped avatars, never nearest-name guesses', () => withDb((db) => {
  const prepareSource = sourceBetween('function prepareMessagesForClient(', 'function isRecentOutgoingTextEcho(');
  const prepare = new Function('db', 'cleanMessageText', 'withAttachmentAccessUrl', 'isRenderableStoredMessage', 'isRecentOutgoingTextEcho', 'LinkPreviewService',
    `${prepareSource}\nreturn prepareMessagesForClient;`)(db, cleanMessageText, (r) => r, () => true, () => false, { attachPreviews() {} });
  db.exec('CREATE TABLE IF NOT EXISTS message_sender_avatars (thread_id TEXT, sender_name TEXT, avatar_url TEXT, updated_at TEXT)');
  db.prepare('INSERT INTO message_sender_avatars (thread_id, sender_name, avatar_url) VALUES (?, ?, ?)').run(THREAD, 'Alice', 'avatar-a');
  db.prepare('INSERT INTO message_sender_avatars (thread_id, sender_name, avatar_url) VALUES (?, ?, ?)').run('other-thread', 'Alice', 'avatar-b');
  const input = [
    { thread_id: THREAD, sender_name: 'Alice', is_outgoing: 0, content: 'First', timestamp_ms: TS },
    { thread_id: THREAD, sender_name: null, is_outgoing: 0, content: 'Unknown sender', timestamp_ms: TS + 1000 },
    { thread_id: 'other-thread', sender_name: 'Alice', is_outgoing: 0, content: 'Other account', timestamp_ms: TS }
  ];
  const result = prepare(input);
  assert.equal(result[0].sender_avatar_url, 'avatar-a');
  assert.equal(result[1].sender_name, null);
  assert.equal(result[1].sender_avatar_url, undefined);
  assert.equal(result[2].sender_avatar_url, 'avatar-b');
  assert.equal(input[0].sender_avatar_url, undefined);
}));

test('group snowflake identifiers keep timestamp/correlation support without losing occurrence IDs', () => {
  const sf = ((BigInt(TS) << 22n) + 1n).toString();
  const groupId = `123456789@g.us.${sf}`;
  assert.equal(ConversationRepository.extractSnowflakeTimestampMs(groupId), TS);
  assert.equal(ConversationRepository.bubbleFamilyId(`${groupId}__bubble_2`), sf);
  assert.equal(OutboundDomCorrelationService.bareSnowflakePart(`${groupId}__bubble_2`), sf);
});

test('new a11y filtering retains URL colons and real text while removing pinned labels', () => {
  assert.equal(cleanMessageText('Enter, Message sent 13:58 by Alice: See https://example.invalid/a:b'), 'See https://example.invalid/a:b');
  assert.equal(cleanMessageText('Tin nhắn do Alice gửi lúc 18:30 sa: Original message'), 'Original message');
  assert.equal(isSystemOrMetadataText('Alice · Pinned'), true);
  assert.equal(isSystemOrMetadataText('17'), false);
  assert.equal(isSystemOrMetadataText('Please keep this pinned message'), false);
});
