# Implementation Plan: Backend Server Modularization

**Branch**: `058-backend-server-modularization` | **Date**: 2026-12-02 | **Spec**: [spec.md](file:///c:/Users/ADMIN/Downloads/crm_fbv1/crm_fbv1/crm_fb_mvcs/docs/specs/058-backend-server-modularization/spec.md)

**Input**: Feature specification from `/docs/specs/058-backend-server-modularization/spec.md`

## Summary

Decompose the monolithic `desktop/backend/server.js` (~10,068 lines) into clean domain modules using explicit Dependency Injection (`ctx`), matching the established pattern in `desktop/backend/controllers/` and `desktop/backend/routes/`. Zero functional or protocol changes.

## Technical Context

**Language/Version**: Node.js (CommonJS modules in `desktop/backend/`)

**Primary Dependencies**: Express 4, Socket.IO 4, `ws` 8, `better-sqlite3` 12

**Storage**: SQLite WAL mode (`desktop/backend/database/db.js`) — unchanged

**Testing**: Node built-in test runner (`npm run test:persistence`, `npm run test:db`, `npm run test:services`)

**Target Platform**: Windows / macOS / Linux Desktop (Electron 31 + local Node dev server)

**Project Type**: Desktop + Web/Mobile CRM Backend (`desktop/backend/`)

**Constraints**: Zero behavior change; preserve `server.js` exports; preserve static source-guard invariants across extracted files; compatible with `desktop/scripts/build-bytecode.js`.

## Project Structure

### Documentation (this feature)

```text
docs/specs/058-backend-server-modularization/
├── spec.md
├── plan.md
├── tasks.md
└── checklists/
    └── requirements.md
```

### Source Code (`desktop/backend/`)

```text
desktop/backend/
├── server.js                              # Composition root (~300-400 lines)
├── runtime/
│   ├── runtimeContext.js                  # Shared Maps/Sets & core singleton references
│   ├── accountProfileHelpers.js           # Cookie save/load/disk/heal, pending profile sweep, sync window hide
│   └── messageDeliveryHelpers.js          # Attachment tokens, reply targets, echo dedup, outbound cleanup, campaign enqueue
├── bootstrap/
│   ├── staticAssets.js                    # Desktop UI, Hot-update UI, Mobile /m, /data/media, /data/exports
│   ├── startupDataHealer.js               # Startup orphan account cleanup & message/thread SQLite healing
│   └── workerAndSyncWiring.js             # QueueWorker, CampaignRunner, PageAPI pollers, SyncScheduler, StallWatchdog, Auto-Reconnect
├── controllers/
│   ├── licenseCloud.controller.js
│   ├── pageApi.controller.js
│   ├── accounts.controller.js
│   └── threads.controller.js
├── routes/
│   ├── index.js
│   ├── licenseCloud.routes.js
│   ├── pageApi.routes.js
│   ├── accounts.routes.js
│   └── threads.routes.js
├── realtime/
│   └── crmSocket.gateway.js               # Socket.IO handlers for Desktop/Mobile UI
└── ws/
    ├── extension.gateway.js               # WebSocket upgrade, connection lifecycle & message router
    └── handlers/
        ├── accountSession.ws.js
        ├── outboundQueue.ws.js
        ├── callEvents.ws.js
        ├── pageDomSync.ws.js
        └── personalInboxSync.ws.js
```
