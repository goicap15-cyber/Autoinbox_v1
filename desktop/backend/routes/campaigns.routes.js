const express = require('express');
const { createCampaignsController } = require('../controllers/campaigns.controller');

function createCampaignsRouter(ctx) {
  const router = express.Router();
  const ctrl = createCampaignsController(ctx);

  router.get('/api/campaigns/config', ctrl.getConfig);
  router.get('/api/campaigns', ctrl.list);
  router.post('/api/campaigns', ctrl.create);
  router.get('/api/campaigns/:id', ctrl.getById);
  router.get('/api/campaigns/:id/response-stats', ctrl.getResponseStats);
  router.patch('/api/campaigns/:id', ctrl.update);
  router.post('/api/campaigns/:id/preview', ctrl.preview);
  router.post('/api/campaigns/:id/attachments', express.raw({ type: 'multipart/form-data', limit: '50mb' }), ctrl.uploadAttachments);
  router.delete('/api/campaigns/:id/attachments/:attachmentId', ctrl.removeAttachment);
  router.post('/api/campaigns/:id/start', ctrl.start);
  router.post('/api/campaigns/:id/pause', ctrl.pause);
  router.post('/api/campaigns/:id/resume', ctrl.resume);
  router.post('/api/campaigns/:id/cancel', ctrl.cancel);
  router.post('/api/campaigns/:id/recipients/:recipientId/retry', ctrl.retryRecipient);

  router.get('/api/accounts/:id/broadcast/quota', ctrl.getBroadcastQuota);
  router.post('/api/accounts/:id/broadcast', ctrl.startBroadcast);
  router.post('/api/broadcast/:campaignId/cancel', ctrl.cancelBroadcast);

  return router;
}

module.exports = { createCampaignsRouter };
