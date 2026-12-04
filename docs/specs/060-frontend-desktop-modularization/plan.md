# Implementation Plan: Desktop Frontend Modularization

## Approach
- Preserve every component's public props signature and every DOM/ARIA/Tailwind class unchanged.
- Extract cohesive sub-components and hooks stage by stage, running `npm run build:ui` + the 6 FE static-guard tests after each stage.
- Keep `desktop/tests/helpers/frontendSourceReader.js` in sync with all modules extracted from `App.jsx`.
