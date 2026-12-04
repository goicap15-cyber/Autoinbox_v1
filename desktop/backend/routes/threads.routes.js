const express = require('express');
const { createThreadsController } = require('../controllers/threads.controller');

function registerThreadsRoutes(app, ctx) {
  const { requireLocalCrmRequest } = ctx;
  const ctrl = createThreadsController(ctx);

  app.get('/api/threads/waiting-count', ctrl.getWaitingCount);
  app.get('/api/threads', ctrl.listThreads);
  app.put('/api/threads/:id/reminder', ctrl.setReminder);
  app.post('/api/threads/:id/reminder/complete', ctrl.completeReminder);
  app.delete('/api/threads/:id/reminder', ctrl.cancelReminder);
  app.post('/api/threads/:id/archive', ctrl.archiveThread);
  app.post('/api/threads/:id/restore', ctrl.restoreThread);
  app.post('/api/threads/:id/unread', ctrl.setThreadUnread);
  app.post('/api/threads/:id/seen', ctrl.markThreadSeen);
  app.post('/api/threads/:id/pin', ctrl.pinThread);
  app.post('/api/threads/:id/assign', ctrl.assignThread);
  app.post('/api/threads/:id/complete', ctrl.completeThread);
  app.post('/api/threads/:id/resync', ctrl.resyncThread);

  app.get(
    '/api/threads/:threadId/rich-message-capabilities',
    requireLocalCrmRequest,
    ctrl.getRichMessageCapabilities
  );
  app.post(
    '/api/threads/:threadId/outbound-attachments',
    express.raw({ type: 'multipart/form-data', limit: '105mb' }),
    ctrl.stageOutboundAttachment
  );
  app.delete(
    '/api/threads/:threadId/outbound-attachments/:attachmentId',
    ctrl.discardOutboundAttachment
  );
  app.get(
    '/api/campaign-attachments/:filename',
    requireLocalCrmRequest,
    ctrl.getCampaignAttachment
  );
  app.get(
    '/api/outbound-attachments/:attachmentId/content',
    ctrl.getOutboundAttachmentContent
  );

  app.get('/api/threads/:id/members', ctrl.getThreadMembers);
  app.post('/api/threads/:id/sync-members', ctrl.syncThreadMembers);
  app.post('/api/threads/:id/fetch-profile-url', ctrl.fetchProfileUrl);
  app.get('/api/threads/:id/messages', async (req, res) => ctrl.getThreadMessages(req, res));
  app.post('/api/threads/:id/messages/:messageId/refresh-media', async (req, res) => ctrl.refreshMessageMedia(req, res));
  app.get('/api/threads/:id/message-timestamps', ctrl.getThreadMessageTimestamps);
}

module.exports = { registerThreadsRoutes };
