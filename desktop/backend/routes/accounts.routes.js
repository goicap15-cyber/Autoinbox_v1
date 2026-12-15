const express = require('express');
const { createAccountsController } = require('../controllers/accounts.controller');

function createAccountsRouter(ctx) {
  const router = express.Router();
  const ctrl = createAccountsController(ctx);

  router.get('/api/accounts', ctrl.listAccounts);
  router.post('/api/accounts/new-session', ctrl.startNewSession);
  router.post('/api/accounts/import-session', ctrl.importSession);
  router.get('/api/accounts/vietseeding/config', ctrl.getVietSeedingConfig);
  router.post('/api/accounts/vietseeding/config', ctrl.saveVietSeedingConfig);
  router.get('/api/accounts/vietseeding/import-status', ctrl.getVietSeedingImportStatus);
  router.post('/api/accounts/vietseeding/list-accounts', ctrl.listVietSeedingAccounts);
  router.post('/api/accounts/vietseeding/import', ctrl.startVietSeedingImport);
  router.post('/api/accounts/:id/start', ctrl.startAccount);
  router.post('/api/accounts/:id/refresh-cookie', ctrl.refreshAccountCookie);
  router.post('/api/accounts/:id/stop', ctrl.stopAccount);
  router.post('/api/accounts/:id/open', ctrl.openAccountWindow);
  router.post('/api/accounts/:id/background', ctrl.backgroundAccountWindow);
  router.put('/api/accounts/:id/login-credentials', ctrl.saveLoginCredentials);
  router.delete('/api/accounts/:id/login-credentials', ctrl.clearLoginCredentials);
  router.put('/api/accounts/:id/messenger-pin', ctrl.saveMessengerPin);
  router.delete('/api/accounts/:id/messenger-pin', ctrl.clearMessengerPin);
  router.delete('/api/accounts/:id', ctrl.deleteAccount);
  router.post('/api/extension/reload', ctrl.reloadExtensions);
  router.get('/api/facebook-setup/:pendingKey/status', ctrl.getFacebookSetupStatus);

  return router;
}

module.exports = { createAccountsRouter };
