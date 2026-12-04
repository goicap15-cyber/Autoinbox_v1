# Spec 069: Auto-Relogin Facebook in AppSetupAutomation

## Requirements
1. Idempotent SQLite migration `v20261204001` adds `fb_login_id`, `fb_password_encrypted`, and `fb_2fa_secret_encrypted` to `accounts` (encrypted with AES-256-GCM via `tokenEncryption.js`).
2. `desktop/backend/utils/totp.js` generates RFC 6238 6-digit TOTP codes from Base32 secrets using built-in Node `crypto`.
3. Admin-only endpoints `PUT /api/accounts/:id/login-credentials` and `DELETE /api/accounts/:id/login-credentials` manage encrypted credentials; `GET /api/accounts` exposes only `fb_login_id`, `has_saved_password`, `has_saved_2fa` (never raw secrets).
4. `ensureLoggedInDevelopersPage` in `chromeRunner.js` handles Facebook's quick-login ("Tiếp tục" / "Dùng trang cá nhân khác"), fills saved email/UID + password, enters 6-digit TOTP if 2FA is requested, and immediately pauses + shows Chrome for manual completion on wrong password, CAPTCHA, or checkpoint.
5. `AccountManagerModal.jsx` provides a compact "Tự đăng nhập" editor on each account card to save/clear login credentials.
