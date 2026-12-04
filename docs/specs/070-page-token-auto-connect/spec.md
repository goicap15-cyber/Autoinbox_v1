# Spec 070: Auto-Connect Missing Fanpages to Meta App Before Token Generation

## Requirements
1. Extend `connectPagesFlow(job, page, { forceReconnect })` in `messengerWebhookFlow.js` so `forceReconnect: true` skips the `if (hasTable) return;` short-circuit and clicks "Thêm hoặc gỡ trang" / "Add or remove Pages" / "Kết nối" / "Connect" to run the OAuth page selection flow.
2. In `pageTokenSetupFlow.js`, extract `scanPageTokenTable(page, targetPageIds, timeoutMs)` and automatically call `connectPagesFlow(job, page, { forceReconnect: true })` followed by a rescan whenever any requested `pageId` is missing from the token table.
3. Fail explicitly with a clear Vietnamese error message when `okCount === 0` after token generation instead of falsely reporting `done`.
4. Display `TOKEN_EXPIRED` ("Hết hạn token") accurately in the Page Selector modal instead of showing a misleading green "Đang hoạt động" badge.
