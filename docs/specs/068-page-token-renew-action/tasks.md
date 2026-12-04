# Tasks: 1-Click Page Token Renew Action in Chat Composer

- [x] T001 Return `source_status`, `disabled_code`, and specific `TOKEN_EXPIRED` message in `RichMessageCapabilityService.js`
- [x] T002 Add 1-click "Lấy lại token" button with progress polling and error feedback in `AttachmentStagingBar.jsx` & `MessageComposer.jsx`
- [x] T003 Auto-refresh `rich-message-capabilities` via `crm:refresh-capabilities` event in `useSidebarThreads.js` & `useCrmSocketEvents.js`
- [x] T004 Add unit tests in `desktop/tests/unit/pageTokenRenewCapability.test.js`, run static checks, builds, and `graphify update .`
