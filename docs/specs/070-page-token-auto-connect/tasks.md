# Tasks: Auto-Connect Missing Fanpages to Meta App Before Token Generation

- [x] T001 Add `forceReconnect` option and "Thêm hoặc gỡ trang / Add or remove Pages" support to `connectPagesFlow` in `messengerWebhookFlow.js`
- [x] T002 Extract `scanPageTokenTable`, auto-connect missing pages, and throw clear error on 0 tokens in `pageTokenSetupFlow.js`
- [x] T003 Show `TOKEN_EXPIRED` badge accurately in `PageSelectorModal` / `PageListTable.jsx`
- [x] T004 Add unit tests in `desktop/tests/unit/pageTokenAutoConnect.test.js`, run static checks, builds, and `graphify update .`
