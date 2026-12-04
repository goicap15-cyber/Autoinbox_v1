# Spec 067: Fanpage Profile URL Capture (Business Suite)

## Requirements
1. Fix `pageProfileUrlExtractor.js` to accept relative `/...` Facebook profile paths, normalize numeric `/<uid>` and `/user/<uid>` to `https://www.facebook.com/profile.php?id=<uid>`, and allow underscores `_` in vanity usernames while blocking Business Suite and system routes.
2. Enhance `pageProfileScraper.js` with accent/emoji-tolerant `namesMatchLoosely`, URL `selected_item_id` identity confirmation fallback, and expanded details toggle / profile anchor labels.
3. Enhance `openBizThreadForScrape` in `background.js` to search by `contactName` in the Business Suite inbox search box when the customer row is not visible in the initial sidebar viewport.
4. Extend `POST /api/threads/:id/fetch-profile-url` to support `page_messenger` threads and emit `PAGE_PROFILE_SCRAPE_FAILED` with Vietnamese error descriptions from `handlePageProfileScrapeResult`.
5. Enable the interactive "Lấy link profile" button for Fanpage threads in `LeadProfileHeader.jsx` and wire `PAGE_PROFILE_SCRAPE_FAILED` via `useCrmSocketEvents.js`.
