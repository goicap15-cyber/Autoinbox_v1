# Tasks: Personal Messenger Auto-Reply Upgrade

- [x] T001 Add idempotent SQLite migration for `auto_replies` extended columns (`match_mode`, `accent_insensitive`, `cooldown_hours`, `delay_seconds`, `active_from`, `active_to`) and `auto_reply_fired.fired_at`
- [x] T002 Upgrade `desktop/backend/services/AutoReplyEngine.js` with accent-insensitive + word-boundary matching, cooldown, delay with staff-override check, time window, `updateRule`, `resetRuleFired`, and `testMatch`
- [x] T003 Wire `PUT /api/auto-replies/:id`, `POST /api/auto-replies/:id/reset-fired`, and `POST /api/accounts/:id/auto-replies/test` in `crmResources.controller.js` and `crmResources.routes.js`
- [x] T004 Upgrade `desktop/frontend/components/AutoReplyModal.jsx` with direct-submit keyword UX fix, inline rule editing, cooldown/delay/schedule controls, variable chips, and Test Match simulator
- [x] T005 Add unit tests (`autoReplyEngine.test.js`), run `test:db`, `build:ui`, `build:bytecode`, and `graphify update .`
