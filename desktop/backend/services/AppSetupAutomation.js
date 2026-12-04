const chromeRunner = require('./appSetup/chromeRunner');
const developerRegistration = require('./appSetup/developerRegistration');
const pageTokenSetupFlow = require('./appSetup/pageTokenSetupFlow');
const appLifecycleFlows = require('./appSetup/appLifecycleFlows');

module.exports = {
  configurePageSetupAutomation: chromeRunner.configurePageSetupAutomation,
  startPageSync: appLifecycleFlows.startPageSync,
  startAppCreation: appLifecycleFlows.startAppCreation,
  startDeleteApp: appLifecycleFlows.startDeleteApp,
  startPageSetup: pageTokenSetupFlow.startPageSetup,
  startAppsScan: appLifecycleFlows.startAppsScan,
  getJob: chromeRunner.getJob,
  getActive: chromeRunner.getActive,
  cancelSync: chromeRunner.cancelSync,
  submitPassword: chromeRunner.submitPassword,
  resumeSync: appLifecycleFlows.resumeSync,
  resolveRegisterInput: chromeRunner.resolveRegisterInput,
  resendRegisterSms: developerRegistration.resendRegisterSms,
  setAutomationChromeVisible: chromeRunner.setAutomationChromeVisible,
};
