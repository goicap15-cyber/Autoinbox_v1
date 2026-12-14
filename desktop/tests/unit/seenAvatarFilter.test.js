const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');

test('content.js blocks Seen-receipt avatars and never falls back to naturalWidth for non-photo hidden imgs', () => {
  const src = fs.readFileSync(path.join(ROOT, 'desktop', 'extension', 'content.js'), 'utf8');

  assert.match(src, /isSeenOrAvatarAlt\s*=\s*!isOpenPhotoAlt/);
  assert.match(src, /đã xem\|seen by\|\\bseen\\b\|ảnh đại diện\|profile picture\|avatar/i);
  assert.match(src, /const hasVisibleLayout = rectW > 0 && rectH > 0;/);
  assert.match(src, /const width = hasVisibleLayout \? rectW : \(isOpenPhotoAlt \? Number\(img\.naturalWidth \|\| 0\) : 0\);/);
  assert.match(src, /const isFbAvatarCdnUrl = !isOpenPhotoAlt/);
  assert.match(src, /isCircularAvatar/);
  assert.match(src, /\(hasVisibleLayout && width >= 52 && height >= 52\)/);
});

test('background.js blocks Seen-receipt avatars in both outbound media confirmation and history sync dimension stamping', () => {
  const src = fs.readFileSync(path.join(ROOT, 'desktop', 'extension', 'background.js'), 'utf8');

  assert.match(src, /const w = rw > 0 \? rw : \(isOpenPhoto \? Number\(img\.naturalWidth \|\| 0\) : 0\);/);
  assert.match(src, /const w = \(ir\.width > 0\) \? Math\.round\(ir\.width\) : \(isOpenPhoto \? Math\.round\(img\.naturalWidth \|\| 0\) : 0\);/);
  assert.match(src, /if \(img\.tagName\?\.toLowerCase\(\) === 'img' && !isSeenOrAvatar && !hasSmallAttr\)/);
});
