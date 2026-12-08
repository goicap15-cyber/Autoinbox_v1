const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

test('Đã ghép sạch các bản sửa từ nhánh backup lên v1.0.56 (mojibake, bộ lọc nhãn kèm màu, badge liên hệ, avatar fallback, ProcessManager async)', async () => {
  const appSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/App.jsx'), 'utf8');
  const leadPanelSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/components/LeadDetailsPanel.jsx'), 'utf8');
  const leadHeaderSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/components/leadDetails/LeadProfileHeader.jsx'), 'utf8');
  const sidebarSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/components/ConversationSidebar.jsx'), 'utf8');
  const filterPopSrc = fs.readFileSync(path.resolve(__dirname, '../../frontend/components/ConversationFilterPopover.jsx'), 'utf8');
  const pmSrc = fs.readFileSync(path.resolve(__dirname, '../../backend/services/ProcessManager.js'), 'utf8');

  assert.doesNotMatch(appSrc, /Chá»/);
  assert.match(appSrc, /Chọn một hội thoại để bắt đầu nhắn tin/);
  assert.match(appSrc, /leadTags=\{leadTags\}/);
  assert.match(sidebarSrc, /getAvailableTagOptions\(threads,\s*leadTags\)/);
  assert.match(filterPopSrc, /tag\.color/);
  assert.match(leadPanelSrc, /effectiveLeadCaptured = Boolean\(leadCaptured \|\| String\(phone \|\| ''\)\.trim\(\) \|\| String\(email \|\| ''\)\.trim\(\)\)/);
  assert.match(leadHeaderSrc, /onError=\{\(\) => setAvatarError\(true\)\}/);
  assert.doesNotMatch(pmSrc, /=\s+findBundledChromePidByProfile\(/);

  const { getAvailableTagOptions } = await import('../../frontend/utils/conversationFilters.js');
  const legacyOnly = getAvailableTagOptions([{ id: '1', tags: ['VIP'] }]);
  assert.deepEqual(legacyOnly, [{ value: 'vip', label: 'VIP' }]);
  const withDefs = getAvailableTagOptions([{ id: '1', tags: ['long'] }], [{ name: 'Tiềm năng', color: '#22C55E' }]);
  assert.deepEqual(withDefs, [
    { value: 'long', label: 'long' },
    { value: 'tiềm năng', label: 'Tiềm năng', color: '#22C55E' },
  ]);
});
