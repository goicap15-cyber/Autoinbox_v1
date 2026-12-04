# Feature Specification: Backend Server Modularization (MVCS Domain Decomposition)

**Feature Branch**: `058-backend-server-modularization`

**Created**: 2026-12-02

**Status**: Approved

**Input**: User description: "Tách các chức năng trong backend server.js ra thành từng module theo miền nghiệp vụ (đồng bộ hội thoại cá nhân qua extension, lấy API của page, quản lý tài khoản, hội thoại, realtime socket, khởi động & dọn dẹp dữ liệu)"

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Shared Runtime Context & HTTP Domain Modules (Priority: P1)

Developers and operators running the CRM backend need HTTP endpoints (License/Cloud, Page API & Webhook, Facebook Accounts & VietSeeding, Threads/Messages/Attachments) organized into self-contained domain controllers and routers so each feature can be maintained without touching unrelated runtime code.

**Why this priority**: HTTP endpoints are cleanly bounded request/response flows and provide immediate structural clarity while preserving 100% API compatibility for Desktop and Mobile UIs.

**Independent Test**: Start the backend server, hit `/api/health`, `/api/license/status`, `/api/accounts`, `/api/page-api/config`, and `/api/threads`, and verify identical HTTP responses and persistence behavior.

**Acceptance Scenarios**:

1. **Given** the CRM backend starts up, **When** Desktop or Mobile clients call License, Accounts, Page API, Webhook, or Thread endpoints, **Then** every endpoint responds with identical status codes, payloads, permissions, and side effects as before.
2. **Given** static UI assets (Desktop UI, Hot-Update UI, Mobile `/m`, `/data/media`, `/data/exports`), **When** an authenticated or public client requests them, **Then** cache headers and authentication guards behave identically.

---

### User Story 2 - Realtime CRM Socket & Chrome Extension WebSocket Gateways (Priority: P2)

Operators syncing Personal Messenger conversations, Page DOM events, outbound message queues, and voice/video calls through Chrome Extension WebSocket and Socket.IO need each event family isolated in dedicated gateway handlers.

**Why this priority**: The Chrome Extension WebSocket switch (`~4,780` lines) and CRM Socket.IO handlers (`~435` lines) account for over half of `server.js` and carry the highest maintenance risk when combined in a single file.

**Independent Test**: Connect Socket.IO and Extension WebSocket clients (and run all persistence/sync/dedup unit & integration tests) to verify personal sync, page discovery/sync, outbound queue correlation, and call events work identically.

**Acceptance Scenarios**:

1. **Given** a Chrome Extension connects via WebSocket, **When** it sends session (`REGISTER_ACCOUNT`, `FB_COOKIES`, `HEARTBEAT`), personal sync (`NEW_MESSAGE_RECEIVED`, `SYNC_THREADS_RESULT`, `THREAD_MESSAGES_SYNCED`), page sync, outbound result, or call events, **Then** the backend routes each message to its domain handler and emits identical Socket.IO events.
2. **Given** an operator triggers `SEND_MESSAGE`, `RETRY_MESSAGE`, `TRIGGER_CALL`, or sync actions over Socket.IO, **When** the gateway processes the event, **Then** validation, queuing, and extension dispatch behave identically.

---

### User Story 3 - Startup Data Healing & Background Worker Bootstrap (Priority: P3)

When the CRM application launches, startup SQLite data healing, orphan Chrome profile cleanup, QueueWorker, CampaignRunner, InboxSyncScheduler, and DispatchStallWatchdog wiring must execute from dedicated bootstrap modules, leaving `server.js` as a concise composition root.

**Why this priority**: Isolating startup healing and background worker configuration reduces `server.js` to ~300–350 lines and makes startup behavior auditable and testable.

**Independent Test**: Launch `startServer()`, verify startup cleanup/healing runs cleanly without errors, verify `stopManagedProcesses()` shuts down cleanly, and confirm `npm run build:bytecode` copies all modules into the release build directory.

**Acceptance Scenarios**:

1. **Given** historical database rows containing stale previews, E2EE/AI notices, or orphaned pending accounts, **When** `startServer()` runs, **Then** `startupDataHealer` normalizes the records identically to the legacy startup block.
2. **Given** existing unit and integration tests (including static source-guard tests), **When** `npm run test:persistence` executes, **Then** 100% of tests pass.

### Edge Cases

- Circular `require()` dependencies between `server.js`, controllers, WebSocket handlers, and shared runtime helpers must never occur; dependencies are injected via `runtimeContext`.
- Static source-inspection unit tests (`fs.readFileSync('desktop/backend/server.js')`) must continue verifying the exact safety invariants across extracted backend modules.
- Packaging via `desktop/scripts/build-bytecode.js` must copy all nested subdirectories (`runtime/`, `ws/`, `realtime/`, `bootstrap/`) to `release/desktop/build/server/`.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: System MUST preserve 100% backward compatibility for all HTTP routes, middlewares, status codes, cookies, and response payloads.
- **FR-002**: System MUST preserve 100% backward compatibility for all Chrome Extension WebSocket message types and CRM Socket.IO events.
- **FR-003**: System MUST preserve module exports of `desktop/backend/server.js` (`{ app, server, startServer, stopManagedProcesses, extensionConnections, io }`) required by `desktop/backend/index.js` and `desktop/electron/electron.js`.
- **FR-004**: System MUST encapsulate shared in-memory state (`extensionConnections`, `pageExtensionConnections`, `discoveredPagesByAccount`, `pendingAccountSetups`, sync trackers, and probes) in a shared runtime context without duplicating state instances.
- **FR-005**: System MUST pass all unit and integration tests (`npm run test:db`, `npm run test:services`, `npm run test:persistence`) and build packaging (`npm run build:bytecode`).

### Key Entities

- **RuntimeContext**: Central container holding shared singleton services (`db`, `io`, `wss`, `authService`, `licenseChecker`, `processManager`, `pageApiService`) and live in-memory `Map`/`Set` registries.
- **Domain Controllers & Routes**: Modular HTTP handlers for `licenseCloud`, `pageApi`, `accounts`, and `threads`.
- **Realtime & WS Gateways**: Event routers and domain handlers for CRM Socket.IO (`realtime/`) and Chrome Extension WebSocket (`ws/`).
- **Bootstrap Modules**: Static asset mounting, startup SQLite data healing, and background scheduler/worker wiring (`bootstrap/`).

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: `desktop/backend/server.js` is reduced from ~10,068 lines to under 450 lines acting purely as the composition root.
- **SC-002**: 100% of existing unit and integration tests pass without regression.
- **SC-003**: `npm run build:bytecode` copies all modularized backend files cleanly with zero missing imports at startup.

## Assumptions

- No database schema migrations or frontend code changes are required because all external contracts remain identical.
- Existing services in `desktop/backend/services/` and repositories in `desktop/backend/repositories/` remain the business/data layer called by the newly extracted controllers and gateway handlers.
