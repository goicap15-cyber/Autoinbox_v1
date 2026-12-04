# Spec 064: PageApi Watcher Token Expiry & Backoff

## Problem
`startPageConversationWatcher` polls every `ACTIVE` Facebook Page every 3.5 seconds. When a Page's access token has been permanently invalidated (Graph error `190`, session invalidated after password/security change, or Meta app deleted), `watchPageConversations` only logs the error and returns without updating `inbox_sources.status` to `TOKEN_EXPIRED`, causing endless terminal log spam and wasted Graph API calls every 3.5 seconds.

## Requirements
1. Export `isPermanentPageTokenError(graphError)` from `pageGraphClient.js` matching permanent token/app invalidation errors (`code === 190`, `code === 102`, `Error validating access token`, `Error validating application`, `Application has been deleted`, `session has been invalidated`, `Session has expired`).
2. When `watchPageConversations`, `backfillConversations`, or `sendMessage` encounters a permanent token error, mark `inbox_sources.status = 'TOKEN_EXPIRED'` via `InboxSourceService.updateSourceStatus`, log a single clear warning, clear backoff state, and emit `INBOX_SOURCES_UPDATED` if `io` is present.
3. When `watchPageConversations` encounters a transient error (network error, timeout, rate limit, 5xx), apply per-source exponential backoff (15s -> 30s -> 60s -> 120s -> max 300s) and skip polling while backed off; reset backoff immediately on success.
