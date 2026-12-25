const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const history = require('../../backend/utils/recipientHistory');
const source = fs.readFileSync(require.resolve('../../extension/background.js'), 'utf8');
const guard = source.slice(source.indexOf('function inspectPersonalRecipient('),
  source.indexOf('async function handleSendPersonalMessageWithAttachment('));

function fixture() {
  const node = {
    getBoundingClientRect: () => ({width:100,height:30}),
    closest: () => null, contains: other => other === node,
    getAttribute: key => key === 'data-message-id' ? '123@msgr.456' : '',
    querySelectorAll: selector => selector === '[data-crm-thread-id]' ? [] : [node]
  };
  const context = {
    document:{querySelectorAll: () => [node]}, location:{pathname:'/messages/e2ee/t/123/'},
    executeScriptWithTimeout: async ({func,args}) => [{result:func(...args)}],
    delay: async () => {}
  };
  vm.runInNewContext(guard, context);
  return context;
}

test('nickname requires independent history, route alone cannot authorize a mismatch', () => {
  const c = fixture();
  assert.equal(c.inspectPersonalRecipient('123', ['123@msgr.456'], true), true);
  assert.equal(c.inspectPersonalRecipient('123', [], true), false);
  assert.equal(c.inspectPersonalRecipient('123', ['mid.other'], true), false);
  assert.equal(c.inspectPersonalRecipient('999', ['123@msgr.456'], false), false);
  c.location.pathname = '/messages/';
  assert.equal(c.inspectPersonalRecipient('123', ['123@msgr.456'], false), false);
});

test('recheck blocks navigation during upload or typing', async () => {
  const c = fixture();
  const check = await c.verifyPersonalRecipient(1,'123',['123@msgr.456'],true);
  c.location.pathname = '/messages/t/999/';
  await assert.rejects(check, {code:'RECIPIENT_IDENTITY_MISMATCH'});
});

test('history belongs to the requested account and thread only', () => {
  const db = require('better-sqlite3')(':memory:');
  db.exec(`CREATE TABLE threads(id TEXT, account_id TEXT);
    CREATE TABLE messages(id INTEGER,thread_id TEXT,fb_message_id TEXT,timestamp_ms INTEGER);
    INSERT INTO threads VALUES ('123','a'),('999','a');
    INSERT INTO messages VALUES (1,'123','123@msgr.456',1),(2,'123','local_2',2),(3,'999','mid.other',3);`);
  assert.deepEqual(history(db,'123','a'), ['123@msgr.456']);
  assert.deepEqual(history(db,'123','b'), []);
  db.close();
});
