# Tasks: Fanpage Profile URL Capture (Business Suite)

- [x] T001 Fix `pageProfileUrlExtractor.js` and enhance `pageProfileScraper.js`
- [x] T002 Add Business Suite search-by-name fallback in `openBizThreadForScrape` (`desktop/extension/background.js`)
- [x] T003 Support `page_messenger` in `POST /api/threads/:id/fetch-profile-url` (`threads.controller.js`) and emit `PAGE_PROFILE_SCRAPE_FAILED` in `pageGraphClient.js`
- [x] T004 Enable "Lấy link profile" button for Fanpage in `LeadProfileHeader.jsx` and forward `PAGE_PROFILE_SCRAPE_FAILED` in `useCrmSocketEvents.js`
- [x] T005 Add unit tests in `desktop/tests/unit/pageProfileUrlCapture.test.js`, run static checks, builds, and `graphify update .`
