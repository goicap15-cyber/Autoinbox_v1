const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const chromeRunner = require('../../backend/services/appSetup/chromeRunner');

const chromeRunnerSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/appSetup/chromeRunner.js'), 'utf8');
const pmSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/ProcessManager.js'), 'utf8');
const tokenFlowSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/appSetup/pageTokenSetupFlow.js'), 'utf8');
const lifecycleSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/appSetup/appLifecycleFlows.js'), 'utf8');
const accSessionSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/ws/handlers/accountSession.ws.js'), 'utf8');
const bgSrc = fs.readFileSync(path.resolve(__dirname, '../../extension/background.js'), 'utf8');

test('tryConnectExistingAccountChrome nối CDP qua DevToolsActivePort, chỉ đóng owned tabs và gọi disconnect()', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-cdp-test-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'DevToolsActivePort'), '9222\n/devtools/browser/abc\n', 'utf8');
    let connectedEndpoint = null;
    let disconnected = false;
    let closedOwned = 0;
    let existingPageClosed = false;

    const existingPage = { isClosed: () => false, close: async () => { existingPageClosed = true; } };
    const fakePuppeteer = {
      async connect({ browserWSEndpoint }) {
        connectedEndpoint = browserWSEndpoint;
        return {
          pages: async () => [existingPage],
          newPage: async () => ({
            isClosed: () => false,
            once: () => {},
            close: async () => { closedOwned += 1; },
          }),
          disconnect: () => { disconnected = true; },
          close: async () => { throw new Error('KHÔNG được gọi browser.close() gốc trên Chrome đang chạy!'); },
        };
      },
    };

    const browser = await chromeRunner.tryConnectExistingAccountChrome(fakePuppeteer, tmpDir);
    assert.ok(browser);
    assert.equal(connectedEndpoint, 'ws://127.0.0.1:9222/devtools/browser/abc');
    assert.equal(browser._sharedAccountChrome, true);
    assert.equal(browser._persistentProfile, true);

    const p1 = await chromeRunner.getPrimaryAutomationPage(browser);
    assert.notEqual(p1, existingPage, 'Phải tạo tab mới, không chiếm tab Messenger pages[0]');

    await browser.close();
    assert.equal(closedOwned, 1);
    assert.equal(existingPageClosed, false);
    assert.equal(disconnected, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ProcessManager bật --remote-debugging-port=0 và các luồng automation truyền job.uid để dùng chung 1 profile', () => {
  assert.match(pmSrc, /'--enable-unsafe-extension-debugging',\s*\r?\n\s*'--remote-debugging-port=0'/);
  assert.match(tokenFlowSrc, /launchAutomationChrome\(job\.uid\)/);
  assert.match(lifecycleSrc, /launchAutomationChrome\(job\.uid\)/);
  assert.doesNotMatch(tokenFlowSrc, /launchAutomationChrome\(\)/);
  assert.doesNotMatch(lifecycleSrc, /launchAutomationChrome\(\)/);
  assert.match(chromeRunnerSrc, /entry\.name\.startsWith\('page_auto_acc_'\)/);
});

test('Pha 1 Warm-up 45-60s được nối đầy đủ ở accountSession.ws.js và background.js', () => {
  assert.match(accSessionSrc, /postLoginWarmupMs/);
  assert.match(accSessionSrc, /ACCOUNT_WARMUP_STATUS/);
  assert.match(accSessionSrc, /warmup_ms:\s*postLoginWarmupMs/);
  assert.match(bgSrc, /crm_account_warmed_up_/);
  assert.match(bgSrc, /__crmWarmupUntil/);
  assert.match(bgSrc, /Hoãn auto SYNC_THREADS/);
});
