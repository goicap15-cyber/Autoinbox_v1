const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createLicenseCloudController } = require('../../backend/controllers/licenseCloud.controller');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

test('getLicenseStatus returns machineId and clean null fields in LOCAL_DEV mode', async () => {
  const controller = createLicenseCloudController({
    authService: { getRequestUser: () => ({ username: 'admin' }) },
    licenseChecker: { getSavedKey: () => null },
    LICENSE_SERVER_BASE_URL: 'https://example.invalid',
    isLocalDevRequest: () => true,
  });
  const res = makeRes();
  await controller.getLicenseStatus({}, res);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.isLicensed, true);
  assert.equal(res.body.data.isLocalDev, true);
  assert.equal(res.body.data.reason, 'LOCAL_DEV');
  assert.equal(res.body.data.daysRemaining, null);
  assert.equal(res.body.data.machines, null);
  assert.ok(typeof res.body.data.machineId === 'string' && res.body.data.machineId.length > 0);
});

test('getLicenseStatus returns machineId in NO_KEY mode', async () => {
  const controller = createLicenseCloudController({
    authService: { getRequestUser: () => ({ username: 'owner', company_role: 'OWNER' }) },
    licenseChecker: { getSavedKey: () => null },
    LICENSE_SERVER_BASE_URL: 'https://example.invalid',
    isLocalDevRequest: () => false,
  });
  const res = makeRes();
  await controller.getLicenseStatus({}, res);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.isLicensed, false);
  assert.equal(res.body.data.reason, 'NO_KEY');
  assert.ok(typeof res.body.data.machineId === 'string' && res.body.data.machineId.length > 0);
});

test('LicenseManagerModal formats LOCAL-DEV and missing fields safely without bare ngày/máy or hardcoded Machine ID', () => {
  const modalPath = path.resolve(__dirname, '../../frontend/components/LicenseManagerModal.jsx');
  const src = fs.readFileSync(modalPath, 'utf8');
  assert.doesNotMatch(src, /Được quản lý bởi Backend/);
  assert.doesNotMatch(src, /\{licenseInfo\.daysRemaining\}\s*ngày/);
  assert.doesNotMatch(src, /\{licenseInfo\.machines\}\s*máy/);
  assert.match(src, /Không giới hạn/);
  assert.match(src, /Local Dev/);
  assert.match(src, /status\?\.machineId/);
  assert.match(src, /handleCopyMachineId/);
});
