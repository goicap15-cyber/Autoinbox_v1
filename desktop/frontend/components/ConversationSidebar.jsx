import React, { useState, useEffect, useRef, useMemo, useDeferredValue } from 'react';
import { Search, Edit, Filter, Megaphone, RefreshCw, X, ScanSearch }  from 'lucide-react';
import ConversationFilters from './ConversationFilters.jsx';
import ConversationItem from './ConversationItem.jsx';
import ConversationFilterPopover from './ConversationFilterPopover.jsx';
import EmptyState from './EmptyState.jsx';
import {
  createDefaultFilters,
  countActiveFilters,
  getAvailableTagOptions,
  matchesConversationFilters,
  normalizeFilters
} from '../utils/conversationFilters.js';
import { sortDueReminders } from '../utils/reminderPresentation.js';
import { isThreadActiveToday, sortThreadsByActivity } from '../utils/threadActivity.js';

const THREAD_RENDER_BATCH_SIZE = 40;

const ConversationThreadList = React.memo(function ConversationThreadList({
  threads, resetKey, activeThreadId, onSelectThread, accounts, inboxSources,
  campaignSelectionMode, selectedCampaignThreadIds, onToggleCampaignThread,
  onToggleUnread, onTogglePin, reminderBellMuted, onToggleReminderBell,
  onCompleteReminder, onCancelReminder
}) {
  const [renderedThreadCount, setRenderedThreadCount] = useState(THREAD_RENDER_BATCH_SIZE);
  const threadListRef = useRef(null);

  useEffect(() => {
    setRenderedThreadCount(THREAD_RENDER_BATCH_SIZE);
    if (threadListRef.current) threadListRef.current.scrollTop = 0;
  }, [resetKey]);

  const handleScroll = (event) => {
    const element = event.currentTarget;
    if (threads.length <= renderedThreadCount) return;
    if (element.scrollTop + element.clientHeight >= element.scrollHeight - 240) {
      setRenderedThreadCount((count) => Math.min(count + THREAD_RENDER_BATCH_SIZE, threads.length));
    }
  };

  if (threads.length === 0) {
    return <div className="flex-1 min-h-0 overflow-y-auto"><EmptyState title="Không tìm thấy hội thoại" description="Thử đổi bộ lọc hoặc từ khóa tìm kiếm." /></div>;
  }

  return (
    <div ref={threadListRef} onScroll={handleScroll} className="flex-1 min-h-0 overflow-y-auto overscroll-y-contain touch-pan-y bg-[var(--color-bg-panel)]">
      {threads.slice(0, renderedThreadCount).map((thread) => (
        <ConversationItem
          key={thread.thread_key || thread.id}
          thread={thread}
          accounts={accounts}
          inboxSources={inboxSources}
          isSelected={String(thread.id) === String(activeThreadId)}
          onSelect={onSelectThread}
          selectionMode={campaignSelectionMode}
          isChecked={selectedCampaignThreadIds.some((threadId) => String(threadId) === String(thread.id))}
          onToggle={onToggleCampaignThread}
          onToggleUnread={onToggleUnread}
          onTogglePin={onTogglePin}
          reminderBellMuted={reminderBellMuted}
          onToggleReminderBell={onToggleReminderBell}
          onCompleteReminder={onCompleteReminder}
          onCancelReminder={onCancelReminder}
        />
      ))}
    </div>
  );
});

export default function ConversationSidebar({
  threads = [], activeThreadId, onSelectThread, reminderBellMuted, onToggleReminderBell,
  onCompleteReminder, onCancelReminder,
  activeTab, onTabChange, searchQuery, onSearchChange, isConnected, onOpenSearch,
  sidebarSyncActive = false, sidebarSyncSecondsRemaining = 0, facebookSyncInfo = null, onToggleSidebarSync,
  waitingCount = 0,
  accounts = [],
  inboxSources = [],
  leadStatuses = [],
  leadTags = [],
  campaignSelectionMode = false,
  selectedCampaignThreadIds = [],
  onToggleCampaignThread,
  onStartCampaignSelection, onCancelCampaignSelection, onCreateCampaign, onOpenCommentLeads,
  onBulkHistorySync, onContinueFacebookSync, onCancelFacebookSync, bulkHistoryProgress,
  dateRange = null, dateFilterIds = null, onDateRangeChange, onToggleUnread, onTogglePin
}) {
  const [appliedFilters, setAppliedFilters] = useState(() => normalizeFilters(createDefaultFilters()));
  const [isFilterPopoverOpen, setIsFilterPopoverOpen] = useState(false);
  const [isSyncMenuOpen, setIsSyncMenuOpen] = useState(false);
  const filterButtonRef = useRef(null);
  const syncMenuRef = useRef(null);

  useEffect(() => {
    if (!isSyncMenuOpen) return undefined;
    const handlePointerDown = (event) => {
      if (syncMenuRef.current && !syncMenuRef.current.contains(event.target)) {
        setIsSyncMenuOpen(false);
      }
    };
    const handleEscape = (event) => {
      if (event.key === 'Escape') setIsSyncMenuOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isSyncMenuOpen]);

  const activeFilterCount = countActiveFilters(appliedFilters);
  const hasFilterActive = activeFilterCount > 0;
  const filterButtonAriaLabel = hasFilterActive
    ? `Bộ lọc (${activeFilterCount} điều kiện đang bật)`
    : 'Bộ lọc';

  const deferredSearchQuery = useDeferredValue(searchQuery);

  const filteredThreads = useMemo(() => {
    const query = deferredSearchQuery.trim().toLowerCase();
    const hasDateRange = Boolean(dateRange && (dateRange.from || dateRange.to));
    const visibleThreads = threads.filter((thread) => {
      if (hasDateRange && dateFilterIds && !dateFilterIds.has(String(thread.id))) return false;
      if (!matchesConversationFilters(thread, appliedFilters)) return false;
      const isMessageRequest = ['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(String(thread.inbox_folder || 'INBOX'));
      if (activeTab === 'WAITING' && !isMessageRequest) return false;
      if (activeTab !== 'WAITING' && isMessageRequest) return false;
      if (activeTab === 'ASSIGNED' && thread.status !== 'ASSIGNED') return false;
      const normalizedLeadStatus = String(thread.status_name || '').trim().toLowerCase();
      const hasProgressedLeadStatus = Boolean(normalizedLeadStatus) && !['mới', 'chưa xử lý', 'chưa đặt'].includes(normalizedLeadStatus);
      if (activeTab === 'UNPROCESSED' && (thread.status !== 'UNPROCESSED' || !isThreadActiveToday(thread) || hasProgressedLeadStatus)) return false;
      if (activeTab === 'COMPLETED' && thread.status !== 'COMPLETED') return false;

      if (!query) return true;
      return `${thread.contact_name || ''} ${thread.nickname || ''} ${thread.phone || ''} ${thread.last_message || ''}`.toLowerCase().includes(query);
    });

    // Khi lọc "Có số điện thoại", ưu tiên khách có SĐT mới nhất lên trên đầu, số cũ đẩy xuống dưới
    if (appliedFilters.contactFields?.includes('phone')) {
      const getPhonePriorityTs = (t) => {
        const msgTs = Number(t?.phone_msg_ts || 0);
        if (msgTs > 0) return msgTs;
        const capTs = t?.phone_captured_at ? new Date(t.phone_captured_at).getTime() : 0;
        if (Number.isFinite(capTs) && capTs > 0) return capTs;
        const actTs = Number(t?.last_msg_ts || 0) || (t?.last_activity ? new Date(t.last_activity).getTime() : 0);
        return Number.isFinite(actTs) ? actTs : 0;
      };
      const sortedByNewestPhone = [...visibleThreads].sort((a, b) => {
        if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
        return getPhonePriorityTs(b) - getPhonePriorityTs(a);
      });
      return sortDueReminders(sortedByNewestPhone);
    }

    // threads từ state đã được sortThreadsByActivity sẵn — chỉ cần ưu tiên hội thoại đến hạn nhắc
    return sortDueReminders(visibleThreads);
  }, [threads, dateRange, dateFilterIds, appliedFilters, activeTab, deferredSearchQuery]);

  const availableTagOptions = useMemo(() => getAvailableTagOptions(threads, leadTags), [threads, leadTags]);
  const threadListResetKey = useMemo(() => JSON.stringify([
    activeTab,
    searchQuery,
    dateRange,
    appliedFilters
  ]), [activeTab, searchQuery, dateRange, appliedFilters]);

  useEffect(() => {
    const handleKeyDown = (event) => {
      if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
      event.preventDefault();
      if (filteredThreads.length === 0) return;

      const currentIndex = filteredThreads.findIndex((thread) => String(thread.id) === String(activeThreadId));
      const nextIndex = event.key === 'ArrowUp'
        ? (currentIndex > 0 ? currentIndex - 1 : filteredThreads.length - 1)
        : (currentIndex < filteredThreads.length - 1 ? currentIndex + 1 : 0);
      onSelectThread(filteredThreads[nextIndex].id);
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [filteredThreads, activeThreadId, onSelectThread]);

  return (
    <aside className="w-[var(--conversation-width)] min-w-[var(--conversation-width)] max-w-[var(--conversation-width)] bg-[var(--color-bg-panel)] border-r border-[var(--color-border)] flex flex-col h-full min-h-0 max-h-full overflow-visible shrink-0 select-none">
      <div className="px-4 pt-4 pb-3.5 bg-[var(--color-bg-panel)] border-b border-[var(--color-border)] shrink-0 flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-8 h-8 bg-[var(--color-accent)] rounded-full flex items-center justify-center shadow-sm shrink-0">
              <span className="text-[var(--color-text-on-accent)] text-xs font-bold">E</span>
            </div>
            <div className="min-w-0">
              <h1 className="text-sm font-bold text-[var(--color-text-primary)] truncate">EasyChat</h1>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className={`w-2 h-2 rounded-full ${isConnected ? 'bg-[var(--color-success)]' : 'bg-[var(--color-danger)]'}`} />
                <span className="text-xs text-[var(--color-text-muted)]">Facebook ({accounts.length || 0})</span>
              </div>
            </div>
          </div>

          <div className="flex gap-1.5 shrink-0 items-center">
            <div className="relative" ref={syncMenuRef}>
              <button
                type="button"
                onClick={() => setIsSyncMenuOpen((open) => !open)}
                disabled={!isConnected}
                className={`relative p-1.5 rounded-full transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-40 ${(sidebarSyncActive || bulkHistoryProgress?.status === 'running' || isSyncMenuOpen) ? 'bg-[var(--color-accent-subtle)] text-[var(--color-accent)]' : 'hover:bg-[var(--color-bg-hover)]'}`}
                title={sidebarSyncActive
                  ? `Đang đồng bộ Hội thoại + Tin nhắn chờ + Page (còn ${sidebarSyncSecondsRemaining}s) — Bấm để mở tùy chọn đồng bộ`
                  : 'Đồng bộ hội thoại Facebook & tin nhắn cũ'}
                aria-label="Điều khiển đồng bộ Facebook"
                aria-haspopup="menu"
                aria-expanded={isSyncMenuOpen}
                aria-pressed={sidebarSyncActive}
              >
                <RefreshCw size={17} className={(sidebarSyncActive || bulkHistoryProgress?.status === 'running') ? 'animate-spin text-[var(--color-accent)]' : 'text-[var(--color-text-muted)]'} strokeWidth={1.75} />
                {sidebarSyncActive && (
                  <span className="absolute -right-2 -bottom-2 min-w-[22px] h-4 px-1 rounded-full bg-[var(--color-accent)] text-[var(--color-text-on-accent)] text-[8px] font-bold flex items-center justify-center shadow-sm">
                    {sidebarSyncSecondsRemaining}s
                  </span>
                )}
              </button>
              {isSyncMenuOpen && (
                <div role="menu" className="absolute right-0 top-9 z-50 w-60 rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-panel)] p-1.5 shadow-xl">
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setIsSyncMenuOpen(false); onToggleSidebarSync?.(); }}
                    className="w-full rounded-lg px-3 py-2 text-left text-xs font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]"
                  >
                    {sidebarSyncActive
                      ? `Tắt quét tự động (${sidebarSyncSecondsRemaining}s)`
                      : 'Đồng bộ danh sách hội thoại mới & chờ'}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setIsSyncMenuOpen(false); onContinueFacebookSync?.(); }}
                    className="w-full rounded-lg px-3 py-2 text-left text-xs font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]"
                  >
                    Quét tiếp hội thoại cũ từ Facebook
                  </button>
                  {onBulkHistorySync && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={bulkHistoryProgress?.status === 'running' || threads.length === 0}
                      onClick={() => { setIsSyncMenuOpen(false); onBulkHistorySync?.(); }}
                      className="w-full rounded-lg px-3 py-2 text-left text-xs font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                    >
                      {bulkHistoryProgress?.status === 'running'
                        ? 'Đang đồng bộ tất cả tin nhắn...'
                        : 'Đồng bộ tin nhắn tất cả hội thoại cũ'}
                    </button>
                  )}
                  <div className="my-1 border-t border-[var(--color-border)]" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setIsSyncMenuOpen(false); onCancelFacebookSync?.(); }}
                    className="w-full rounded-lg px-3 py-2 text-left text-xs font-semibold text-[var(--color-danger)] hover:bg-red-50"
                  >
                    Hủy đồng bộ
                  </button>
                </div>
              )}
            </div>
            {onOpenSearch && (
              <button onClick={onOpenSearch} className="p-1.5 hover:bg-[var(--color-bg-hover)] rounded-full transition-colors cursor-pointer" title="Tìm kiếm nhanh" aria-label="Tìm kiếm nhanh">
                <Edit size={17} className="text-[var(--color-text-muted)]" strokeWidth={1.75} />
              </button>
            )}
            {onOpenCommentLeads && (
              <button onClick={onOpenCommentLeads} className="p-1.5 hover:bg-[var(--color-bg-hover)] rounded-full transition-colors cursor-pointer" title="Khách bình luận bài viết" aria-label="Khách bình luận bài viết">
                <ScanSearch size={17} className="text-[var(--color-text-muted)]" strokeWidth={1.75} />
              </button>
            )}
            {onStartCampaignSelection && (
              <button onClick={onStartCampaignSelection} className={'p-1.5 rounded-full transition-colors cursor-pointer ' + (campaignSelectionMode ? 'bg-[var(--color-accent-subtle)] text-[var(--color-accent)]' : 'hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)]')} title="Chọn người nhận campaign" aria-label="Chọn người nhận campaign">
                <Megaphone size={17} strokeWidth={1.75} />
              </button>
            )}
            <div className="relative">
              <button
                ref={filterButtonRef}
                type="button"
                onClick={() => setIsFilterPopoverOpen((prev) => !prev)}
                aria-haspopup="dialog"
                aria-expanded={isFilterPopoverOpen}
                aria-label={filterButtonAriaLabel}
                title={filterButtonAriaLabel}
                className={`relative p-1.5 rounded-full transition-colors cursor-pointer ${
                  isFilterPopoverOpen || hasFilterActive
                    ? 'bg-[var(--color-accent-subtle)] text-[var(--color-accent)] ring-1 ring-[var(--color-accent)]/30'
                    : 'hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)]'
                }`}
              >
                <Filter size={17} strokeWidth={1.75} />
                {hasFilterActive && (
                  <span
                    className="absolute -top-1 -right-1 min-w-[16px] h-4 px-1 rounded-full bg-[var(--color-accent)] text-[var(--color-text-on-accent)] text-[10px] font-bold flex items-center justify-center shadow-xs animate-in zoom-in-75 duration-100"
                    aria-hidden="true"
                  >
                    {activeFilterCount}
                  </span>
                )}
              </button>

              <ConversationFilterPopover
                isOpen={isFilterPopoverOpen}
                appliedFilters={appliedFilters}
                inboxSources={inboxSources}
                accounts={accounts}
                leadStatuses={leadStatuses}
                tagOptions={availableTagOptions}
                onApply={(nextFilters) => setAppliedFilters(nextFilters)}
                onClose={() => setIsFilterPopoverOpen(false)}
                openerRef={filterButtonRef}
              />
            </div>
          </div>
        </div>

        <div className="relative">
          <input
            type="text"
            placeholder="Tìm kiếm hội thoại..."
            value={searchQuery}
            onChange={(event) => onSearchChange(event.target.value)}
            className="w-full h-9 pl-4 pr-10 bg-[var(--color-bg-surface)] rounded-full text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] border border-transparent focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]/20 transition-all"
          />
          <Search size={16} className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] pointer-events-none" strokeWidth={1.75} />
        </div>

        <ConversationFilters activeTab={activeTab} onTabChange={onTabChange} waitingCount={waitingCount} dateRange={dateRange} onDateRangeChange={onDateRangeChange} />
        {facebookSyncInfo && !bulkHistoryProgress && (
          <div className="flex items-center justify-between rounded-lg bg-[var(--color-accent-subtle)] px-2.5 py-1.5 text-[11px] text-[var(--color-accent)]">
            <span className="flex items-center gap-1.5 font-medium">
              {facebookSyncInfo.status === 'running' && <RefreshCw size={12} className="animate-spin shrink-0" />}
              {facebookSyncInfo.status === 'running'
                ? 'Đang đồng bộ toàn bộ hội thoại...'
                : (facebookSyncInfo.status === 'paused'
                  ? 'Tạm dừng đồng bộ (chưa hết hội thoại)'
                  : 'Đã đồng bộ hết toàn bộ hội thoại')}
            </span>
            {Number(facebookSyncInfo.count) > 0 && (
              <span className="font-semibold tabular-nums">{facebookSyncInfo.count}</span>
            )}
          </div>
        )}
        {bulkHistoryProgress && (
          <div className="flex items-center justify-between rounded-lg bg-[var(--color-bg-surface)] px-2.5 py-1.5 text-[11px] text-[var(--color-text-muted)]">
            <span>
              {bulkHistoryProgress.status === 'running'
                ? 'Đang đồng bộ tất cả tin nhắn'
                : `Đồng bộ xong${bulkHistoryProgress.failed ? `, lỗi ${bulkHistoryProgress.failed}` : ''}`}
            </span>
            <span className="font-semibold tabular-nums text-[var(--color-text-primary)]">
              {Number(bulkHistoryProgress.completed || 0) + Number(bulkHistoryProgress.failed || 0)}/{Number(bulkHistoryProgress.total || 0)}
            </span>
          </div>
        )}
      </div>

      <ConversationThreadList
        threads={filteredThreads}
        resetKey={threadListResetKey}
        activeThreadId={activeThreadId}
        onSelectThread={onSelectThread}
        accounts={accounts}
        inboxSources={inboxSources}
        campaignSelectionMode={campaignSelectionMode}
        selectedCampaignThreadIds={selectedCampaignThreadIds}
        onToggleCampaignThread={onToggleCampaignThread}
        onToggleUnread={onToggleUnread}
        onTogglePin={onTogglePin}
        reminderBellMuted={reminderBellMuted}
        onToggleReminderBell={onToggleReminderBell}
        onCompleteReminder={onCompleteReminder}
        onCancelReminder={onCancelReminder}
      />
      {campaignSelectionMode && (
        <div className="flex shrink-0 items-center gap-2 border-t border-[var(--color-border)] bg-[var(--color-bg-elevated)] p-3">
          <button type="button" onClick={onCancelCampaignSelection} className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-3 text-xs font-semibold hover:bg-[var(--color-bg-hover)]"><X size={14} /> Hủy</button>
          <button type="button" onClick={onCreateCampaign} disabled={selectedCampaignThreadIds.length === 0} className="inline-flex h-9 flex-1 items-center justify-center gap-1.5 rounded-lg bg-[var(--color-accent)] px-3 text-xs font-bold text-[var(--color-text-on-accent)] disabled:cursor-not-allowed disabled:opacity-45">
            <Megaphone size={14} /> Tạo ({selectedCampaignThreadIds.length})
          </button>
        </div>
      )}
    </aside>
  );
}
