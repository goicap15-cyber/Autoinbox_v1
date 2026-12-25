const test = require('node:test');
const assert = require('node:assert/strict');
const {getTestDatabase}=require('../helpers/testDatabase');
const repo=require('../../backend/repositories/ConversationRepository');
const {createTailCheck}=require('../../backend/ws/handlers/personal/personalTailCheck');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');

for(const file of ['content','background']) test(file+' keeps text with inline emoji',()=>{
  const src=fs.readFileSync(path.resolve(__dirname,'../../extension',file+'.js'),'utf8');
  const prefer=vm.runInNewContext('('+src.slice(src.indexOf('function preferCompleteText('),src.indexOf('function readMessageFiberAttribute(')).trim()+')');
  assert.equal(prefer('Chụp ảnh 🤭','🤭'),'Chụp ảnh 🤭');
  assert.equal(prefer('Chụp ảnh 🤭','Chụp ảnh'),'Chụp ảnh 🤭');
  assert.equal(prefer('🤭','Chụp ảnh 🤭'),'Chụp ảnh 🤭');
});
test('repair partial emoji, preserve richer text and correct anonymous group direction',t=>{
  const db=getTestDatabase(':memory:');
  t.after(()=>db.close());
  const id='test-personal-group';
  db.prepare("INSERT INTO accounts (id,name,profile_dir) VALUES ('acc','Test','demo')").run();
  repo.upsertThread({id,account_id:'acc',contact_name:'Test'},db);
  const now = Date.now();
  function mid(suffix) {
    const bytes = Buffer.alloc(20);
    bytes.writeBigUInt64BE(BigInt(now-1000+suffix) << 16n, 12);
    return 'mid.$' + bytes.toString('base64url');
  }
  const save=(suffix,content,out,evidence='geometry')=>repo.saveMessagesTransaction(id,[{
    fb_message_id:mid(suffix),content,is_outgoing:out,
    timestamp_ms:now-1000+suffix,direction_evidence:evidence,is_verified_literal:true,source:'dom_history_sync'
  }],db);
  save(1,'🤭',1);save(1,'Chụp ảnh 🤭',1);save(1,'🤭',1);
  save(2,'Tìm việc',0);save(2,'Tìm việc',1,'fiber');
  const rows=db.prepare('SELECT content,is_outgoing FROM messages ORDER BY id').all();
  assert.deepEqual(rows,[{content:'Chụp ảnh 🤭',is_outgoing:1},{content:'Tìm việc',is_outgoing:1}]);
  const check=createTailCheck();
  const checkText=(last_message,age=0)=>check(db,'acc',id,{last_message,last_activity:new Date(now-age).toISOString()},now);
  assert.equal(checkText('Bạn: Chụp ảnh 🤭'),false);
  assert.equal(checkText('Hùng: bạn gọi video đi thì tin…'),false);
  assert.equal(checkText('Hùng: bạn gọi video đi thì tin',3600000),false);
  assert.equal(checkText('Hùng: bạn gọi video đi thì tin'),true);
  assert.equal(checkText('Hùng: bạn gọi video đi thì tin'),false);
});
