const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(require.resolve('../../extension/background.js'), 'utf8');
const start = src.indexOf('async function forceLoadOlder(container)');
const end = src.indexOf('if (domReadyStatus.empty && mode', start);
assert.ok(start > 0 && end > start);

// Exercise the actual injected functions against a fixed-height virtual list.
function chat(reverse, freeze = false) {
  const scroller = {
    clientHeight: 320, scrollHeight: 6000, scrollTop: reverse ? -500 : 5000,
    dispatchEvent() {},
    scrollBy({top}) { if (!freeze) this.scrollTop += top; }
  };
  const saved = new Set();
  let calls = 0;
  const rows = () => Array.from({length:8}, (_,i)=>Math.floor(scroller.scrollTop/40)+i);
  const ctx = {
    console:{log(){}}, document:{body:{}}, Event:class {}, WheelEvent:class {},
    setTimeout:fn=>fn(), getComputedStyle:()=>({flexDirection:reverse?'column-reverse':'column'}),
    findHistoryScroller:()=>scroller, historyViewportIdentity:()=>rows().join('|'),
    collectMessageRows:rows, historyRowIdentity:String,
    harvestMountedRows:()=>{calls++;rows().forEach(x=>saved.add(x));},
    ROUND_BUDGET:{ondemand_older:3}, resumeMarkerReached:true,
    boundaryId:'',boundaryContent:'',boundaryMediaUrl:'',stopReason:null
  };
  vm.runInNewContext(src.slice(start,end),ctx);
  const container={querySelector:()=>null};
  return {ctx,scroller,saved,container,calls:()=>calls};
}

for (const reverse of [false,true]) {
  test('older scroll retains every intermediate row, reverse='+reverse, async()=>{
    const {ctx,scroller,saved,container}=chat(reverse);
    const top=scroller.scrollTop;
    await ctx.loadOlderMessages(container,'ondemand_older');
    assert.equal(scroller.scrollTop,top-3*320);
    for(let i=Math.floor(scroller.scrollTop/40);i<Math.floor(top/40)+8;i++) assert.ok(saved.has(i));
    assert.equal(ctx.stopReason,'max_rounds_hit');
  });
}
test('a stalled first page retries within the existing round limit',async()=>{
  const {ctx,container}=chat(false,true);
  const load=ctx.forceLoadOlder;
  let attempts=0;
  ctx.forceLoadOlder=async c=>{attempts++;return load(c);};
  await ctx.loadOlderMessages(container,'ondemand_older');
  assert.equal(attempts,3);
  assert.equal(ctx.stopReason,'no_scroll_growth');
});
test('a large wheel delta cannot skip a full viewport',async()=>{
  const {ctx,scroller,container}=chat(false);
  await ctx.mirrorCrmViewportScroll(container,-5000);
  assert.equal(scroller.scrollTop,4760);
});
