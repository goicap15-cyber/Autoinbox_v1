const { readFrontendAppSource } = require('../helpers/frontendSourceReader');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

test('desktop license startup cannot remain on an infinite loading screen', () => {
  const app = readFrontendAppSource();
  assert.match(app, /setTimeout\(\(\) => controller\.abort\(\), 8000\)/);
  assert.match(app, /reason: e\?\.name === 'AbortError' \? 'LICENSE_CHECK_TIMEOUT'/);
  assert.match(app, /setLicenseStatus\(\{[\s\S]+?isLicensed: false/);
});

const { readBackendServerSource } = require('../helpers/backendSourceReader');

test('server license checks have a shorter upstream timeout', () => {
  const server = readBackendServerSource();
  const checker = fs.readFileSync('desktop/backend/services/LicenseChecker.js', 'utf8');
  assert.match(server, /setTimeout\(\(\) => licenseAbortController\.abort\(\), 5000\)/);
  assert.match(server, /signal: licenseAbortController\.signal/);
  assert.match(checker, /fetchLicenseWithTimeout[\s\S]+?timeoutMs = 5000/);
});
