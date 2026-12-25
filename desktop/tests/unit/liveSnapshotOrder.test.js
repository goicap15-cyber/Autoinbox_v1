const test = require('node:test');
const assert = require('node:assert/strict');
const Database = require('better-sqlite3');
const repo = require('../../backend/repositories/ConversationRepository');
const helpers = import('../../frontend/utils/messageStateHelpers.js');
const now = 1800000000000;
const old = {id:1, fb_message_id:'mid.old', is_outgoing:1, content:'repeat', timestamp_ms:now-50000000, sequence_order:11, reply_to_text:'quoted'};
const local = {client_message_id:'c1', ui_render_key:'crm_c1', is_outgoing:1, content:'repeat', timestamp_ms:now,
  order_anchor_ms:now, delivery_status:'sent', status:'sent', sequence_order:15};
const official = {id:3, fb_message_id:'mid.new', is_outgoing:1, content:'repeat', timestamp_ms:now, sequence_order:15};
const opts = {authoritative:true};

test('a late snapshot keeps the outgoing bubble until confirmation and preserves the separate old quote', async () => {
  const {mergeThreadSnapshot} = await helpers;
  const early = mergeThreadSnapshot([old,local],[old],opts,now+4000);
  assert.equal(early.length,2);
  const next = mergeThreadSnapshot(early,[old,official],opts,now+6000);
  assert.deepEqual(next.map(m=>m.fb_message_id),['mid.old','mid.new']);
  assert.equal(next[0].reply_to_text,'quoted');
  assert.equal(next[1].reply_to_text,undefined);
  assert.equal(next[1].ui_render_key,local.ui_render_key);
  assert.equal(mergeThreadSnapshot(next,[old,official],opts,now+8000).length,2);
});

test('old pending status cannot replace a sent message, recent incoming survives a late update', async () => {
  const {mergeThreadSnapshot} = await helpers;
  const incoming = {id:4,fb_message_id:'mid.ack',is_outgoing:0,content:'ok',live_received_ms:now,sequence_order:16};
  const next = mergeThreadSnapshot([{...local,...official},incoming],
    [{...local,delivery_status:'pending',fb_message_id:'pending_1'}],opts,now+500);
  assert.deepEqual(next.map(m=>m.fb_message_id),['mid.new','mid.ack']);
  assert.equal(next[0].delivery_status,'sent');
  assert.equal(mergeThreadSnapshot(next,[],opts,now+130000).length,0);
});

test('separate sends with identical text keep distinct Messenger and CRM identities', async () => {
  const {mergeThreadSnapshot} = await helpers;
  const second = {...official,id:4,sequence_order:16,fb_message_id:'2@msgr.1234567890123456'};
  const first = {...official,client_message_id:'c1',fb_message_id:'1@msgr.1234567890123455'};
  assert.equal(mergeThreadSnapshot([], [first,second],opts,now).length,2);
});

test('repair equal ranks without swapping messages when clocks differ by seconds', () => {
  const db = new Database(':memory:');
  db.exec("CREATE TABLE messages(id INTEGER PRIMARY KEY,thread_id TEXT,sequence_order REAL,timestamp_ms INTEGER); INSERT INTO messages VALUES(1,'a',14,1000),(2,'a',15,5000),(3,'a',15,2000),(4,'a',16,6000)");
  const read=()=>db.prepare('SELECT * FROM messages ORDER BY sequence_order,id').all();
  const rows=read();
  repo.repairLatePersonalMessages('a',rows,db);
  assert.deepEqual(read().map(x=>x.id),[1,2,3,4]);
  assert.equal(new Set(rows.map(x=>x.sequence_order)).size,4);
  assert.equal(repo.repairLatePersonalMessages('a',read(),db),0);
  db.close();
});
