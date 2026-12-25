const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const repo = require('../../backend/repositories/ConversationRepository');

function mid(minutes) {
  const bytes = Buffer.alloc(20);
  bytes.writeBigUInt64BE(BigInt(1700000000000 + minutes * 60000) << 16n, 12);
  return 'mid.$' + bytes.toString('base64url');
}

function fixture(minutes) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, thread_id TEXT, fb_message_id TEXT, timestamp_ms INTEGER, timestamp_source TEXT, sequence_order REAL)');
  const insert = db.prepare("INSERT INTO messages VALUES (?, 'group', ?, ?, 'facebook_payload', ?)");
  minutes.forEach((min, i) => insert.run(i + 1, mid(min), 1700000000000 + min * 60000 + i, i + 1));
  return db;
}

test('late native group rows precede the reply, poll and last message after a rescan', () => {
  const db = fixture([-10, 3, 4, 14, 14, 25, 0, 2]);
  db.prepare("UPDATE messages SET fb_message_id = fb_message_id || '__bubble_1' WHERE id = 5").run();
  const read = () => db.prepare('SELECT * FROM messages ORDER BY sequence_order, id').all();
  const rows = read();
  assert.ok(repo.repairLatePersonalMessages('group', rows, db) > 0);
  assert.deepEqual(rows.map(r => r.id), [1,7,8,2,3,4,5,6]);
  assert.deepEqual(read(), rows);
  assert.equal(repo.repairLatePersonalMessages('group', read(), db), 0);
  db.close();
});

test('keep small clock differences, pending rows, unknown times and unrelated IDs in place', () => {
  const db = fixture([4, 0, 25, 1, 0]);
  for (const patch of [{client_message_id:'pending'}, {attachment_id:'file'}, {timestamp_ms:0},
    {timestamp_source:'dom_order'}, {fb_message_id:'dom_1'}, {sequence_order:null}]) {
    const rows = db.prepare('SELECT * FROM messages ORDER BY id').all();
    Object.assign(rows[2], patch);
    assert.equal(repo.repairLatePersonalMessages('group', rows, db), 0);
  }
  db.close();
});

for (const file of ['background', 'content']) {
  const name = 'splitNativeMessageRow';
  const code = fs.readFileSync('desktop/extension/' + file + '.js', 'utf8');
  test(file + ' splits native siblings but leaves a nested quote with the containing message', () => {
    const start = code.indexOf('function ' + name + '(');
    const fn = code.slice(start).split(/\n +function /)[0].trim();
    const check = vm.runInNewContext('(' + fn.slice(0, fn.lastIndexOf('}') + 1) + ')');
    const unit = parent => ({parentElement:{closest: () => parent}});
    const first = unit(null);
    const units = [first, unit(null)];
    const wrapper = {matches: () => false, contains: n => units.includes(n), querySelectorAll: () => units};
    assert.deepEqual(Array.from(check(wrapper)), units);
    units[1] = unit(first);
    assert.deepEqual(Array.from(check(wrapper)), [wrapper]);
    units[1] = {...unit(null), closest: () => first};
    assert.deepEqual(Array.from(check(wrapper)), [wrapper]);
  });
  test(file + ' does not overwrite consecutive bubbles with the wrapper text', () => {
    const clause = code.match(/const hasFiberContent = (.*);/)[1];
    for (const count of [1,2]) {
      const leaves = Array(count);
      const useWrapper = vm.runInNewContext(clause, {
        finalBubbles: leaves, leafBubbles: leaves, fiberTextVal:'first', fiberTextForBubble:'first',
        filter: {}, isSystemText: () => false
      });
      assert.equal(Boolean(useWrapper), count === 1);
    }
  });
}

test('two siblings before their parent retain IDs and edits across a second sync', () => {
  const db = require('../helpers/testDatabase').getTestDatabase(':memory:');
  try {
    db.prepare('INSERT INTO accounts (id,name,profile_dir) VALUES (?,?,?)').run('acc','Operator','/unused');
    repo.upsertThread({ id: 'group', account_id: 'acc', contact_name: 'Group' }, db);
    const base = { fb_message_id: 'mid.$late_group_family', content: 'First question', media_type: 'text',
      sender_id: 'CONTACT', member_name: 'Alice', is_outgoing: 0, source: 'dom_history_sync',
      timestamp_source: 'facebook_label', timestamp_ms: 1700000000000, account_id: 'acc', direction_status: 'confirmed' };
    const second = { ...base, fb_message_id: base.fb_message_id + '__bubble_1', content: 'Second sentence', is_edited: 1 };
    const third = { ...base, fb_message_id: base.fb_message_id + '__bubble_2', content: 'Third sentence' };
    for (const batch of [[third, second, base], [base, second, third]]) {
      repo.saveMessagesTransaction('group', batch, db);
      assert.deepEqual(db.prepare('SELECT fb_message_id, content, is_edited FROM messages ORDER BY fb_message_id').all(),
        [base, second, third].map(m => ({ fb_message_id: m.fb_message_id, content: m.content, is_edited: m.is_edited || 0 })));
    }
  } finally { db.close(); }
});
