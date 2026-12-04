# Tasks: Lead Tag Global Delete & Customer Detach Clarity

- [x] T001 Upgrade `LeadTagModel.deleteById` in `desktop/backend/models/index.js` and `deleteLeadTag` in `desktop/backend/controllers/crmResources.controller.js`
- [x] T002 Add permanent tag deletion with confirmation dialog and clearer detach labels in `LeadDetailsPanel.jsx` and `LeadTagEditor.jsx`
- [x] T003 Add unit tests in `desktop/tests/unit/leadTagDelete.test.js`, run static checks, builds (`build:ui`, `build:bytecode`), and `graphify update .`
