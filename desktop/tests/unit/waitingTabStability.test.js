const { readFrontendAppSource } = require('../helpers/frontendSourceReader');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('waiting tab clears stale chat and ignores out-of-order list responses', () => {
  const app = readFrontendAppSource();
  assert.match(app, /const threadListRequestVersionRef = useRef\(0\)/);
  assert.match(app, /activeTabRef\.current !== requestedTab/);
  assert.match(app, /setActiveThreadId\(null\);[\s\S]+?setThreads\(\[\]\);[\s\S]+?setActiveTab\(normalizedTab\)/);
  assert.match(app, /REQUEST_SYNC_MESSAGE_REQUESTS/);
  assert.match(app, /const WAITING_REQUEST_REFRESH_MS = 15000/);
  assert.match(app, /activeTab !== 'WAITING'[\s\S]+?setInterval\(requestWaitingThreads, WAITING_REQUEST_REFRESH_MS\)/);
});

test('realtime thread events are scoped to the visible inbox folder', () => {
  const app = readFrontendAppSource();
  const { readBackendServerSource } = require('../helpers/backendSourceReader');
  const server = readBackendServerSource();
  assert.match(app, /const relevantSyncedThreads = syncedThreads\.filter\(belongsToCurrentTab\)/);
  assert.match(app, /const belongsToActiveTab = \(threadOrFolder\) =>/);
  assert.match(app, /if \(!belongsToActiveTab\(effectiveSummaryFolder\)\) \{\s*return prev;\s*\}/);
  assert.match(server, /const emittedThreads = isRealtimeSidebarHint/);
});
