# Tasks: Backend Services & Repositories Modularization (Phase 2)

- [x] T001 Split `desktop/backend/ws/handlers/personalInboxSync.ws.js` into `ws/handlers/personal/{newMessageReceived,syncThreadsResult,threadMessagesSynced,threadActions}.ws.js` and update `backendSourceReader.js`
- [x] T002 Split `desktop/backend/services/PageApiService.js` into `services/pageApi/{pageConfigStore,pageGraphClient,pageLeadAndMessageIngest,pageWebhookAndPoller}.js` + facade
- [x] T003 Split `desktop/backend/services/AppSetupAutomation.js` into `services/appSetup/{chromeRunner,domHelpers,developerRegistration,messengerWebhookFlow,pageTokenSetupFlow,appLifecycleFlows}.js` + facade
- [x] T004 Split `desktop/backend/repositories/ConversationRepository.js` into `repositories/conversation/{bubbleFamilyGuard,threadQueries,messageIngestTransaction,messageSequenceAndReconcile}.js` + facade
- [x] T005 Split `desktop/backend/database/db.js` migrations into `database/migrations/{01_coreMessaging,02_campaignsAndRichMedia,03_enterpriseAndPageApi,index}.js`
- [x] T006 Run AST scope check, 95 static-guard unit tests, `test:db`, `test:services`, `test:persistence`, `build:bytecode`, live `/api/health` smoke test, and `graphify update .`
