# Feature Specification: Desktop Frontend Modularization

**Feature Branch**: `060-frontend-desktop-modularization`  
**Created**: 2026-12-03  
**Status**: Approved  

## Goal
Decompose the 5 largest Desktop Frontend JSX files (`App.jsx`, `LeadDetailsPanel.jsx`, `PageSelectorModal.jsx`, `AccountManagerModal.jsx`, `MessageComposer.jsx`) into focused hooks, utilities, and sub-components with zero visual, behavioral, or test regressions.

## Requirements
- **FR-001**: Create `desktop/tests/helpers/frontendSourceReader.js` and update the 6 static-guard unit tests reading `App.jsx`.
- **FR-002**: Split `App.jsx` into pure message helpers + domain custom hooks (`useAuthAndLicense`, `useSidebarThreads`, `useCrmSocketEvents`, `useThreadActions`) leaving `App.jsx` as a slim shell.
- **FR-003**: Split `LeadDetailsPanel.jsx` into `components/leadDetails/` sub-components.
- **FR-004**: Split `PageSelectorModal.jsx` into `components/pageSelector/` sub-components.
- **FR-005**: Split `AccountManagerModal.jsx` into `components/accountManager/` sub-components.
- **FR-006**: Split `MessageComposer.jsx` into `components/composer/` sub-components.
- **FR-007**: `npm run build:ui`, all FE/BE static-guard unit tests, `npm run test:persistence` (zero new regressions), and `graphify update .` must succeed.
