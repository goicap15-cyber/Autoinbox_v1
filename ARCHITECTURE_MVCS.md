# EasyChat CRM - MVCS Architecture Blueprint

## 4 Top-Level Pillars
1. `desktop/` - PC Application (`backend/`, `frontend/`, `electron/`, `extension/` following MVCS)
2. `mobile/` - 24/7 Cloud Relay & Mobile App (`backend/`, `frontend/` following MVCS)
3. `portal/` - Web & Central Servers (`license_server/`, `site_server/`, `public/` easychat.vn)
4. `release/` - Build & Release Artifacts (`desktop/`, `mobile/` - backward-compatible hot-updates)
