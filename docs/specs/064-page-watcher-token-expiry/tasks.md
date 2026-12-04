# Tasks: PageApi Watcher Token Expiry & Backoff

- [x] T001 Add `isPermanentPageTokenError` helper and `TOKEN_EXPIRED` auto-marking in `desktop/backend/services/pageApi/pageGraphClient.js`
- [x] T002 Update `desktop/backend/services/pageApi/pageWebhookAndPoller.js` to mark `TOKEN_EXPIRED` on permanent auth errors, emit `INBOX_SOURCES_UPDATED`, and apply per-page exponential backoff on transient errors
- [x] T003 Add unit tests in `desktop/tests/unit/pageWatcherTokenExpiry.test.js`, run verification, `npm run build:bytecode`, and `graphify update .`
