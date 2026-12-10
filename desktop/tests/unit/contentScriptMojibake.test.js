const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const CONTENT_JS_PATH = path.join(__dirname, '../../extension/content.js');

test('desktop/extension/content.js has zero UTF-8 mojibake sequences', () => {
  const src = fs.readFileSync(CONTENT_JS_PATH, 'utf8');
  const mojibakeRe = /\u00C3[\u0080-\u00BF]|\u00C2[\u0080-\u00BF]|\u00E1\u00BB|\u00E1\u00BA|\u00C4\u0090|\u00C4\u0091|\u00C6\u00B0|\u00C6\u00A1|\u00E2\u20AC\u2122|\u00E2\u20AC\u0153|\u00E2\u20AC\u201D|\u00E2\u20AC\u201C|\u00E2\u20AC\u00A6|\uFFFD/;
  const badLines = src
    .split(/\r?\n/)
    .map((line, idx) => ({ lineNumber: idx + 1, line }))
    .filter(({ line }) => mojibakeRe.test(line));
  assert.deepEqual(badLines, []);
});

test('desktop/extension/content.js Vietnamese presence, composer exclusion, and call regexes match clean UTF-8', () => {
  const src = fs.readFileSync(CONTENT_JS_PATH, 'utf8');
  assert.match(src, /Thông tin về đoạn chat/);
  assert.match(src, /Chi tiết cuộc trò chuyện/);
  assert.match(src, /Đang hoạt động\.\*\|Hoạt động/);
  assert.match(src, /'div\[aria-label\*="gọi"\]'/);
  assert.match(src, /replace\(\/\[đĐ\]\/g, 'd'\)/);
  assert.match(src, /đang gọi cho bạn/);
});
