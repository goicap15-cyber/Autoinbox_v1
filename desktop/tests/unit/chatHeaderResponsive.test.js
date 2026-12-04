const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const chatHeaderPath = path.resolve(__dirname, '../../frontend/components/ChatHeader.jsx');
const src = fs.readFileSync(chatHeaderPath, 'utf8');

test('ChatHeader không dùng hidden 2xl:flex ẩn cụm nút nghiệp vụ cốt lõi', () => {
  assert.doesNotMatch(src, /hidden\s+2xl:flex/, 'Không được ẩn cụm nút nghiệp vụ dưới 1536px');
  assert.match(src, /title="Nhận xử lý"/);
  assert.match(src, /title="Đánh dấu đã chốt"/);
  assert.match(src, /title="Tạm dừng AI"/);
  assert.match(src, /title="Bật lại AI"/);
});

test('ChatHeader có menu overflow (⋯) dưới xl chứa đủ thao tác phụ', () => {
  assert.match(src, /MoreHorizontal/);
  assert.match(src, /className="relative xl:hidden"/);
  assert.match(src, /title="Thêm thao tác"/);
  assert.match(src, /role="menu"/);
  assert.match(src, /label="Gọi điện thoại Messenger"/);
  assert.match(src, /label="Gọi video Messenger"/);
  assert.match(src, /label="Tìm trong hội thoại"/);
  assert.match(src, /label="Đồng bộ lại lịch sử"/);
});

test('ChatHeader đặt React hooks trước lệnh return sớm if (!activeThread)', () => {
  const earlyReturnIdx = src.indexOf('if (!activeThread) return null;');
  const overflowStateIdx = src.indexOf('useState(false)');
  const escapeEffectIdx = src.indexOf("event.key === 'Escape'");
  assert.ok(earlyReturnIdx > 0, 'Phải có guard if (!activeThread)');
  assert.ok(overflowStateIdx > 0 && overflowStateIdx < earlyReturnIdx, 'useState phải đứng trước early return');
  assert.ok(escapeEffectIdx > 0 && escapeEffectIdx < earlyReturnIdx, 'useEffect phải đứng trước early return');
});
