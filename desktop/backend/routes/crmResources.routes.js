const express = require('express');
const { createCrmResourcesController } = require('../controllers/crmResources.controller');

function createCrmResourcesRouter(ctx) {
  const router = express.Router();
  const ctrl = createCrmResourcesController(ctx);
  const { requireCompanyAdmin } = ctx;

  router.get('/api/contacts/:thread_id', ctrl.getContact);
  router.put('/api/contacts/:thread_id', ctrl.updateContact);
  router.get('/api/threads/active-on', ctrl.getActiveThreadsOnRange);

  router.get('/api/inbox-sources', ctrl.listInboxSources);
  router.post('/api/inbox-sources/page', ctrl.connectPageSource);
  router.delete('/api/inbox-sources/:id', requireCompanyAdmin, ctrl.disconnectSource);

  router.get('/api/lead-tags', ctrl.listLeadTags);
  router.post('/api/lead-tags', ctrl.saveLeadTag);
  router.delete('/api/lead-tags/:id', ctrl.deleteLeadTag);

  router.get('/api/lead-statuses', ctrl.listLeadStatuses);
  router.post('/api/lead-statuses', ctrl.createLeadStatus);
  router.delete('/api/lead-statuses/:id', ctrl.deleteLeadStatus);

  router.get('/api/quick-templates', ctrl.listQuickTemplates);
  router.post('/api/quick-templates', ctrl.createQuickTemplate);
  router.delete('/api/quick-templates/:id', ctrl.deleteQuickTemplate);

  router.get('/api/avatars/:filename', ctrl.serveAvatar);
  router.get('/api/search', ctrl.searchMessages);
  router.get('/api/leads', ctrl.listLeads);
  router.post('/api/leads/export/excel', ctrl.exportLeadsExcel);
  router.post('/api/leads/export/csv', ctrl.exportLeadsCsv);

  router.get('/api/accounts/:id/auto-replies', ctrl.listAutoReplies);
  router.post('/api/accounts/:id/auto-replies', ctrl.createAutoReply);
  router.post('/api/accounts/:id/auto-replies/test', ctrl.testAutoReplyMatch);
  router.put('/api/auto-replies/:id', ctrl.updateAutoReply);
  router.post('/api/auto-replies/:id/reset-fired', ctrl.resetAutoReplyFired);
  router.patch('/api/auto-replies/:id/toggle', ctrl.toggleAutoReply);
  router.delete('/api/auto-replies/:id', ctrl.deleteAutoReply);
  router.post('/api/auto-replies/:id/keywords', ctrl.addAutoReplyKeyword);
  router.patch('/api/auto-replies/keywords/:id/toggle', ctrl.toggleAutoReplyKeyword);
  router.delete('/api/auto-replies/keywords/:id', ctrl.deleteAutoReplyKeyword);

  router.get('/api/settings/phone-automation', ctrl.getPhoneAutomation);
  router.put('/api/settings/phone-automation', ctrl.updatePhoneAutomation);
  router.get('/api/settings/performance-mode', ctrl.getPerformanceMode);
  router.put('/api/settings/performance-mode', ctrl.updatePerformanceMode);
  router.get('/api/settings/rotation-pool', ctrl.getRotationPoolSettings);
  router.put('/api/settings/rotation-pool', ctrl.updateRotationPoolSettings);
  router.post('/api/settings/rotation-pool/wake/:accountId', ctrl.wakeRotationAccount);

  router.get('/api/accounts/:id/ai-config', ctrl.getAiConfig);
  router.put('/api/accounts/:id/ai-config', ctrl.upsertAiConfig);
  router.patch('/api/accounts/:id/ai-config/toggle', ctrl.toggleAiConfig);
  router.post('/api/threads/:id/ai/pause', ctrl.pauseThreadAi);
  router.post('/api/threads/:id/ai/resume', ctrl.resumeThreadAi);
  router.get('/api/ollama/health', ctrl.checkOllamaHealth);

  return router;
}

module.exports = { createCrmResourcesRouter };
