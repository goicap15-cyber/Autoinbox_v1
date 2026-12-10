const { createAuthRouter } = require('./auth.routes');
const { createLicenseCloudRouter } = require('./licenseCloud.routes');
const { createUpdaterRouter } = require('./updater.routes');
const { createAccountsRouter } = require('./accounts.routes');
const { createPageApiRouter } = require('./pageApi.routes');
const { registerThreadsRoutes } = require('./threads.routes');
const { createCompanyRouter } = require('./company.routes');
const { createCommentLeadsRouter } = require('./commentLeads.routes');
const { createCrmResourcesRouter } = require('./crmResources.routes');
const { createCampaignsRouter } = require('./campaigns.routes');
const { isLoopbackAddress } = require('../utils/localDevAccess');
const LocalAttachmentStageTokenStore = require('../services/LocalAttachmentStageTokenStore');

function registerPreAuthRoutes(app, ctx) {
  app.get('/api/internal/staged-attachment/:token', (req, res) => {
    const remoteAddress = req?.socket?.remoteAddress || req?.connection?.remoteAddress || req?.ip || '';
    if (!isLoopbackAddress(remoteAddress)) {
      return res.status(403).json({ error: 'Loopback access only' });
    }
    const entry = LocalAttachmentStageTokenStore.resolveStageToken(req.params.token);
    if (!entry) {
      return res.status(404).json({ error: 'Staged attachment token expired or not found' });
    }
    res.set('Cache-Control', 'no-store');
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Content-Type', entry.mimeType);
    return res.sendFile(entry.filePath);
  });
  app.use(createAuthRouter(ctx));
}

function registerPreLicenseRoutes(app, ctx) {
  app.use(createLicenseCloudRouter(ctx));
}

function registerUpdaterRoutes(app, ctx) {
  app.use(createUpdaterRouter(ctx));
}

function registerDomainRoutes(app, ctx) {
  app.use(createAccountsRouter(ctx));
  app.use(createPageApiRouter(ctx));
  registerThreadsRoutes(app, ctx);
  app.use(createCompanyRouter(ctx));
  app.use(createCommentLeadsRouter(ctx));
  app.use(createCrmResourcesRouter(ctx));
  app.use(createCampaignsRouter(ctx));
}

module.exports = {
  registerPreAuthRoutes,
  registerPreLicenseRoutes,
  registerUpdaterRoutes,
  registerDomainRoutes,
};
