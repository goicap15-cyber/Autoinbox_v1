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

function registerPreAuthRoutes(app, ctx) {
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
