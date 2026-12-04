# Feature Specification: Backend Services & Repositories Modularization (Phase 2)

**Feature Branch**: `059-backend-services-modularization`  
**Created**: 2026-12-03  
**Status**: Approved  

## Goal
Complete backend modularization by decomposing the remaining 5 oversized backend files (`ws/handlers/personalInboxSync.ws.js`, `services/PageApiService.js`, `services/AppSetupAutomation.js`, `repositories/ConversationRepository.js`, `database/db.js`) into focused domain submodules while preserving 100% backward compatibility through facade exports and zero behavioral changes.

## Requirements
- **FR-001**: Split `ws/handlers/personalInboxSync.ws.js` into 4 domain WS handlers under `ws/handlers/personal/` with `personalInboxSync.ws.js` as dispatcher facade.
- **FR-002**: Split `services/PageApiService.js` into 4 domain modules under `services/pageApi/` with `PageApiService.js` re-exporting all existing public functions.
- **FR-003**: Split `services/AppSetupAutomation.js` into 6 domain modules under `services/appSetup/` with `AppSetupAutomation.js` re-exporting all existing public functions.
- **FR-004**: Split `repositories/ConversationRepository.js` into 4 domain modules under `repositories/conversation/` with `ConversationRepository.js` delegating all static methods identically.
- **FR-005**: Split `database/db.js` inline `migrations` array into `database/migrations/` while preserving exact sequential execution order and idempotency.
- **FR-006**: All 14 static source-guard unit tests (95 subtests), `test:db`, `test:services`, `test:persistence` (zero regressions vs 959-pass baseline), `build:bytecode`, and live `/api/health` smoke test must pass.
