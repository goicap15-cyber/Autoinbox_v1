const test = require('node:test');
const assert = require('node:assert/strict');

const now = Date.now();
const minutesAgo = (m) => now - m * 60 * 1000;
const bumpIso = new Date(minutesAgo(1)).toISOString();

test('hội thoại chưa có tin nào bị sập xuống dưới hội thoại có tin cũ nhất', async () => {
  const { sortThreadsByActivity } = await import('../../frontend/utils/threadActivity.js');
  const hasOldMsg = { id: 'has-msg', last_msg_ts: minutesAgo(7 * 24 * 60) };
  const emptyBumped = { id: 'empty-bumped', last_msg_ts: null, last_activity: bumpIso };
  assert.deepEqual(sortThreadsByActivity([emptyBumped, hasOldMsg]).map((t) => t.id), ['has-msg', 'empty-bumped']);
});

test('cờ chưa đọc chỉ có tác dụng trong nhóm có tin, không nhổ hội thoại rỗng lên', async () => {
  const { sortThreadsByActivity } = await import('../../frontend/utils/threadActivity.js');
  const unreadWithMsg = { id: 'unread-msg', last_msg_ts: minutesAgo(1), is_unread: 1 };
  const readWithMsg = { id: 'read-msg', last_msg_ts: minutesAgo(60) };
  const emptyUnreadBumped = { id: 'empty-unread', last_msg_ts: null, last_activity: bumpIso, is_unread: 1 };
  assert.deepEqual(
    sortThreadsByActivity([emptyUnreadBumped, readWithMsg, unreadWithMsg]).map((t) => t.id),
    ['unread-msg', 'read-msg', 'empty-unread']
  );
});

test('hội thoại ghim 0 tin vẫn đứng trên cùng', async () => {
  const { sortThreadsByActivity } = await import('../../frontend/utils/threadActivity.js');
  const pinnedEmpty = { id: 'pinned-empty', last_msg_ts: null, last_activity: '2026-09-01 08:00:00', pinned: 1, pinned_at: '2026-09-01T08:00:00.000Z' };
  const hasMsg = { id: 'has-msg', last_msg_ts: minutesAgo(1) };
  assert.deepEqual(sortThreadsByActivity([hasMsg, pinnedEmpty]).map((t) => t.id), ['pinned-empty', 'has-msg']);
});

test('nhóm đáy 0 tin xếp theo mốc giảm dần (bump chỉ xáo trộn trong nhóm đáy)', async () => {
  const { sortThreadsByActivity } = await import('../../frontend/utils/threadActivity.js');
  const emptyOld = { id: 'empty-old', last_msg_ts: null, last_activity: '2026-09-01 08:00:00' };
  const emptyBumped = { id: 'empty-bumped', last_msg_ts: null, last_activity: bumpIso };
  assert.deepEqual(sortThreadsByActivity([emptyOld, emptyBumped]).map((t) => t.id), ['empty-bumped', 'empty-old']);
});

test('sidebar E2EE placeholder and manual unread cannot promote a thread without real messages (v1.0.64)', async () => {
  const { sortThreadsByActivity } = await import('../../frontend/utils/threadActivity.js');
  const stored = { id: 'stored', last_msg_ts: minutesAgo(7 * 24 * 60) };
  const preview = { id: 'preview', last_message: 'Chưa có tin nhắn', last_activity: bumpIso, is_unread: 1, unread_manual: 1 };
  assert.deepEqual(sortThreadsByActivity([preview, stored]).map((t) => t.id), ['stored', 'preview']);
});

test('newest message timestamp sorts ahead of older manually-unread thread just like Messenger (v1.0.64)', async () => {
  const { sortThreadsByActivity } = await import('../../frontend/utils/threadActivity.js');
  const manual = { id: 'manual', last_msg_ts: minutesAgo(7 * 24 * 60), unread_manual: 1, is_unread: 0 };
  const recent = { id: 'recent', last_msg_ts: minutesAgo(1), is_unread: 0 };
  assert.deepEqual(sortThreadsByActivity([recent, manual]).map((t) => t.id), ['recent', 'manual']);
});

test('sortThreadsByActivity deduplicates duplicate conversation rows and preserves real media preview over empty string', async () => {
  const { sortThreadsByActivity } = await import('../../frontend/utils/threadActivity.js');
  const dup1 = { id: '100004449999465', account_id: '100066325187762', contact_name: 'Lê Văn Khang', last_message: '', last_msg_ts: 1796555671425 };
  const dup2 = { id: '100004449999465', account_id: '', contact_name: 'Lê Văn Khang', last_message: 'Chưa có tin nhắn', last_msg_ts: 1796555691879 };
  const real = { id: '100004449999465', account_id: '100066325187762', contact_name: 'Lê Văn Khang', last_message: '[Ảnh]', last_msg_ts: 1796555732472 };
  const sorted = sortThreadsByActivity([dup1, dup2, real]);
  assert.equal(sorted.length, 1);
  assert.equal(sorted[0].id, '100004449999465');
  assert.equal(sorted[0].account_id, '100066325187762');
  assert.equal(sorted[0].last_message, '[Ảnh]');
});

test('sortMessagesChronologically decodes mid.$ Snowflakes, preserves same-minute Like DOM sequence, and ignores scan created_at on ts=0 DOM rows', async () => {
  const { sortMessagesChronologically, extractSnowflakeTimestampMs } = await import('../../frontend/models/contactIdentity.model.js');
  const mid1 = 'mid.$cAAAB9phzltuofFVY02iSxAHgevX8'; // 11:14:31.425Z
  const mid2 = 'mid.$cAAAB9phzltuofFWjh2iSxBXZ2JPJ'; // 11:14:51.879Z
  const ts1 = extractSnowflakeTimestampMs(mid1);
  const ts2 = extractSnowflakeTimestampMs(mid2);
  assert.ok(ts1 > 0 && ts2 > ts1);

  // Two mid.$ messages in the same minute with reversed sequence_order must sort by exact Snowflake ms
  const sameMinReversed = sortMessagesChronologically([
    { id: 10, fb_message_id: mid2, timestamp_ms: ts2, timestamp_source: 'facebook_payload', sequence_order: 1 },
    { id: 11, fb_message_id: mid1, timestamp_ms: ts1, timestamp_source: 'facebook_payload', sequence_order: 2 },
  ]);
  assert.deepEqual(sameMinReversed.map((m) => m.fb_message_id), [mid1, mid2]);

  // Same-minute Like icon with minute-only label (:00.000) sent AFTER mid1 (:31.425) must stay AFTER mid1 via sequence_order
  const minuteZero = Math.floor(ts1 / 60000) * 60000;
  const textThenLike = sortMessagesChronologically([
    { id: 21, fb_message_id: 'dom_t1_like', content: '👍', timestamp_ms: minuteZero, timestamp_source: 'facebook_label', sequence_order: 2 },
    { id: 20, fb_message_id: mid1, content: 'Alo', timestamp_ms: ts1, timestamp_source: 'facebook_payload', sequence_order: 1 },
  ]);
  assert.deepEqual(textThenLike.map((m) => m.content), ['Alo', '👍']);

  // ts=0 DOM row must NOT use scan-time created_at to jump ahead of sequence_order
  const domZeroWithScanCreated = sortMessagesChronologically([
    { id: 31, fb_message_id: mid2, content: 'Newest', timestamp_ms: ts2, timestamp_source: 'facebook_payload', sequence_order: 2 },
    { id: 30, fb_message_id: 'dom_t1_old', content: 'Older unlabelled', timestamp_ms: 0, created_at: new Date(ts2 + 3600000).toISOString(), sequence_order: 1 },
  ]);
  assert.deepEqual(domZeroWithScanCreated.map((m) => m.content), ['Older unlabelled', 'Newest']);
});
