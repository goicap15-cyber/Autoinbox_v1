const express = require('express');
const { createUpdaterController } = require('../controllers/updater.controller');

function createUpdaterRouter(ctx) {
  const router = express.Router();
  const ctrl = createUpdaterController(ctx);

  router.get('/api/app-update/status', ctrl.getStatus);
  router.post('/api/app-update/check', ctrl.check);
  router.post('/api/app-update/apply', ctrl.apply);
  router.post('/api/app-update/config', ctrl.saveConfig);

  return router;
}

module.exports = { createUpdaterRouter };
