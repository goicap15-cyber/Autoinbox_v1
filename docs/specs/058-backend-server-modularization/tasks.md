# Tasks: Backend Server Modularization

**Input**: Design documents from `/docs/specs/058-backend-server-modularization/`

**Prerequisites**: `plan.md`, `spec.md`

## Phase 1: Setup & Test Guard Infrastructure

- [x] T001 Create `desktop/tests/helpers/backendSourceReader.js` so static source-inspection tests read the combined backend module sources (`server.js` + `runtime/` + `controllers/` + `routes/` + `realtime/` + `ws/` + `bootstrap/`) without losing any regression assertion
- [x] T002 Update the 14 static source-inspection unit tests in `desktop/tests/unit/` to use `readBackendServerSource()` from `backendSourceReader.js`

---

## Phase 2: Foundational — Shared Runtime Context & Helpers

- [x] T003 Create `desktop/backend/runtime/runtimeContext.js` holding shared Maps/Sets and runtime state accessors
- [x] T004 Create `desktop/backend/runtime/accountProfileHelpers.js` (cookie persistence/recovery, pending profile sweep, background-after-sync helpers)
- [x] T005 Create `desktop/backend/runtime/messageDeliveryHelpers.js` (attachment content tokens, reply target resolution, echo dedup, stale outbound cleanup, mention auto-detect, `enqueueCampaignMessage`, `ensureThreadRecord`)
- [x] T006 Create `desktop/backend/bootstrap/staticAssets.js` (Desktop UI, hot-update static override, `/data` protected static, Mobile `/m` PWA)

---

## Phase 3: User Story 1 — HTTP Domain Controllers & Routes (P1)

- [x] T007 [P] [US1] Create `desktop/backend/controllers/licenseCloud.controller.js` and `desktop/backend/routes/licenseCloud.routes.js` (`/api/license/*`, `/api/payment/sepay-webhook`, `/api/cloud/*`)
- [x] T008 [P] [US1] Create `desktop/backend/controllers/pageApi.controller.js` and `desktop/backend/routes/pageApi.routes.js` (`/api/page-api/*`, `/webhook`)
- [x] T009 [P] [US1] Create `desktop/backend/controllers/accounts.controller.js` and `desktop/backend/routes/accounts.routes.js` (`/api/accounts/*`, `/api/extension/reload`, `/api/facebook-setup/*`, VietSeeding endpoints)
- [x] T010 [P] [US1] Create `desktop/backend/controllers/threads.controller.js` and `desktop/backend/routes/threads.routes.js` (`/api/threads/*`, `/api/attachments/*`, `/api/campaign-attachments/*`)
- [x] T011 [US1] Wire all new routers in `desktop/backend/routes/index.js` and remove inline HTTP handlers from `desktop/backend/server.js`

---

## Phase 4: User Story 2 — CRM Socket.IO & Chrome Extension WebSocket Gateways (P2)

- [x] T012 [US2] Create `desktop/backend/realtime/crmSocket.gateway.js` for all `io.on('connection')` events
- [x] T013 [P] [US2] Create `desktop/backend/ws/handlers/accountSession.ws.js` (`HEARTBEAT`, `COMMAND_PROBE_ACK`, `FB_COOKIES`, `REGISTER_ACCOUNT`, `CHECKPOINT_DETECTED`, debug events)
- [x] T014 [P] [US2] Create `desktop/backend/ws/handlers/outboundQueue.ws.js` (`SEND_MESSAGE_RESULT`, `QUEUED_MESSAGE_RESULT`)
- [x] T015 [P] [US2] Create `desktop/backend/ws/handlers/callEvents.ws.js` (`INCOMING_CALL_RINGING`, `INCOMING_CALL_ENDED`, `ANSWER_INCOMING_CALL_RESULT`, `CALL_ENDED`)
- [x] T016 [P] [US2] Create `desktop/backend/ws/handlers/pageDomSync.ws.js` (`PAGE_NAME_DETECTED`, `PAGE_EXTENSION_READY`, `ACCOUNT_PAGES_DISCOVERED`, `UPDATE_PAGE_PROFILE`, `PAGE_PROFILE_SCRAPE_RESULT`, `PAGE_THREAD_MESSAGES_SYNCED_V1`, `PAGE_MESSAGE_MEDIA_RESOLVED`, `UPDATE_LINK_PREVIEW_IMAGE`)
- [x] T017 [P] [US2] Create `desktop/backend/ws/handlers/personalInboxSync.ws.js` (`NEW_MESSAGE_RECEIVED`, `THREAD_METADATA_UPDATED`, `SYNC_THREADS_RESULT`, `THREAD_MESSAGES_SYNCED`, `THREAD_SEEN`, `SYNC_GROUP_MEMBERS_RESULT`, `MESSAGE_REQUEST_ACTION_RESULT`, `MSG_UNSEND`, `UPGRADE_MESSAGE_TIMESTAMP`, `BULK_HISTORY_SYNC_PROGRESS`)
- [x] T018 [US2] Create `desktop/backend/ws/extension.gateway.js` (HTTP `upgrade` handling, connection close cleanup, `ws.on('message')` dispatch) and wire into `desktop/backend/server.js`

---

## Phase 5: User Story 3 — Startup Data Healer & Worker Bootstrap (P3)

- [x] T019 [P] [US3] Create `desktop/backend/bootstrap/startupDataHealer.js` (orphan account cleanup & SQLite startup data healing)
- [x] T020 [P] [US3] Create `desktop/backend/bootstrap/workerAndSyncWiring.js` (`QueueWorker`, `CampaignRunner`, `PageApiService` pollers, `InitialMessageSweepService`, `HistorySyncRetryPolicy`, `DispatchStallWatchdog`, `InboxSyncScheduler`, `FB_CRM_AUTO_RECONNECT_ON_START`)
- [x] T021 [US3] Finalize `desktop/backend/server.js` as clean Composition Root (~300 lines) preserving `{ app, server, startServer, stopManagedProcesses, extensionConnections, io }`

---

## Phase 6: Verification, Convergence & Knowledge Graph Update

- [x] T022 Run `npm run test:db`, `npm run test:services`, and `npm run test:persistence`
- [x] T023 Run `npm run build:bytecode` and smoke-test `/api/health` startup
- [x] T024 Run `graphify update .` to synchronize the project knowledge graph
