const express = require('express');
const { createPageApiController } = require('../controllers/pageApi.controller');

function createPageApiRouter(ctx) {
  const router = express.Router();
  const ctrl = createPageApiController(ctx);

  router.get('/api/page-api/config', ctrl.getConfig);
  router.post('/api/page-api/config', ctrl.saveConfig);
  router.get('/api/page-api/accounts/:id/pages', ctrl.listAccountPages);
  router.post('/api/page-api/accounts/:id/create-app', ctrl.createApp);
  router.post('/api/page-api/accounts/:id/delete-app', ctrl.deleteApp);
  router.post('/api/page-api/accounts/:id/sync-pages', ctrl.syncPages);
  router.post('/api/page-api/accounts/:id/sync-apps', ctrl.syncApps);
  router.post('/api/page-api/accounts/:id/page-setup', ctrl.pageSetup);
  router.get('/api/page-api/sync-status', ctrl.getSyncStatus);
  router.post('/api/page-api/sync-cancel', ctrl.cancelSync);
  router.post('/api/page-api/chrome-visibility', ctrl.setChromeVisibility);
  router.post('/api/page-api/submit-password', ctrl.submitPassword);
  router.get('/api/page-api/page-tokens', ctrl.listPageTokens);
  router.get('/api/page-api/expired-pages', ctrl.listExpiredPages);
  router.post('/api/page-api/import-tokens', ctrl.importTokens);
  router.post('/api/page-api/register-input', ctrl.registerInput);
  router.post('/api/page-api/resend-sms', ctrl.resendSms);
  router.post('/api/page-api/accounts/:id/backfill', ctrl.backfillAccountPages);
  router.get('/webhook', ctrl.verifyWebhook);
  router.post('/webhook', ctrl.handleWebhook);

  return router;
}

module.exports = { createPageApiRouter };
