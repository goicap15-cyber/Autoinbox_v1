const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const webhookFlowSrc = fs.readFileSync(
  path.resolve(__dirname, '../../backend/services/appSetup/messengerWebhookFlow.js'),
  'utf8'
);
const tokenFlowSrc = fs.readFileSync(
  path.resolve(__dirname, '../../backend/services/appSetup/pageTokenSetupFlow.js'),
  'utf8'
);
const pageApiCtrlSrc = fs.readFileSync(
  path.resolve(__dirname, '../../backend/controllers/pageApi.controller.js'),
  'utf8'
);
const pageListTableSrc = fs.readFileSync(
  path.resolve(__dirname, '../../frontend/components/pageSelector/PageListTable.jsx'),
  'utf8'
);
const chromeRunnerSrc = fs.readFileSync(
  path.resolve(__dirname, '../../backend/services/appSetup/chromeRunner.js'),
  'utf8'
);
const accountProfileHelpersSrc = fs.readFileSync(
  path.resolve(__dirname, '../../backend/runtime/accountProfileHelpers.js'),
  'utf8'
);
const useCrmSocketEventsSrc = fs.readFileSync(
  path.resolve(__dirname, '../../frontend/hooks/useCrmSocketEvents.js'),
  'utf8'
);

test('connectPagesFlow hỗ trợ forceReconnect và nút Thêm hoặc gỡ trang / Add or remove Pages', () => {
  assert.match(webhookFlowSrc, /async function connectPagesFlow\(job, page, options = \{\}\)/);
  assert.match(webhookFlowSrc, /if \(!forceReconnect\)/);
  assert.match(webhookFlowSrc, /thêm hoặc gỡ trang/);
  assert.match(webhookFlowSrc, /add or remove pages/);
});

test('pageTokenSetupFlow tự động kết nối trang bị thiếu vào App và báo lỗi khi okCount === 0', () => {
  assert.match(tokenFlowSrc, /async function scanPageTokenTable/);
  assert.match(tokenFlowSrc, /connectPagesFlow\(job, page, \{ forceReconnect: true \}\)/);
  assert.match(tokenFlowSrc, /if \(okCount === 0\)/);
  assert.match(tokenFlowSrc, /Không lấy được token cho Fanpage/);
});

test('pageApi.controller.js và PageListTable.jsx hiển thị chính xác trạng thái TOKEN_EXPIRED', () => {
  assert.match(pageApiCtrlSrc, /status: r\.status \|\| 'ACTIVE'/);
  assert.match(pageListTableSrc, /p\.status === 'TOKEN_EXPIRED'/);
  assert.match(pageListTableSrc, /Hết hạn token/);
});

test('Backend phát sự kiện INBOX_SOURCES_UPDATED khi lưu hoặc dán Page Access Token để UI tự mở khóa', () => {
  assert.match(chromeRunnerSrc, /onPageTokenSaved:\s*\(\)\s*=>\s*\{\}/);
  assert.match(tokenFlowSrc, /DEPS\.onPageTokenSaved\(\{\s*accountId:\s*job\.uid,\s*pageId:\s*String\(pageId\),\s*reason:\s*'page_token_saved'\s*\}\)/);
  assert.match(accountProfileHelpersSrc, /io\.emit\('INBOX_SOURCES_UPDATED'/);
  assert.match(accountProfileHelpersSrc, /reason:\s*'page_setup_completed'/);
  assert.match(accountProfileHelpersSrc, /onPageTokenSaved:\s*\(payload\s*=\s*\{\}\)\s*=>/);
  assert.match(pageApiCtrlSrc, /io\.emit\('INBOX_SOURCES_UPDATED'/);
  assert.match(pageApiCtrlSrc, /reason:\s*'page_token_imported'/);
  assert.match(useCrmSocketEventsSrc, /socket\.on\('INBOX_SOURCES_UPDATED'/);
  assert.match(useCrmSocketEventsSrc, /crm:refresh-capabilities/);
});
