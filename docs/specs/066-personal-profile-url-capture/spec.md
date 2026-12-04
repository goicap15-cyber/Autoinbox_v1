# Spec 066: Personal Messenger Profile URL Capture

## Requirements
1. Expand `content.js` DOM profile URL extraction for Personal Messenger to match localized profile labels (`profile`, `trang cá nhân`, `xem trang cá nhân`, `mở trang cá nhân`, `view profile`, `open profile`), `/profile.php?id=`, `/user/<uid>`, numeric `/<uid>/`, and vanity URLs on the chat header even when the right-rail panel is collapsed, while filtering system routes and `selfUid`.
2. Add on-demand `SCRAPE_PERSONAL_PROFILE_URL` handler in `content.js` (auto-opening the right info panel via the info toggle button when needed) and `REQUEST_PERSONAL_PROFILE_SCRAPE` in `background.js`.
3. Fix `UPDATE_THREAD_METADATA` in `background.js` to preserve `source_type` (default `personal_messenger`), and fix `threadActions.ws.js` SQL to overwrite empty-string `contacts.profile_url` via `COALESCE(NULLIF(TRIM(contacts.profile_url), ''), excluded.profile_url)`.
4. Add `POST /api/threads/:thread_id/fetch-profile-url` in `threads.routes.js` / `threads.controller.js`.
5. Upgrade `LeadProfileHeader.jsx` + `LeadDetailsPanel.jsx` so Personal Messenger threads without `profile_url` show an interactive "Lấy link profile" button with loading & error feedback.
