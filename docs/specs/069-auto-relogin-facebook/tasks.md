# Tasks: Auto-Relogin Facebook in AppSetupAutomation

- [x] T001 Add DB migration `v20261204001` (`fb_login_id`, `fb_password_encrypted`, `fb_2fa_secret_encrypted`) and update `schema.sql`
- [x] T002 Create `desktop/backend/utils/totp.js` and add admin-only credential endpoints in `accounts.controller.js`, `accounts.routes.js`, `permissions.js`
- [x] T003 Upgrade `ensureLoggedInDevelopersPage` in `desktop/backend/services/appSetup/chromeRunner.js` with safe auto-relogin + 2FA + CAPTCHA/checkpoint handoff
- [x] T004 Add "Tự đăng nhập" credential editor in `desktop/frontend/components/AccountManagerModal.jsx` and `AccountCardList.jsx`
- [x] T005 Add unit tests in `desktop/tests/unit/autoRelogin.test.js`, run static checks, `test:db`, `build:ui`, `build:bytecode`, and `graphify update .`
