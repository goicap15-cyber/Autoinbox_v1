const fs = require('node:fs');
const path = require('node:path');

const FRONTEND_DIR = path.resolve(__dirname, '../../frontend');

const ORDERED_APP_PATHS = [
  'utils/messageStateHelpers.js',
  'hooks/useAuthAndLicense.js',
  'hooks/useSidebarThreads.js',
  'hooks/useCrmSocketEvents.js',
  'hooks/useThreadActions.js',
  'App.jsx',
];

function readFrontendAppSource() {
  const chunks = [];
  for (const rel of ORDERED_APP_PATHS) {
    const full = path.join(FRONTEND_DIR, rel);
    if (fs.existsSync(full)) {
      chunks.push(fs.readFileSync(full, 'utf8'));
    }
  }
  return chunks.join('\n');
}

module.exports = { readFrontendAppSource };
