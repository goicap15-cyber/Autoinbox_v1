const express = require('express');
const { createLicenseCloudController } = require('../controllers/licenseCloud.controller');

function createLicenseCloudRouter(ctx) {
  const router = express.Router();
  const ctrl = createLicenseCloudController(ctx);

  router.get('/api/license/status', ctrl.getLicenseStatus);
  router.post('/api/license/activate', ctrl.activateLicense);
  router.post('/api/license/company', ctrl.saveLicenseCompany);
  router.post('/api/license/deactivate', ctrl.deactivateLicense);
  router.post('/api/payment/sepay-webhook', ctrl.proxySepayWebhook);
  router.post('/api/cloud/devices/register-token', ctrl.registerCloudDeviceToken);
  router.post('/api/cloud/notifications/test', ctrl.sendTestCloudNotification);

  return router;
}

module.exports = { createLicenseCloudRouter };
