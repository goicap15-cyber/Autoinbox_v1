import React from 'react';
import SearchOverlay from '../components/SearchOverlay.jsx';
import AccountManagerModal from '../components/AccountManagerModal.jsx';
import AutoReplyModal from '../components/AutoReplyModal.jsx';
import CampaignCreateModal from '../components/CampaignCreateModal.jsx';
import CampaignDetail from '../components/CampaignDetail.jsx';
import AiConfigModal from '../components/AiConfigModal.jsx';
import PhoneAutomationSettingsModal from '../components/PhoneAutomationSettingsModal.jsx';
import PaymentModal from '../components/PaymentModal.jsx';
import LicenseManagerModal from '../components/LicenseManagerModal.jsx';
import AppUpdateModal from '../components/AppUpdateModal.jsx';
import IncomingCallModal from '../components/IncomingCallModal.jsx';
import ExpiredPageTokensModal from '../components/ExpiredPageTokensModal.jsx';
import PageSelectorModal from '../components/PageSelectorModal.jsx';
import { PERMISSIONS, hasPermission } from '../utils/permissions.js';

export default function AppModalsView({
  activeModal,
  setActiveModal,
  sessionUser,
  socket,
  setActiveThreadId,
  loadAccounts,
  loadInboxSources,
  loadThreads,
  requestedFacebookSyncRef,
  setAccountSyncing,
  selectedCampaignThreads,
  startCampaignSelection,
  handleCampaignCreated,
  openCampaign,
  leadStatuses,
  activeCampaignId,
  setActiveCampaignId,
  campaignRefreshVersion,
  checkLicenseStatus,
  licenseStatus,
  appUpdateStatus,
  setAppUpdateStatus,
  updateBannerDismissedVersion,
  setUpdateBannerDismissedVersion,
  incomingCallInfo,
  setIncomingCallInfo,
  onAnswerIncomingCall,
  accounts = [],
  inboxSources = [],
  expiredPagesAlertList = [],
  showExpiredPagesModal = false,
  onDismissExpiredPagesModal,
  quickPageSelectorAccount = null,
  setQuickPageSelectorAccount,
  onRefreshExpiredPagesCheck,
}) {
  return (
    <>
      {activeModal === 'search' && hasPermission(sessionUser, PERMISSIONS.SEARCH_USE) && (
        <SearchOverlay
          onClose={() => setActiveModal(null)}
          onSelectThread={(tid) => { setActiveThreadId(tid); setActiveModal(null); }}
        />
      )}
      {activeModal === 'accounts' && (
        <AccountManagerModal
          sessionUser={sessionUser}
          socket={socket}
          initialAccounts={accounts}
          initialInboxSources={inboxSources}
          onClose={() => { setActiveModal(null); loadAccounts(); loadInboxSources(); }}
          onSourcesChanged={() => { loadInboxSources(); loadThreads(); }}
          onFacebookSyncStart={(accountId, started) => {
            if (!started) {
              if (String(requestedFacebookSyncRef.current || '') === String(accountId)) {
                requestedFacebookSyncRef.current = null;
              }
              setAccountSyncing(null);
              return;
            }
            requestedFacebookSyncRef.current = String(accountId);
            setAccountSyncing({ accountId: String(accountId), tabCount: null });
          }}
        />
      )}
      {activeModal === 'autoReply' && hasPermission(sessionUser, PERMISSIONS.AUTOMATION_CONFIG) && (
        <AutoReplyModal
          initialAccounts={accounts}
          onClose={() => setActiveModal(null)}
        />
      )}
      {activeModal === 'campaigns' && hasPermission(sessionUser, PERMISSIONS.CAMPAIGNS_MANAGE) && (
        <CampaignCreateModal
          selectedThreads={selectedCampaignThreads}
          onClose={() => setActiveModal(null)}
          onStartSelection={startCampaignSelection}
          onCreated={handleCampaignCreated}
          onOpenCampaign={openCampaign}
          leadStatuses={leadStatuses}
        />
      )}
      {activeModal === 'campaignDetail' && activeCampaignId && hasPermission(sessionUser, PERMISSIONS.CAMPAIGNS_MANAGE) && (
        <CampaignDetail
          campaignId={activeCampaignId}
          refreshVersion={campaignRefreshVersion}
          leadStatuses={leadStatuses}
          socket={socket}
          onClose={() => { setActiveModal(null); setActiveCampaignId(null); }}
          onBackToList={() => { setActiveModal('campaigns'); setActiveCampaignId(null); }}
        />
      )}
      {activeModal === 'aiConfig' && hasPermission(sessionUser, PERMISSIONS.AUTOMATION_CONFIG) && (
        <AiConfigModal onClose={() => setActiveModal(null)} />
      )}
      {activeModal === 'phoneAutomation' && hasPermission(sessionUser, PERMISSIONS.AUTOMATION_CONFIG) && (
        <PhoneAutomationSettingsModal leadStatuses={leadStatuses} onClose={() => setActiveModal(null)} />
      )}
      {activeModal === 'payment' && (
        <PaymentModal
          isOpen={true}
          onClose={() => setActiveModal(null)}
          onActivated={checkLicenseStatus}
          existingLicense={licenseStatus?.isLicensed ? licenseStatus : null}
        />
      )}
      {activeModal === 'license' && (
        <LicenseManagerModal
          isOpen={true}
          onClose={() => setActiveModal(null)}
          onOpenPayment={() => setActiveModal('payment')}
        />
      )}
      {(activeModal === 'appUpdate' ||
        ['downloading', 'applying', 'restarting'].includes(appUpdateStatus?.state) ||
        (appUpdateStatus?.updateAvailable && updateBannerDismissedVersion !== appUpdateStatus?.latestVersion)) && (
        <AppUpdateModal
          isOpen={true}
          onClose={() => {
            if (activeModal === 'appUpdate') setActiveModal(null);
            if (appUpdateStatus?.latestVersion) {
              setUpdateBannerDismissedVersion(appUpdateStatus.latestVersion);
            }
          }}
          updateStatus={appUpdateStatus}
          onStatusChange={setAppUpdateStatus}
        />
      )}
      <IncomingCallModal
        callInfo={incomingCallInfo}
        onClose={() => setIncomingCallInfo(null)}
        onSelectThread={(tid) => setActiveThreadId(tid)}
        onAnswerCall={onAnswerIncomingCall}
      />
      {showExpiredPagesModal && expiredPagesAlertList.length > 0 && !quickPageSelectorAccount && activeModal !== 'accounts' && (
        <ExpiredPageTokensModal
          expiredPages={expiredPagesAlertList}
          accounts={accounts}
          onClose={onDismissExpiredPagesModal}
          onOpenAccountManager={() => {
            onDismissExpiredPagesModal?.();
            setActiveModal('accounts');
          }}
          onOpenPageSelectorForAccount={(acc) => {
            onDismissExpiredPagesModal?.();
            setQuickPageSelectorAccount?.(acc);
          }}
        />
      )}
      {quickPageSelectorAccount && (
        <PageSelectorModal
          account={quickPageSelectorAccount}
          socket={socket}
          onSourcesChanged={() => {
            loadInboxSources();
            loadThreads();
            onRefreshExpiredPagesCheck?.();
          }}
          onClose={() => {
            setQuickPageSelectorAccount?.(null);
            loadInboxSources();
            loadAccounts();
            loadThreads();
            onRefreshExpiredPagesCheck?.();
          }}
        />
      )}
    </>
  );
}
