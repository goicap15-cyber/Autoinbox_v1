const express = require('express');
const { createCommentLeadsController } = require('../controllers/commentLeads.controller');

function createCommentLeadsRouter(ctx) {
  const router = express.Router();
  const ctrl = createCommentLeadsController(ctx);

  router.get('/api/comment-leads/config', ctrl.getConfig);
  router.get('/api/comment-leads', ctrl.list);
  router.post('/api/comment-leads/scan', ctrl.scan);
  router.post('/api/comment-leads/fetch', ctrl.fetch);
  router.post('/api/comment-leads/enqueue', ctrl.enqueue);
  router.delete('/api/comment-leads/leads/:id', ctrl.deleteLead);
  router.delete('/api/comment-leads/posts', ctrl.deletePost);
  router.get('/api/comment-leads/export', ctrl.exportCsv);

  return router;
}

module.exports = { createCommentLeadsRouter };
