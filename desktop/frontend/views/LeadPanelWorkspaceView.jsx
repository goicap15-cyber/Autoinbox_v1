import React from 'react';
import LeadDetailsPanel from '../components/LeadDetailsPanel.jsx';
import { PERMISSIONS, hasPermission } from '../utils/permissions.js';

export default function LeadPanelWorkspaceView({
  sessionUser,
  leadPanelCollapsed,
  isNarrow,
  showLeadDrawer,
  setShowLeadDrawer,
  activeContact,
  onSaveContact,
  onExportLeads,
  leadStatuses,
  onCreateLeadStatus,
  onDeleteLeadStatus,
  onSetReminder,
  onCompleteReminder,
  onCancelReminder,
  onArchiveThread,
}) {
  const exportHandler = hasPermission(sessionUser, PERMISSIONS.EXPORT_EXCEL) ? onExportLeads : null;

  return (
    <>
      {!leadPanelCollapsed && !isNarrow && (
        <LeadDetailsPanel
          contactInfo={activeContact}
          onSaveContact={onSaveContact}
          onExportLeads={exportHandler}
          leadStatuses={leadStatuses}
          onCreateLeadStatus={onCreateLeadStatus}
          onDeleteLeadStatus={onDeleteLeadStatus}
          onSetReminder={onSetReminder}
          onCompleteReminder={onCompleteReminder}
          onCancelReminder={onCancelReminder}
          onArchiveThread={onArchiveThread}
        />
      )}

      {showLeadDrawer && (
        <>
          <div className="lead-drawer-backdrop open" onClick={() => setShowLeadDrawer(false)} role="presentation" />
          <div className="lead-drawer open" role="dialog" aria-modal="true">
            <LeadDetailsPanel
              contactInfo={activeContact}
              onSaveContact={onSaveContact}
              onExportLeads={exportHandler}
              onCloseDrawer={() => setShowLeadDrawer(false)}
              leadStatuses={leadStatuses}
              onCreateLeadStatus={onCreateLeadStatus}
              onDeleteLeadStatus={onDeleteLeadStatus}
              onSetReminder={onSetReminder}
              onCompleteReminder={onCompleteReminder}
              onCancelReminder={onCancelReminder}
              onArchiveThread={onArchiveThread}
            />
          </div>
        </>
      )}
    </>
  );
}
