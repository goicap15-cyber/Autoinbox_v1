# Tasks: Desktop Frontend Modularization

- [x] T001 Create `desktop/tests/helpers/frontendSourceReader.js` and update 6 unit tests reading `desktop/frontend/App.jsx`
- [x] T002 Split `desktop/frontend/App.jsx` into `utils/messageStateHelpers.js` and `hooks/{useAuthAndLicense,useSidebarThreads,useCrmSocketEvents,useThreadActions}.js`
- [x] T003 Split `desktop/frontend/components/LeadDetailsPanel.jsx` into `components/leadDetails/*`
- [x] T004 Split `desktop/frontend/components/PageSelectorModal.jsx` into `components/pageSelector/*`
- [x] T005 Split `desktop/frontend/components/AccountManagerModal.jsx` into `components/accountManager/*`
- [x] T006 Split `desktop/frontend/components/MessageComposer.jsx` into `components/composer/*`
- [x] T007 Verify `npm run build:ui`, FE & BE unit tests, `npm run test:persistence`, and `graphify update .`
