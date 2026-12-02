const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

// Build PWA (mobile/web) rồi copy dist -> cloud/public/m.
// Chạy: node scripts/build-pwa.js [--skip-build]

const CLOUD_DIR = path.join(__dirname, '..');
const WEB_DIR = path.resolve(CLOUD_DIR, '..', 'frontend');
const DIST_DIR = path.resolve(CLOUD_DIR, '..', '..', 'release', 'mobile', 'web-build');
const DEST_DIR = path.join(CLOUD_DIR, 'public', 'm');

function copyDir(src, dest) {
  fs.cpSync(src, dest, { recursive: true, force: true });
}

if (!fs.existsSync(WEB_DIR)) {
  console.error('LOI: khong tim thay ' + WEB_DIR);
  process.exit(1);
}

if (!process.argv.includes('--skip-build')) {
  console.log('[build-pwa] npm run build tai', WEB_DIR);
  const r = spawnSync('npm', ['run', 'build'], { cwd: WEB_DIR, stdio: 'inherit', shell: true });
  if (r.status !== 0) {
    console.error('LOI: build PWA that bai');
    process.exit(r.status || 1);
  }
} else {
  console.log('[build-pwa] bo qua build (--skip-build)');
}

if (!fs.existsSync(path.join(DIST_DIR, 'index.html'))) {
  console.error('LOI: khong tim thay ' + path.join(DIST_DIR, 'index.html'));
  process.exit(1);
}
fs.mkdirSync(DEST_DIR, { recursive: true });
copyDir(DIST_DIR, DEST_DIR);
console.log('[build-pwa] Da copy dist ->', DEST_DIR);
