# Spec 068: 1-Click Page Token Renew Action in Chat Composer

## Requirements
1. `RichMessageCapabilityService.getForThread` returns `source_status` and `disabled_code` (`TOKEN_EXPIRED`, `NO_PAGE_TOKEN`, `SOURCE_INACTIVE`, `EXTENSION_OFFLINE`, `FEATURE_DISABLED`, or `null`) with a clear Vietnamese message when `source_status === 'TOKEN_EXPIRED'`.
2. When `capabilities.source_type === 'page_messenger'` and `capabilities.disabled_code` is `TOKEN_EXPIRED` or `NO_PAGE_TOKEN`, the composer disabled banner shows a 1-click "Lấy lại token" button calling `POST /api/page-api/accounts/:accountId/page-setup` with `{ pageIds: [pageId] }`, polling `GET /api/page-api/sync-status?sync_id=...` for progress, and triggering capability refresh upon completion.
3. `useSidebarThreads` refreshes `rich-message-capabilities` when `crm:refresh-capabilities` is dispatched (and `useCrmSocketEvents` dispatches it on `INBOX_SOURCES_UPDATED`).
