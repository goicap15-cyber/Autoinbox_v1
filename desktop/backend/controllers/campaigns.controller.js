const { CampaignModel } = require('../models');
const CampaignService = require('../services/CampaignService');
const CampaignResponseStatsService = require('../services/CampaignResponseStatsService');
const CampaignEventService = require('../services/CampaignEventService');
const CampaignEligibilityService = require('../services/CampaignEligibilityService');
const CampaignAttachmentService = require('../services/CampaignAttachmentService');
const { sendCampaignError } = require('../views/apiResponse.view');

function createCampaignsController({
  db,
  io,
  extensionConnections,
  campaignRunner,
  broadcastEngine,
  sendViaExtension,
}) {
  function addOperatorCampaignAudit(campaignId, eventType, payload = {}, recipientId = null) {
    const campaign = db.prepare('SELECT created_by FROM campaigns WHERE id = ?').get(campaignId);
    return CampaignModel.addAudit(
      campaignId,
      eventType,
      payload,
      recipientId,
      db,
      {
        actorUserId: campaign?.created_by || 1,
        actorType: 'operator',
      }
    );
  }

  return {
    getConfig(req, res) {
      const { testSourceIds, ...publicConfig } = CampaignService.getConfig();
      res.json({ ...publicConfig, testSourceCount: testSourceIds.length });
    },

    list(req, res) {
      res.json(CampaignModel.listCampaigns(req.query.limit));
    },

    create(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        const campaign = CampaignService.createDraft({ ...(req.body || {}), created_by: req.user.id }, db, {
          getConnection: (accountId) => extensionConnections.get(accountId),
        });
        res.status(201).json(campaign);
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    getById(req, res) {
      const campaign = CampaignModel.getCampaign(req.params.id);
      if (!campaign) return sendCampaignError(res, { code: 'CAMPAIGN_NOT_FOUND', message: 'Không tìm thấy chiến dịch.' });
      return res.json(campaign);
    },

    getResponseStats(req, res) {
      try {
        const statistics = CampaignResponseStatsService.get(req.params.id, db);
        if (!statistics) return sendCampaignError(res, { code: 'CAMPAIGN_NOT_FOUND', message: 'Không tìm thấy chiến dịch.' });
        return res.json(statistics);
      } catch (error) {
        console.error('[Campaign response stats]', error);
        return res.status(500).json({ error: { code: 'CAMPAIGN_STATS_ERROR', message: 'Không thể tải thống kê phản hồi.' } });
      }
    },

    update(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        const campaign = CampaignService.updateDraft(req.params.id, req.body || {});
        CampaignEventService.emit(io, campaign);
        res.json(campaign);
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    preview(req, res) {
      try {
        res.json(CampaignService.preview(req.params.id));
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    async uploadAttachments(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        const parsed = CampaignAttachmentService.parseMultipartBody(req.body, req.headers['content-type']);
        const config = CampaignService.getConfig();
        const files = parsed.files || [parsed.file];
        const isFolderUpload = parsed.fields.kind === 'folder_zip';
        const attachment = isFolderUpload
          ? await CampaignAttachmentService.saveFolderAsZip({
              campaignId: req.params.id,
              campaignMessageId: parsed.fields.campaign_message_id,
              archiveName: parsed.fields.archive_name || 'folder.zip',
              files: files.map((file) => ({
                relativePath: file.originalName,
                declaredMimeType: file.declaredMimeType,
                buffer: file.buffer,
              })),
            }, {
              database: db,
              fileEnabled: config.fileEnabled,
              maxBytes: config.fileEnabled ? config.maxAttachmentBytes : CampaignAttachmentService.DEFAULT_MAX_FILE_BYTES,
            })
          : CampaignAttachmentService.saveUploads({
              campaignId: req.params.id,
              campaignMessageId: parsed.fields.campaign_message_id,
              files,
            }, {
              database: db,
              imageEnabled: config.imageEnabled,
              fileEnabled: config.fileEnabled,
              maxBytes: config.fileEnabled ? config.maxAttachmentBytes : CampaignAttachmentService.DEFAULT_MAX_IMAGE_BYTES,
              allowAnyFile: config.fileEnabled,
            });
        const campaign = CampaignModel.getCampaign(req.params.id);
        CampaignEventService.emit(io, campaign);
        res.status(201).json({ attachment: Array.isArray(attachment) && attachment.length === 1 ? attachment[0] : attachment, attachments: attachment, campaign });
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    removeAttachment(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        const removed = CampaignAttachmentService.removeAttachment(req.params.id, req.params.attachmentId, { database: db });
        const campaign = CampaignModel.getCampaign(req.params.id);
        CampaignEventService.emit(io, campaign);
        res.json({ removed, campaign });
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    start(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        CampaignService.validateReadyForStart(req.params.id);
        const transitioned = CampaignModel.updateCampaignStatus(req.params.id, 'ready', 'running');
        if (!transitioned) {
          throw new CampaignService.CampaignError('CAMPAIGN_STATE_CONFLICT', 'Campaign đã được xử lý bởi yêu cầu khác.');
        }
        addOperatorCampaignAudit(req.params.id, 'started', { status: 'running' });
        campaignRunner.start(req.params.id);
        CampaignEventService.emit(io, CampaignModel.getCampaign(req.params.id));
        res.json(CampaignModel.getCampaign(req.params.id));
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    pause(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        CampaignService.assertTransition(req.params.id, 'pause');
        if (!CampaignModel.updateCampaignStatus(req.params.id, 'running', 'pausing')) {
          throw new CampaignService.CampaignError('CAMPAIGN_STATE_CONFLICT', 'Yêu cầu pause bị trùng.');
        }
        addOperatorCampaignAudit(req.params.id, 'pause_requested', { status: 'pausing' });
        CampaignEventService.emit(io, CampaignModel.getCampaign(req.params.id));
        res.json(CampaignModel.getCampaign(req.params.id));
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    resume(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        const campaign = CampaignService.assertTransition(req.params.id, 'resume');
        campaign.recipients
          .filter((recipient) => recipient.status === 'pending')
          .forEach((recipient) => {
            try {
              CampaignEligibilityService.revalidateSnapshotRecipient(recipient, db, {
                getConnection: (accountId) => extensionConnections.get(accountId),
              });
            } catch (_) {}
          });
        if (!CampaignModel.updateCampaignStatus(req.params.id, 'paused', 'running')) {
          throw new CampaignService.CampaignError('CAMPAIGN_STATE_CONFLICT', 'Yêu cầu resume bị trùng.');
        }
        addOperatorCampaignAudit(req.params.id, 'resumed', { status: 'running' });
        campaignRunner.start(req.params.id);
        CampaignEventService.emit(io, CampaignModel.getCampaign(req.params.id));
        res.json(CampaignModel.getCampaign(req.params.id));
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    cancel(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        const campaign = CampaignService.assertTransition(req.params.id, 'cancel');
        if (!CampaignModel.updateCampaignStatus(req.params.id, campaign.status, 'cancelling')) {
          throw new CampaignService.CampaignError('CAMPAIGN_STATE_CONFLICT', 'Yêu cầu cancel bị trùng.');
        }
        addOperatorCampaignAudit(req.params.id, 'cancel_requested', { status: 'cancelling' });
        campaignRunner.start(req.params.id);
        CampaignEventService.emit(io, CampaignModel.getCampaign(req.params.id));
        res.json(CampaignModel.getCampaign(req.params.id));
      } catch (error) {
        sendCampaignError(res, error);
      }
    },

    retryRecipient(req, res) {
      try {
        CampaignService.assertFeatureEnabled();
        let campaign = CampaignModel.getCampaign(req.params.id);
        if (!campaign) return sendCampaignError(res, { code: 'CAMPAIGN_NOT_FOUND', message: 'Không tìm thấy chiến dịch.' });
        if (['running', 'pausing', 'cancelling'].includes(campaign.status)) {
          return sendCampaignError(res, { code: 'CAMPAIGN_STATE_CONFLICT', message: 'Hãy tạm dừng chiến dịch trước khi retry thủ công.' });
        }
        const recipient = campaign.recipients.find((item) => item.id === req.params.recipientId);
        if (!recipient) {
          throw new CampaignService.CampaignError('INVALID_RECIPIENT', 'Recipient không thuộc campaign.');
        }
        if (recipient.status === 'sent') {
          throw new CampaignService.CampaignError('RECIPIENT_ALREADY_SENT', 'Recipient đã gửi thành công.');
        }
        if (recipient.status !== 'failed') {
          throw new CampaignService.CampaignError('CAMPAIGN_STATE_CONFLICT', 'Chỉ recipient failed mới có thể retry.');
        }
        CampaignEligibilityService.revalidateSnapshotRecipient(recipient, db, {
          getConnection: (accountId) => extensionConnections.get(accountId),
        });
        CampaignModel.retryRecipient(req.params.id, req.params.recipientId);
        campaign = CampaignModel.getCampaign(req.params.id);
        const shouldRun = ['completed_with_errors', 'failed', 'cancelled'].includes(campaign.status);
        if (shouldRun) {
          if (!CampaignModel.updateCampaignStatus(req.params.id, campaign.status, 'ready')) {
            throw new CampaignService.CampaignError('CAMPAIGN_STATE_CONFLICT', 'Retry đã được xử lý bởi yêu cầu khác.');
          }
          CampaignService.validateReadyForStart(req.params.id);
          if (!CampaignModel.updateCampaignStatus(req.params.id, 'ready', 'running')) {
            throw new CampaignService.CampaignError('CAMPAIGN_STATE_CONFLICT', 'Không thể khởi động retry.');
          }
        }
        addOperatorCampaignAudit(
          req.params.id,
          'recipient_retry_requested',
          { recipient_id: req.params.recipientId, status: shouldRun ? 'running' : campaign.status },
          req.params.recipientId
        );
        if (shouldRun) campaignRunner.start(req.params.id);
        const latest = CampaignModel.getCampaign(req.params.id);
        CampaignEventService.emit(io, latest, latest.recipients.find((item) => item.id === req.params.recipientId));
        return res.json(latest);
      } catch (error) {
        return sendCampaignError(res, error);
      }
    },

    getBroadcastQuota(req, res) {
      res.json(broadcastEngine.getDailyQuota(req.params.id));
    },

    async startBroadcast(req, res) {
      const { thread_ids, message } = req.body;
      if (!thread_ids?.length || !message) {
        return res.status(400).json({ error: 'Thiếu thread_ids hoặc message' });
      }
      try {
        const campaignId = await broadcastEngine.startCampaign({
          account_id: req.params.id,
          thread_ids,
          message,
          sendFn: sendViaExtension,
          onProgress: (progress) => io.emit('BROADCAST_PROGRESS', progress),
        });
        return res.json({ success: true, campaignId });
      } catch (err) {
        return res.status(400).json({ error: err.message });
      }
    },

    cancelBroadcast(req, res) {
      res.json(broadcastEngine.cancelCampaign(req.params.campaignId));
    },
  };
}

module.exports = { createCampaignsController };
