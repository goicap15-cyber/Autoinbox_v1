const { LeadTagModel, QuickTemplateModel } = require('../models');
const ContactService = require('../services/ContactService');
const PhoneCaptureService = require('../services/PhoneCaptureService');
const InboxSourceService = require('../services/InboxSourceService');
const LeadStatusService = require('../services/LeadStatusService');
const GlobalPhoneAutomationService = require('../services/GlobalPhoneAutomationService');
const { resolveActiveOnWindow } = require('../utils/activeOnWindow');
const { parsePageIdFromInput } = require('../utils/pageIdParser');
const { captureContactEmailIfEmpty } = require('../utils/leadExtractor');

function createCrmResourcesController({
  db,
  io,
  enterpriseAccess,
  assignmentManager,
  processManager,
  searchService,
  exportService,
  autoReplyEngine,
  aiMediator,
  serveAvatar,
}) {
  return {
    getContact(req, res) {
      if (!enterpriseAccess.canAccessThread(req.user, req.params.thread_id)) {
        return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
      }
      let contact = db.prepare('SELECT * FROM contacts WHERE thread_id=?').get(req.params.thread_id) || {};
      const threadRow = db.prepare('SELECT id, account_id, contact_name FROM threads WHERE id = ?').get(req.params.thread_id);
      // Tự quét bù tức thì (<1ms) nếu hội thoại đang mở chưa có SĐT trong contacts nhưng có tin nhắn khách chứa số
      if ((!contact.phone || !String(contact.phone).trim()) && threadRow) {
        try {
          const candidateMsgs = db.prepare(`
            SELECT id, fb_message_id, content, timestamp_ms FROM messages
            WHERE thread_id = ? AND is_outgoing = 0
              AND content IS NOT NULL AND TRIM(content) != ''
              AND (content GLOB '*[0-9０-９]*' OR LOWER(content) LIKE '%không%')
            ORDER BY COALESCE(timestamp_ms, 0) DESC, id DESC
            LIMIT 60
          `).all(req.params.thread_id);
          let newlyCaptured = false;
          for (const m of candidateMsgs) {
            const msgKey = (m.fb_message_id && String(m.fb_message_id).trim()) ? String(m.fb_message_id).trim() : `local_msg_${m.id}`;
            const { createdCaptures } = PhoneCaptureService.processIncomingMessage({
              threadId: req.params.thread_id,
              accountId: threadRow.account_id ? String(threadRow.account_id) : null,
              messageId: msgKey,
              content: m.content,
              messageTimestampMs: m.timestamp_ms,
            }, { database: db });
            if (createdCaptures && createdCaptures.length > 0) {
              newlyCaptured = true;
              try { GlobalPhoneAutomationService.applyCaptures(req.params.thread_id, createdCaptures, db); } catch (_) {}
            }
          }
          if (newlyCaptured) {
            contact = db.prepare('SELECT * FROM contacts WHERE thread_id=?').get(req.params.thread_id) || {};
            const pv = PhoneCaptureService.getContactPhoneView(req.params.thread_id, db);
            const statusPatch = GlobalPhoneAutomationService.getContactStatusPatch(req.params.thread_id, db) || {};
            if (io) {
              io.emit('CONTACT_UPDATED', {
                thread_id: req.params.thread_id,
                phone: pv.phone,
                phone_category: pv.phone_category,
                phone_category_label: pv.phone_category_label,
                phone_source: pv.phone_source,
                phone_captured_at: pv.phone_captured_at,
                ...statusPatch,
              });
            }
          }
        } catch (_) {}
      }
      // Tự quét bù tức thì (<1ms) nếu hội thoại đang mở chưa có Email trong contacts nhưng có tin nhắn khách chứa email
      if ((!contact.email || !String(contact.email).trim()) && threadRow) {
        try {
          const candidateEmailMsgs = db.prepare(`
            SELECT content FROM messages
            WHERE thread_id = ? AND is_outgoing = 0
              AND content IS NOT NULL AND content LIKE '%@_%.%'
            ORDER BY COALESCE(timestamp_ms, 0) DESC, id DESC
            LIMIT 60
          `).all(req.params.thread_id);
          for (const em of candidateEmailMsgs) {
            const emailRes = captureContactEmailIfEmpty(db, {
              threadId: req.params.thread_id,
              contactName: threadRow.contact_name,
              content: em.content,
            });
            if (emailRes.changed) {
              contact = db.prepare('SELECT * FROM contacts WHERE thread_id=?').get(req.params.thread_id) || {};
              if (io) {
                io.emit('CONTACT_UPDATED', {
                  thread_id: req.params.thread_id,
                  email: emailRes.savedEmail,
                });
              }
              break;
            }
          }
        } catch (_) {}
      }
      const isPlaceholder = (v) => {
        const n = String(v || '').trim().toLocaleLowerCase('vi-VN');
        return !n || n === 'khách hàng' || n.startsWith('khách hàng (') || n === 'customer' || n === 'người dùng facebook' || n === 'facebook user';
      };
      if (isPlaceholder(contact.name) && threadRow?.contact_name && !isPlaceholder(threadRow.contact_name)) {
        contact.name = threadRow.contact_name;
        if (contact.thread_id) {
          db.prepare('UPDATE contacts SET name = ? WHERE thread_id = ?').run(threadRow.contact_name, req.params.thread_id);
        }
      }
      const phoneView = PhoneCaptureService.getContactPhoneView(req.params.thread_id, db);
      return res.json({
        ...contact,
        phone_candidates: phoneView.phone_candidates,
        phone_capture: phoneView.phone_capture,
      });
    },

    updateContact(req, res) {
      if (!enterpriseAccess.canAccessThread(req.user, req.params.thread_id)) {
        return res.status(404).json({ error: 'Không tìm thấy hội thoại' });
      }
      let updatedContact;
      try {
        updatedContact = ContactService.update(req.params.thread_id, req.body, db);
      } catch (error) {
        if (error instanceof ContactService.PhoneCaptureNotFoundError) {
          return res.status(400).json({ error: error.message });
        }
        throw error;
      }
      const phoneView = PhoneCaptureService.getContactPhoneView(req.params.thread_id, db);
      const status = updatedContact.status_id == null ? null : db.prepare(
        'SELECT name AS status_name, color AS status_color FROM lead_statuses WHERE id = ?'
      ).get(updatedContact.status_id);
      const contact = { ...updatedContact, ...phoneView, ...(status || {}) };
      io.emit('CONTACT_UPDATED', {
        thread_id: req.params.thread_id,
        nickname: contact.nickname ?? null,
        email: contact.email ?? '',
        phone: contact.phone,
        phone_category: contact.phone_category || null,
        phone_category_label: contact.phone_category_label || null,
        tags: contact.tags,
        status_id: contact.status_id,
        status_name: contact.status_name || null,
        status_color: contact.status_color || null,
        phone_source: contact.phone_source,
        phone_captured_at: contact.phone_captured_at,
      });
      return res.json({ success: true, contact });
    },

    getActiveThreadsOnRange(req, res) {
      try {
        const range = resolveActiveOnWindow(req.query);
        if (range.error === 'MISSING_RANGE') {
          return res.status(400).json({ success: false, error: 'Thiếu khoảng ngày (from/to, YYYY-MM-DD).' });
        }
        if (range.error === 'BAD_FORMAT') {
          return res.status(400).json({ success: false, error: 'Sai định dạng ngày (YYYY-MM-DD).' });
        }
        if (range.error) {
          return res.status(400).json({ success: false, error: 'Ngày không hợp lệ.' });
        }
        const visible = assignmentManager.getThreadsByFilter(
          req.user.id, req.user.role, 'ALL', 'all', req.user.company_id, req.user.company_role, req.user.username
        );
        const visibleIds = new Set(visible.map((t) => String(t.id)));
        const conditions = [];
        const params = [];
        if (range.startMs != null) { conditions.push('timestamp_ms >= ?'); params.push(range.startMs); }
        if (range.endMs != null) { conditions.push('timestamp_ms < ?'); params.push(range.endMs); }
        const rows = db.prepare(
          `SELECT DISTINCT thread_id AS id FROM messages WHERE ${conditions.join(' AND ')}`
        ).all(...params);
        const threadIds = rows.map((r) => String(r.id)).filter((id) => visibleIds.has(id));
        return res.json({ success: true, from: range.from, to: range.to, thread_ids: threadIds });
      } catch (error) {
        console.error('[API] active-on lỗi:', error.message);
        return res.status(500).json({ success: false, error: 'Không thể lọc theo ngày.' });
      }
    },

    listInboxSources(req, res) {
      try {
        const accountIds = enterpriseAccess.listAccounts(req.user).map((account) => String(account.id));
        const sources = accountIds.length ? db.prepare(`
          SELECT id,source_type,owner_account_id,external_id,display_name,avatar_url,status,webhook_verify_token,created_at
          FROM inbox_sources WHERE owner_account_id IN (${accountIds.map(() => '?').join(',')}) ORDER BY created_at ASC
        `).all(...accountIds) : [];
        res.json(sources);
      } catch (error) {
        console.error('[InboxSource] Fetch failed:', error);
        res.status(500).json({ error: error.message || 'Không thể lấy danh sách nguồn hội thoại' });
      }
    },

    connectPageSource(req, res) {
      try {
        const raw = String(req.body?.page_access_token || '').trim();
        const requestedOwnerAccountId = req.body?.owner_account_id || null;
        const ownerAccountId = requestedOwnerAccountId && enterpriseAccess.canAccessAccount(req.user, requestedOwnerAccountId)
          ? String(requestedOwnerAccountId)
          : null;
        if (!raw) return res.status(400).json({ error: 'Thiếu Link Page hoặc ID Page' });

        const pageId = parsePageIdFromInput(raw);
        if (!pageId) {
          return res.status(400).json({ error: 'Không nhận diện được ID Page. Dùng ID số hoặc link dạng facebook.com/profile.php?id=...' });
        }
        if (!ownerAccountId) {
          return res.status(403).json({ error: 'Tài khoản Facebook sở hữu Page không hợp lệ hoặc bạn không có quyền truy cập.' });
        }
        const source = InboxSourceService.ensurePageSource({ pageId, accountId: ownerAccountId, pageName: null }, db);
        if (source && source.status !== 'ACTIVE') {
          InboxSourceService.updateSourceStatus(source.id, 'ACTIVE');
          source.status = 'ACTIVE';
        }
        processManager.openPageInboxInAccountChrome(ownerAccountId, pageId).catch((launchError) => {
          console.warn(`[InboxSource] Không thể mở Business Suite cho Page ${pageId}:`, launchError.message);
        });
        io.emit('INBOX_SOURCE_ADDED', { id: source.id, source_type: 'page_messenger', display_name: source.display_name });
        return res.json(source);
      } catch (error) {
        console.error('[InboxSource] Kết nối Page thủ công thất bại:', error);
        return res.status(500).json({ error: error.message || 'Không thể kết nối Page' });
      }
    },

    disconnectSource(req, res) {
      try {
        const source = db.prepare('SELECT id, owner_account_id FROM inbox_sources WHERE id = ?').get(String(req.params.id));
        if (!source) return res.status(404).json({ success: false, error: 'Không tìm thấy nguồn hội thoại.' });
        if (source.owner_account_id && !enterpriseAccess.canAccessAccount(req.user, source.owner_account_id)) {
          return res.status(403).json({ success: false, error: 'Bạn không có quyền ngắt nguồn này.' });
        }
        InboxSourceService.removeSource(source.id);
        return res.json({ success: true, id: source.id, status: 'DISCONNECTED' });
      } catch (error) {
        console.error('[InboxSource] Ngắt nguồn thất bại:', error);
        return res.status(500).json({ error: error.message || 'Không thể ngắt nguồn' });
      }
    },

    listLeadTags(req, res) {
      try {
        res.json(LeadTagModel.listAll(db));
      } catch (error) {
        res.status(500).json({ error: 'Không thể tải danh sách nhãn.' });
      }
    },

    saveLeadTag(req, res) {
      try {
        const name = String(req.body?.name || '').trim().slice(0, 50);
        const isHex = (s) => /^#[0-9a-fA-F]{6}$/.test(String(s || ''));
        const color = isHex(req.body?.color) ? req.body.color : '#6366F1';
        const textColor = isHex(req.body?.text_color) ? req.body.text_color : '#FFFFFF';
        if (!name) return res.status(400).json({ error: 'Tên nhãn không được để trống.' });
        const saved = LeadTagModel.upsertByName({ name, color, textColor }, db);
        if (io) {
          io.emit('LEAD_TAGS_UPDATED', { tag: saved });
        }
        return res.json(saved);
      } catch (error) {
        return res.status(500).json({ error: 'Không thể lưu nhãn.' });
      }
    },

    deleteLeadTag(req, res) {
      try {
        const result = LeadTagModel.deleteById(req.params.id, db);
        if (!result || !result.deleted) {
          return res.status(404).json({ error: 'Nhãn không tồn tại.' });
        }
        if (io) {
          io.emit('LEAD_TAGS_UPDATED', { deleted_id: Number(req.params.id), deleted_name: result.name });
          io.emit('THREAD_LIST_UPDATED', {
            reason: 'lead_tag_deleted',
            tag_name: result.name,
            affected_contacts: result.affectedContacts,
          });
        }
        res.json({
          success: true,
          deleted_name: result.name,
          affected_contacts: result.affectedContacts,
        });
      } catch (error) {
        res.status(500).json({ error: 'Không thể xóa nhãn.' });
      }
    },

    listLeadStatuses(req, res) {
      res.json(db.prepare('SELECT id, name, color FROM lead_statuses ORDER BY id ASC').all());
    },

    createLeadStatus(req, res) {
      try {
        return res.json(LeadStatusService.create(req.body, db));
      } catch (error) {
        if (error instanceof LeadStatusService.LeadStatusValidationError) {
          return res.status(400).json({ error: error.message });
        }
        console.error('[LeadStatus] Create failed:', error);
        return res.status(500).json({ error: 'Không thể tạo trạng thái mới.' });
      }
    },

    deleteLeadStatus(req, res) {
      const id = Number(req.params.id);
      if (!Number.isInteger(id)) return res.status(400).json({ error: 'id không hợp lệ' });
      const txn = db.transaction(() => {
        const { changes: unassignedCount } = db.prepare('UPDATE contacts SET status_id = NULL WHERE status_id = ?').run(id);
        db.prepare('DELETE FROM lead_statuses WHERE id = ?').run(id);
        return unassignedCount;
      });
      const unassignedCount = txn();
      return res.json({ success: true, unassigned_count: unassignedCount });
    },

    listQuickTemplates(req, res) {
      try {
        res.json(QuickTemplateModel.listAll(db));
      } catch (error) {
        console.error('[QuickTemplates] Get all failed:', error);
        res.status(500).json({ error: 'Không thể lấy danh sách mẫu câu.' });
      }
    },

    createQuickTemplate(req, res) {
      try {
        const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
        const title = typeof req.body?.title === 'string' ? req.body.title.trim() : null;
        if (!content) {
          return res.status(400).json({ error: 'Nội dung mẫu câu không được để trống.' });
        }
        if (content.length > 2000) {
          return res.status(400).json({ error: 'Nội dung mẫu câu không được vượt quá 2000 ký tự.' });
        }
        if (QuickTemplateModel.hasDuplicateContent(content, db)) {
          return res.status(400).json({ error: 'Mẫu câu này đã tồn tại trong danh sách.' });
        }
        const created = QuickTemplateModel.create({ title, content }, db);
        return res.json({ success: true, template: created });
      } catch (error) {
        console.error('[QuickTemplates] Create failed:', error);
        return res.status(500).json({ error: 'Không thể tạo mẫu câu mới.' });
      }
    },

    deleteQuickTemplate(req, res) {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) {
          return res.status(400).json({ error: 'id mẫu câu không hợp lệ' });
        }
        const result = QuickTemplateModel.deleteById(id, db);
        if (result.changes === 0) {
          return res.status(404).json({ error: 'Không tìm thấy mẫu câu để xóa.' });
        }
        return res.json({ success: true, deleted: true });
      } catch (error) {
        console.error('[QuickTemplates] Delete failed:', error);
        return res.status(500).json({ error: 'Không thể xóa mẫu câu.' });
      }
    },

    serveAvatar(req, res) {
      return serveAvatar(req, res);
    },

    searchMessages(req, res) {
      const { q, limit } = req.query;
      if (!q) return res.status(400).json({ error: 'Thiếu query q' });
      return res.json(searchService.searchMessages(q, Number(limit) || 50));
    },

    listLeads(req, res) {
      res.json(searchService.getCapturedLeads());
    },

    async exportLeadsExcel(req, res) {
      try {
        res.download(await exportService.exportLeadsToExcel());
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    exportLeadsCsv(req, res) {
      try {
        res.download(exportService.exportLeadsToCSV());
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    listAutoReplies(req, res) {
      try {
        res.json(autoReplyEngine.getRules(req.params.id));
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    createAutoReply(req, res) {
      try {
        const {
          keywords,
          trigger_keyword,
          response_template,
          match_mode,
          accent_insensitive,
          cooldown_hours,
          delay_seconds,
          active_from,
          active_to,
        } = req.body;
        const result = autoReplyEngine.createRule({
          account_id: req.params.id,
          keywords,
          trigger_keyword,
          response_template,
          match_mode,
          accent_insensitive,
          cooldown_hours,
          delay_seconds,
          active_from,
          active_to,
        });
        if (!result.success) return res.status(400).json({ error: result.error });
        return res.json(result);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    updateAutoReply(req, res) {
      try {
        const result = autoReplyEngine.updateRule(Number(req.params.id), req.body || {});
        if (!result.success) return res.status(400).json({ error: result.error });
        return res.json(result);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    resetAutoReplyFired(req, res) {
      try {
        return res.json(autoReplyEngine.resetRuleFired(Number(req.params.id)));
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    testAutoReplyMatch(req, res) {
      try {
        const { text, contact_name } = req.body || {};
        return res.json(autoReplyEngine.testMatch(req.params.id, text, { contact_name }));
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    toggleAutoReply(req, res) {
      try {
        res.json(autoReplyEngine.toggleRule(Number(req.params.id), req.body.is_active));
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    deleteAutoReply(req, res) {
      try {
        res.json(autoReplyEngine.deleteRule(Number(req.params.id)));
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    addAutoReplyKeyword(req, res) {
      try {
        const result = autoReplyEngine.addKeyword(Number(req.params.id), req.body.keyword);
        if (!result.success) return res.status(400).json({ error: result.error });
        return res.json(result);
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    toggleAutoReplyKeyword(req, res) {
      try {
        res.json(autoReplyEngine.toggleKeyword(Number(req.params.id), req.body.is_active));
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    deleteAutoReplyKeyword(req, res) {
      try {
        res.json(autoReplyEngine.deleteKeyword(Number(req.params.id)));
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    getPhoneAutomation(req, res) {
      res.json(GlobalPhoneAutomationService.get(db));
    },

    updatePhoneAutomation(req, res) {
      try {
        const settings = GlobalPhoneAutomationService.update(req.body || {}, db);
        io.emit('PHONE_AUTOMATION_SETTINGS_UPDATED', settings);
        res.json(settings);
      } catch (error) {
        res.status(400).json({ error: error.message, code: error.code || 'PHONE_AUTOMATION_ERROR' });
      }
    },

    getPerformanceMode(req, res) {
      try {
        const { getActivePerformanceProfile } = require('../runtime/performanceProfile');
        res.json({ success: true, ...getActivePerformanceProfile(db) });
      } catch (err) {
        res.status(500).json({ error: err.message });
      }
    },

    updatePerformanceMode(req, res) {
      try {
        const { VALID_MODES, setPerformanceMode } = require('../runtime/performanceProfile');
        const requested = String(req.body?.mode || '').trim().toLowerCase();
        if (!VALID_MODES.has(requested)) {
          return res.status(400).json({ error: 'Chế độ hiệu năng không hợp lệ (auto | low | balanced | high).' });
        }
        const profile = setPerformanceMode(requested, db);
        const scheduler = require('../services/InboxSyncScheduler');
        if (scheduler && typeof scheduler.applyPerformanceProfile === 'function') {
          scheduler.applyPerformanceProfile(profile);
        }
        io?.emit?.('PERFORMANCE_MODE_UPDATED', profile);
        return res.json({ success: true, ...profile });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    getRotationPoolSettings(req, res) {
      try {
        const accountRotationPool = require('../runtime/accountRotationPool');
        return res.json({ success: true, ...accountRotationPool.getStatusSnapshot(db) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    updateRotationPoolSettings(req, res) {
      try {
        const accountRotationPool = require('../runtime/accountRotationPool');
        const body = req.body || {};
        const patch = {};
        if (body.enabled !== undefined) patch.enabled = Boolean(body.enabled);
        if (body.maxActiveChromes !== undefined) patch.maxActiveChromes = body.maxActiveChromes;
        if (body.sliceDurationMs !== undefined) patch.sliceDurationMs = body.sliceDurationMs;
        if (Array.isArray(body.pinnedAccountIds)) patch.pinnedAccountIds = body.pinnedAccountIds;
        accountRotationPool.saveConfig(patch, db);
        return res.json({ success: true, ...accountRotationPool.getStatusSnapshot(db) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    wakeRotationAccount(req, res) {
      try {
        const accountRotationPool = require('../runtime/accountRotationPool');
        const accountId = String(req.params.accountId || '').trim();
        if (!accountId) return res.status(400).json({ error: 'Thiếu accountId.' });
        const woke = accountRotationPool.pinTemporarily(accountId);
        return res.json({ success: true, woke, ...accountRotationPool.getStatusSnapshot(db) });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    },

    getAiConfig(req, res) {
      const config = aiMediator.getConfig(req.params.id);
      if (config?.api_key) config.api_key = config.api_key.slice(0, 8) + '***';
      res.json(config || {});
    },

    upsertAiConfig(req, res) {
      res.json(aiMediator.upsertConfig({ account_id: req.params.id, ...req.body }));
    },

    toggleAiConfig(req, res) {
      res.json(aiMediator.toggleAI(req.params.id, req.body.is_active));
    },

    pauseThreadAi(req, res) {
      res.json(aiMediator.pauseForThread(req.params.id));
    },

    resumeThreadAi(req, res) {
      res.json(aiMediator.resumeForThread(req.params.id));
    },

    async checkOllamaHealth(req, res) {
      const isOnline = await aiMediator.checkOllamaHealth();
      res.json({ online: isOnline });
    },
  };
}

module.exports = { createCrmResourcesController };
