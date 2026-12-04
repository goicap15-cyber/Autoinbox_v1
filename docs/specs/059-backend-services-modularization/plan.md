# Implementation Plan: Backend Services & Repositories Modularization (Phase 2)

## Architecture
- Preserve all external `require()` paths via thin facades (`personalInboxSync.ws.js`, `PageApiService.js`, `AppSetupAutomation.js`, `ConversationRepository.js`, `database/db.js`).
- Extract function/case bodies verbatim using AST boundaries and verify every generated file with `acorn` + `eslint-scope` before running tests.
- Update `desktop/tests/helpers/backendSourceReader.js` (and any static source-guard test helpers for `ConversationRepository` / `database/db.js`) so no regression assertion is weakened or lost.
- Verify `desktop/scripts/build-bytecode.js` copies all nested backend subdirectories into `release/desktop/build/server/`.
