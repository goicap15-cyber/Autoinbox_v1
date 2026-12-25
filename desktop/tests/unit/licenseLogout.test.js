const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('desktop key logout, Google switch and pending checks', async t => {
  const root = fs.mkdtempSync(path.join(require('os').tmpdir(),'easychat-license-'));
  const file = path.join(root, 'license.json');
  const old = process.env.CRM_DATA_ROOT;
  process.env.CRM_DATA_ROOT = root;
  t.after(() => {
    if (old === undefined) delete process.env.CRM_DATA_ROOT;
    else process.env.CRM_DATA_ROOT = old;
    fs.rmSync(file,{force:true});
    fs.rmdirSync(root);
  });
  fs.writeFileSync(file,JSON.stringify({key:'legacy',verifiedValid:true}));
  t.mock.method(require('../../backend/utils/machineId'),'getMachineId',()=> 'test-machine');
  const timer = t.mock.method(global,'setInterval',()=>null);
  const checker = require('../../backend/services/LicenseChecker');
  timer.mock.restore();
  assert.equal(checker.getSavedKey(),'');
  let user = {username:'one@example.test',company_role:'ADMIN'};
  const authService = {
    getRequestUser:()=>user, revokeRequestSession(){}, clearCookie:()=>'', sessionCookie:()=> 'token',
    loginGoogleManaged: async()=>({user,token:'test'})
  };
  const ctx = { authService, licenseChecker:checker, LICENSE_SERVER_BASE_URL:'https://example.invalid',isLocalDevRequest:()=>false };
  const auth = require('../../backend/controllers/auth.controller').createAuthController(ctx);
  const ctrl = require('../../backend/controllers/licenseCloud.controller').createLicenseCloudController(ctx);
  const run = async (fn,body={})=>{
    const res={status(n){this.code=n;return this;},setHeader(){},json(v){this.value=v;}};
    await fn({body},res);return res.value;
  };
  let fail=false, calls=0;
  const fetchMock=t.mock.method(global,'fetch',async (url,options)=>{
    calls++;
    if(url.endsWith('/deactivate')){
      assert.deepEqual(JSON.parse(options.body),{key:'A',machineId:'test-machine'});
      return Response.json({success:!fail});
    }
    if(url.endsWith('/verify'))return Response.json({valid:true});
    if(url.endsWith('/activate'))return Response.json({success:true});
    throw Error('Unexpected automatic activation: '+url);
  });
  await run(auth.loginGoogle);
  assert.equal((await run(ctrl.activateLicense,{key:'A'})).success,true);
  assert.equal(checker.getSavedKey('two@example.test'),'');
  fail=true;
  assert.equal((await run(ctrl.deactivateLicense)).success,false);
  assert.equal(checker.getSavedKey(),'A');
  fail=false;
  assert.equal((await run(ctrl.deactivateLicense)).success,true);
  assert.equal(fs.existsSync(file),false);
  const before=calls;
  assert.equal((await run(ctrl.getLicenseStatus)).data.reason,'NO_KEY');
  assert.equal(calls,before);
  await run(ctrl.activateLicense,{key:'A'});
  let finish;
  fetchMock.mock.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
  const pending=checker.verify();
  await run(auth.logout);
  assert.equal((await run(auth.getLatestLocalSession)).success,false);
  user={username:'two@example.test',company_role:'ADMIN'};
  await run(auth.loginGoogle);
  finish(Response.json({valid:true}));
  await pending;
  assert.equal(checker.cachedStatus.isLicensed,false);
  assert.equal(fs.existsSync(file),false);
  assert.equal((await run(ctrl.getLicenseStatus)).data.reason,'NO_KEY');
  assert.equal((await run(ctrl.activateLicense,{key:'B'})).success,true);
  assert.equal(checker.getSavedKey(),'B');
  assert.equal(checker.getSavedKey('one@example.test'),'');
});
