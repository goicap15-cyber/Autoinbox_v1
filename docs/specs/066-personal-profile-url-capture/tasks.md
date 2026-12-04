# Tasks: Personal Messenger Profile URL Capture

- [x] T001 Expand Personal Messenger DOM profile URL extraction and on-demand scrape in `desktop/extension/content.js` and `desktop/extension/background.js`
- [x] T002 Fix empty-string `profile_url` overwrite in `threadActions.ws.js` and add `POST /api/threads/:thread_id/fetch-profile-url` in `threads.controller.js` and `threads.routes.js`
- [x] T003 Upgrade `LeadDetailsPanel.jsx` and `LeadProfileHeader.jsx` with interactive "Lấy link profile" button and status feedback
- [x] T004 Add unit tests in `desktop/tests/unit/personalProfileUrlCapture.test.js`, run static checks, builds (`build:ui`, `build:bytecode`), and `graphify update .`
