const WebSocket = require('ws');
const CommentLeadsService = require('../services/CommentLeadsService');
const { sendCsvAttachment } = require('../views/apiResponse.view');

function createCommentLeadsController({ db, extensionConnections, io }) {
  return {
    getConfig(req, res) {
      res.json({ success: true, configured: CommentLeadsService.isConfigured() });
    },

    list(req, res) {
      res.json({ success: true, ...CommentLeadsService.listLeads() });
    },

    async scan(req, res) {
      try {
        const result = await CommentLeadsService.scanPost(req.body?.post_url);
        res.json({ success: true, ...result });
      } catch (err) {
        res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    async fetch(req, res) {
      try {
        const result = await CommentLeadsService.fetchLeads(req.body?.post_url);
        res.json({ success: true, ...result });
      } catch (err) {
        res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    enqueue(req, res) {
      try {
        let accountId = String(req.body?.account_id || '').trim();
        if (!accountId) {
          const accountRows = db.prepare('SELECT id FROM accounts').all();
          accountId = accountRows.map((r) => String(r.id)).find((id) => {
            const ws = extensionConnections.get(id);
            return ws && ws.readyState === WebSocket.OPEN;
          }) || '';
          if (!accountId) {
            try { CommentLeadsService.debugLog('enqueue: chặn 409 — không có tài khoản nào đang chạy Chrome'); } catch (_) {}
            return res.status(409).json({ success: false, error: 'Chưa có tài khoản nào đang chạy Chrome — mở/Kết nối ít nhất 1 tài khoản rồi thử lại.' });
          }
        } else {
          const ws = extensionConnections.get(accountId);
          if (!ws || ws.readyState !== 1) {
            try { CommentLeadsService.debugLog(`enqueue: chặn 409 — Chrome của account ${accountId} chưa kết nối`); } catch (_) {}
            return res.status(409).json({ success: false, error: 'Chrome của tài khoản này chưa kết nối — mở/Kết nối tài khoản rồi thử lại.' });
          }
        }
        try { CommentLeadsService.debugLog(`enqueue: request account=${accountId} post_url=${String(req.body?.post_url || '').trim() || '(trống)'}`); } catch (_) {}
        const result = CommentLeadsService.enqueue({
          postUrl: req.body?.post_url,
          accountId,
          content: String(req.body?.content || '').trim() || CommentLeadsService.DEFAULT_MESSAGE_TEMPLATE,
          leadIds: Array.isArray(req.body?.lead_ids) ? req.body.lead_ids : null,
        });
        if (result.queued > 0) io.emit('THREAD_LIST_UPDATED', {});
        return res.json({ success: true, ...result });
      } catch (err) {
        return res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    deleteLead(req, res) {
      try {
        res.json({ success: true, ...CommentLeadsService.deleteLead(req.params?.id) });
      } catch (err) {
        res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    deletePost(req, res) {
      try {
        res.json({ success: true, ...CommentLeadsService.deletePost(req.query?.url) });
      } catch (err) {
        res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },

    exportCsv(req, res) {
      try {
        const rows = CommentLeadsService.listLeadsForExport(req.query?.url);
        const headers = ['post_url', 'author_uid', 'author_name', 'author_profile_url', 'status', 'message_content', 'error', 'created_at', 'queued_at', 'sent_at', 'replied_at'];
        sendCsvAttachment(res, 'khach-binh-luan.csv', headers, rows);
      } catch (err) {
        res.status(err.statusCode || 500).json({ success: false, error: err.message });
      }
    },
  };
}

module.exports = { createCommentLeadsController };
