# EasyChat CRM — 4-Pillar MVCS Architecture

## Overview

The monorepo is organized into **4 top-level pillars**:

```text
├── desktop/                     # 1. PC Desktop Application (Electron + Express + React + Chrome Extension)
│   ├── backend/                 #    Node/Express/SQLite backend (MVCS)
│   │   ├── models/              #    Domain & schema models (database/, repositories/)
│   │   ├── views/               #    Response formatters & serializers
│   │   ├── controllers/         #    HTTP/WebSocket request handlers
│   │   ├── services/            #    Core business logic, AI, Campaigns, Sync, Updater
│   │   ├── middlewares/         #    Auth, License & RBAC permission guards
│   │   ├── routes/              #    Express route definitions
│   │   ├── connectors/          #    External AI/API connectors
│   │   ├── utils/               #    Shared backend helpers
│   │   ├── index.js             #    Process entry point
│   │   └── server.js            #    Express + Socket.IO + WebSocket server
│   ├── frontend/                #    React 19 + Tailwind CSS v4 UI (MVCS)
│   │   ├── models/              #    Client state & view models
│   │   ├── views/               #    Screens & UI presentation
│   │   ├── controllers/         #    UI state/socket controllers (hooks/)
│   │   ├── services/            #    API & IPC client services
│   │   ├── components/          #    Reusable UI components & modals
│   │   ├── public/              #    Static assets for desktop UI
│   │   └── App.jsx              #    Root application component
│   ├── electron/                #    Electron main process (electron.js, preload.js)
│   └── extension/               #    Bundled Chrome Extension (Messenger & Business Suite DOM/WS)
│
├── mobile/                      # 2. 24/7 Cloud Relay & Mobile App (PWA + Android)
│   ├── backend/                 #    Express + MySQL + Graph API poller (MVCS)
│   │   ├── models/              #    config.js, db.js
│   │   ├── views/               #    response.view.js
│   │   ├── controllers/         #    auth, mobile, threads, templates controllers
│   │   ├── services/            #    auth, bus, graph, poll, send, socket services
│   │   ├── middlewares/         #    auth.middleware.js
│   │   ├── routes/              #    Express route modules
│   │   ├── app.js               #    Express application
│   │   └── server.js            #    HTTP + Socket.IO entry point
│   └── frontend/                #    Mobile PWA + Capacitor Android project (MVCS)
│       ├── models/              #    threadFilters.model.js
│       ├── views/               #    screens/ & components/
│       ├── controllers/         #    useMobileSocket.js
│       ├── services/            #    api.js, pushManager.js
│       ├── utils/               #    pageColor.js, time.js
│       └── android/             #    Native Android Gradle project
│
├── portal/                      # 3. Central Web & Licensing Servers
│   ├── license_server/          #    Central license, OTP & multi-machine RBAC server
│   ├── site_server/             #    Marketing & support admin server (port 3005)
│   └── public/                  #    easychat.vn static website
│
└── release/                     # 4. Build Outputs & Backward-Compatible Hot-Updates
    ├── desktop/
    │   ├── win-unpacked/        #    Unpacked Windows build (electron-builder output)
    │   ├── installers/          #    Setup executables
    │   └── hot-updates/         #    crm-update.zip & version.json (mirrored to updates/ for legacy clients)
    └── mobile/
        ├── web-build/           #    Compiled Mobile PWA (served at /m)
        └── apk/                 #    Built Android APK artifacts
```

## Hot-Update Backward Compatibility

Deployed customer `.exe` installations fetch `updates/version.json` and `updates/crm-update.zip` from `prod-owner-only` and expect `dist/client`, `dist/server`, `dist/extension`, and `src/electron.js` inside the archive. `scripts/publish-update.js` writes both the new `desktop/electron/*` and legacy `src/*` paths inside `crm-update.zip`, and outputs the bundle to both `release/desktop/hot-updates/` and `updates/`.
