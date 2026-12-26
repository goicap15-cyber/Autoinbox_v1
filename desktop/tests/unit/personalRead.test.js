const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
const base = 'backend/ws/handlers/personal/';
const live = read(base + 'newMessageReceived.ws.js');
const ui = read('frontend/hooks/useCrmSocketEvents.js');
const history = read(base + 'threadMessagesSynced.ws.js');
const sidebar = read(base + 'syncThreadsResult.ws.js');
const bg = read('extension/background.js');
const now = Date.now();
const lastReadTs = now - 150000;
function block(src, start, end) {
  const from = src.indexOf(start);
  const to = src.indexOf(end, from);
  assert.ok(from >= 0 && to > from);
  return src.slice(from, to);
}
for (const delta of [-1000, 0, 1, 500]) {
  test('History, realtime and UI agree at read boundary ' + delta, () => {
    const at = lastReadTs + delta;
    const expected = delta > 0;
    const guard = block(live,'const justReadByOperator =','if (isNewestInThread && isFreshIncoming');
    assert.equal(vm.runInNewContext(guard+'!justReadByOperator',{operatorReadAt:lastReadTs,incomingAt:at}),expected);
    const batch = block(history,'const hasIncomingNewerThanRead =','if (hasIncomingNewerThanRead)');
    assert.equal(vm.runInNewContext(batch+'hasIncomingNewerThanRead',{lastReadTs,historyInsertedRows:[{timestamp_ms:at}]}),expected);
    const code = block(ui,'const readThrough =','const nextUnread =');
    assert.equal(vm.runInNewContext(code+'isFreshIncoming',{updated:[{last_read_ts:lastReadTs}],idx:0,newMsg:{is_outgoing:false},nextMsgTs:at}),expected);
  });
}
test('Read thread cannot be marked unread by text, thumbnail or repeat hints alone',()=>{
  for(const [flag,row] of [['allowFlip','flipGuardManual'],['allowMediaBump','mediaGuardRow'],['allowBump','readState']]){
    const src=block(sidebar,'const '+flag+' =',';');
    assert.equal(vm.runInNewContext(src+';'+flag,{[row]:{unread_manual:-1}}),false);
  }
});
test('Catch-up accepts replay, still requires navigation permission',()=>{
  const roles=require('../../extension/messengerTabRoles');
  const src=block(bg,'const allowedReasons = new Set','// 2026-10-03: tab history');
  const allowed=vm.runInNewContext(src+'allowedReasons');
  assert.ok(allowed.has(roles.stripSyncReasonSuffix('sidebar_catchup_replay')));
  assert.equal(allowed.has('unknown'),false);
  assert.ok(bg.includes('allow_navigation !== true || !allowedReasons.has(baseReason)'));
});
