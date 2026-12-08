import React, { useState, useEffect, useRef } from 'react';
import { Copy, Bell, X, MessageCircle, Check, ExternalLink, RefreshCw } from 'lucide-react';
import LeadStatusColorPicker from '../LeadStatusColorPicker.jsx';
import { getStatusBadgeStyle } from '../../utils/color.js';

export default function LeadProfileHeader({
  avatarColor,
  closeReminderEditor,
  contactInfo,
  currentStatus,
  handleArchiveAction,
  handleCancelReminder,
  handleCompleteReminder,
  handleSaveReminder,
  handleToggleLead,
  handleToggleTag,
  isReminderEditorOpen,
  isTagEditorOpen,
  isVip,
  leadCaptured,
  name,
  nameInitials,
  onCloseDrawer,
  openReminderEditor,
  profileCopied,
  quickActions,
  reminderDueAt,
  reminderError,
  reminderNote,
  savingReminder,
  savingTags,
  setProfileCopied,
  setReminderDueAt,
  setReminderNote,
  setVipSaveError,
  vipSaveError,
}) {
  const [fetchingProfileUrl, setFetchingProfileUrl] = useState(false);
  const [fetchProfileNotice, setFetchProfileNotice] = useState('');
  const [avatarError, setAvatarError] = useState(false);
  const fetchTimeoutRef = useRef(null);

  useEffect(() => {
    setAvatarError(false);
  }, [contactInfo?.thread_id, contactInfo?.avatar_url]);

  useEffect(() => {
    setFetchingProfileUrl(false);
    setFetchProfileNotice('');
    if (fetchTimeoutRef.current) {
      clearTimeout(fetchTimeoutRef.current);
      fetchTimeoutRef.current = null;
    }
  }, [contactInfo?.thread_id, contactInfo?.profile_url]);

  useEffect(() => {
    const onScrapeFailed = (event) => {
      const detail = event?.detail || {};
      if (String(detail.thread_id || '') !== String(contactInfo?.thread_id || '')) return;
      if (fetchTimeoutRef.current) {
        clearTimeout(fetchTimeoutRef.current);
        fetchTimeoutRef.current = null;
      }
      setFetchingProfileUrl(false);
      setFetchProfileNotice(detail.message || 'Chưa lấy được link profile từ Business Suite.');
    };
    window.addEventListener('crm:page-profile-scrape-failed', onScrapeFailed);
    return () => {
      window.removeEventListener('crm:page-profile-scrape-failed', onScrapeFailed);
      if (fetchTimeoutRef.current) clearTimeout(fetchTimeoutRef.current);
    };
  }, [contactInfo?.thread_id]);

  const handleFetchProfileUrl = async () => {
    const threadId = contactInfo?.thread_id;
    if (!threadId || fetchingProfileUrl) return;
    setFetchingProfileUrl(true);
    setFetchProfileNotice('');
    if (fetchTimeoutRef.current) clearTimeout(fetchTimeoutRef.current);
    try {
      const res = await fetch(`/api/threads/${encodeURIComponent(threadId)}/fetch-profile-url`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setFetchingProfileUrl(false);
        setFetchProfileNotice(data.error || 'Không thể lấy link profile lúc này.');
        return;
      }
      if (data.profile_url) {
        setFetchingProfileUrl(false);
        return;
      }
      const isPageMode = data.mode === 'page_messenger' || String(contactInfo?.source_type || '') === 'page_messenger';
      fetchTimeoutRef.current = setTimeout(() => {
        setFetchingProfileUrl(false);
        setFetchProfileNotice(
          isPageMode
            ? 'Quá thời gian chờ Business Suite phản hồi. Hãy thử lại sau vài giây.'
            : 'Chưa tìm thấy link (hoặc đây là nhóm chat).'
        );
      }, isPageMode ? 35000 : 12000);
    } catch (_) {
      setFetchingProfileUrl(false);
      setFetchProfileNotice('Lỗi kết nối máy chủ khi lấy link profile.');
    }
  };

  return (
    <>
      {/* Header banner */}
      <div className="relative h-16 bg-gradient-to-r from-blue-500 via-indigo-500 to-purple-500 shrink-0">
        <div className="absolute inset-0 opacity-20 bg-gradient-to-t from-black to-transparent" />
        <span className="absolute top-3 left-4 text-[11px] font-semibold text-white tracking-wide uppercase opacity-90">
          Thông tin khách hàng
        </span>
        {onCloseDrawer && (
          <button
            onClick={onCloseDrawer}
            title="Đóng"
            aria-label="Đóng"
            className="absolute top-2 right-2 w-7 h-7 inline-flex items-center justify-center hover:bg-white/20 rounded-full transition-colors text-white"
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        )}
      </div>

      {/* Avatar + name + chips, overlapping the banner */}
      <div className="relative px-4 pb-3 -mt-8 text-center shrink-0">
        <div className="inline-block p-1 bg-[var(--color-bg-panel)] rounded-full shadow-lg">
          {contactInfo.avatar_url && !avatarError ? (
            <img
              src={String(contactInfo.avatar_url).startsWith('http') ? contactInfo.avatar_url : `/api/avatars/${contactInfo.avatar_url}`}
              alt=""
              onError={() => setAvatarError(true)}
              className="w-14 h-14 rounded-full object-cover"
            />
          ) : (
            <div
              className="w-14 h-14 rounded-full flex items-center justify-center text-[var(--color-text-on-accent)] text-lg font-bold select-none"
              style={{ backgroundColor: avatarColor }}
            >
              {nameInitials}
            </div>
          )}
        </div>

        <h4 className="mt-2 font-bold text-[var(--color-text-primary)] text-base leading-tight truncate">{name}</h4>

        <div className="mt-1.5 flex items-center justify-center gap-1.5 flex-wrap">
          <button
            type="button"
            onClick={handleToggleLead}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium bg-[var(--color-bg-surface)] text-[var(--color-text-muted)] hover:text-[var(--color-success)] transition-colors"
            title="Đổi trạng thái thu thập liên hệ"
          >
            <span className={`w-1.5 h-1.5 rounded-full ${leadCaptured ? 'bg-[var(--color-success)]' : 'bg-[var(--color-text-muted)]'}`} />
            {leadCaptured ? 'Đã bóc tách liên hệ' : 'Chưa có liên hệ'}
          </button>
          <span
            className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold ${!currentStatus ? 'bg-[var(--color-warning-subtle)] text-[var(--color-warning)]' : ''}`}
            style={currentStatus ? getStatusBadgeStyle(currentStatus.color) : undefined}
          >
            {currentStatus ? currentStatus.name : 'Chưa đặt trạng thái'}
          </span>
        </div>

        <div className="mt-1.5 flex items-center justify-center gap-1 text-xs text-[var(--color-text-muted)]">
          <MessageCircle size={12} strokeWidth={1.8} className="text-[var(--color-accent)]" />
          Facebook Messenger
        </div>
        {(() => {
          // Chỉ hiện nút khi extension đã scrape được link profile thật từ DOM
          // (THREAD_METADATA_UPDATED -> contacts.profile_url). Không phịa
          // profile.php?id=<thread id> - thread id cá nhân (E2EE) lẫn Page
          // (PSID/conversation id) đều KHÔNG phải UID của khách -> link chết
          // trang trắng (reproduce 2026-10-07 và 2026-10-19).
          const profileUrl = contactInfo?.profile_url || null;
          if (!profileUrl) {
            return (
              <div className="mt-2 flex flex-col items-center justify-center gap-1">
                <button
                  type="button"
                  onClick={handleFetchProfileUrl}
                  disabled={fetchingProfileUrl || !contactInfo?.thread_id}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-[var(--color-accent-subtle)] text-[var(--color-accent)] hover:opacity-85 transition-opacity border border-[var(--color-accent)]/30 cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                  title="Yêu cầu Extension trên Chrome quét lại link trang cá nhân của khách hàng này"
                >
                  <RefreshCw size={12} strokeWidth={2} className={fetchingProfileUrl ? 'animate-spin' : ''} />
                  {fetchingProfileUrl ? 'Đang lấy link...' : 'Lấy link profile'}
                </button>
                {fetchProfileNotice && (
                  <p className="text-[10px] text-[var(--color-text-muted)] max-w-[220px] leading-snug">
                    {fetchProfileNotice}
                  </p>
                )}
              </div>
            );
          }
          return (
            <div className="mt-2 flex items-center justify-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(profileUrl);
                    setProfileCopied(true);
                    setTimeout(() => setProfileCopied(false), 1800);
                  } catch (_) {}
                }}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-[var(--color-accent-subtle)] text-[var(--color-accent)] hover:opacity-80 transition-opacity border border-[var(--color-accent)]/30"
                title={profileUrl}
              >
                {profileCopied ? <Check size={12} strokeWidth={2} /> : <Copy size={12} strokeWidth={1.75} />}
                {profileCopied ? 'Đã copy link profile!' : 'Copy link profile Facebook'}
              </button>
              <a
                href={profileUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center justify-center p-1.5 rounded-lg text-[var(--color-accent)] hover:bg-[var(--color-accent-subtle)] border border-[var(--color-accent)]/30 transition-colors"
                title="Mở trang cá nhân trên tab mới"
              >
                <ExternalLink size={13} strokeWidth={1.75} />
              </a>
            </div>
          );
        })()}
      </div>

      {/* Quick actions */}
      <div className="px-4 pb-3 border-b border-[var(--color-border)] shrink-0">
        <div className="grid grid-cols-4 gap-2">
          {quickActions.map((action) => {
            const Icon = action.icon;
            const isVipAction = action.label === 'VIP';
            const vipLabel = isVip
              ? 'Bỏ đánh dấu VIP cho khách hàng'
              : 'Đánh dấu khách hàng là VIP';
            const actionClassName = isVipAction && isVip
              ? 'text-[var(--color-warning)] bg-[var(--color-warning-subtle)] ring-2 ring-[var(--color-warning)]/35 shadow-sm'
              : action.className;

            return (
              <button
                key={action.label}
                type="button"
                onClick={isVipAction ? () => handleToggleTag('VIP', true) : action.id === 'reminder' ? openReminderEditor : action.id === 'archive' ? handleArchiveAction : undefined}
                disabled={isVipAction ? savingTags : undefined}
                aria-pressed={isVipAction ? isVip : undefined}
                aria-busy={isVipAction ? savingTags : undefined}
                aria-label={isVipAction ? (savingTags ? 'Đang lưu nhãn VIP' : vipLabel) : action.label}
                title={isVipAction ? vipLabel : undefined}
                className={[
                  'py-2.5 flex flex-col items-center justify-center gap-1 rounded-xl transition-all',
                  actionClassName,
                  isVipAction
                    ? 'cursor-pointer hover:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--color-bg-panel)] disabled:opacity-60 disabled:cursor-wait'
                    : 'hover:opacity-80'
                ].join(' ')}
              >
                <span className="relative inline-flex">
                  <Icon
                    size={16}
                    strokeWidth={1.8}
                    fill={isVipAction && isVip ? 'currentColor' : 'none'}
                  />
                  {isVipAction && isVip && (
                    <Check
                      size={9}
                      strokeWidth={3}
                      className="absolute -right-2 -bottom-1 rounded-full bg-[var(--color-bg-panel)] p-px"
                      aria-hidden="true"
                    />
                  )}
                </span>
                <span className="text-xs font-semibold">{isVipAction && savingTags ? 'Đang lưu' : action.label}</span>
              </button>
            );
          })}
        </div>
        {isReminderEditorOpen && (
          <div className="mt-3 rounded-xl border border-[var(--color-accent)]/25 bg-[var(--color-accent-subtle)]/45 p-3" role="group" aria-label="Thiết lập lời nhắc">
            <div className="mb-2 flex items-center justify-between gap-2">
              <p className="flex items-center gap-1.5 text-xs font-bold text-[var(--color-text-primary)]"><Bell size={14} className="text-[var(--color-accent)]" /> {contactInfo.reminder_due_at ? 'Chỉnh sửa lời nhắc' : 'Tạo lời nhắc'}</p>
              <button type="button" onClick={closeReminderEditor} disabled={savingReminder} className="rounded p-1 text-[var(--color-text-muted)] hover:bg-black/5" aria-label="Đóng form nhắc"><X size={14} /></button>
            </div>
            <label className="block text-xs font-medium text-[var(--color-text-secondary)]">Thời điểm nhắc
              <input type="datetime-local" value={reminderDueAt} onChange={(event) => setReminderDueAt(event.target.value)} disabled={savingReminder} className="mt-1.5 h-9 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-panel)] px-2 text-xs text-[var(--color-text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]/25" />
            </label>
            <label className="mt-2 block text-xs font-medium text-[var(--color-text-secondary)]">Ghi chú <span className="font-normal text-[var(--color-text-muted)]">(không bắt buộc)</span>
              <input type="text" value={reminderNote} onChange={(event) => setReminderNote(event.target.value)} maxLength={200} disabled={savingReminder} placeholder="Ví dụ: Gọi lại hỏi nhu cầu" className="mt-1.5 h-9 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-panel)] px-2 text-xs text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--color-accent)]/25" />
            </label>
            {reminderError && <p role="alert" className="mt-2 text-xs text-[var(--color-danger)]">{reminderError}</p>}
            <div className="mt-3 flex flex-wrap justify-end gap-2">
              {contactInfo.reminder_due_at && <><button type="button" onClick={handleCancelReminder} disabled={savingReminder} className="h-8 rounded-lg border border-[var(--color-border)] px-2.5 text-xs font-semibold text-[var(--color-danger)] hover:bg-[var(--color-danger-subtle)] disabled:opacity-60">Hủy nhắc</button><button type="button" onClick={handleCompleteReminder} disabled={savingReminder} className="h-8 rounded-lg border border-[var(--color-success)]/25 bg-[var(--color-success-subtle)] px-2.5 text-xs font-semibold text-[var(--color-success)] disabled:opacity-60">Hoàn thành</button></>}
              <button type="button" onClick={handleSaveReminder} disabled={savingReminder} className="h-8 rounded-lg bg-[var(--color-accent)] px-3 text-xs font-bold text-[var(--color-text-on-accent)] hover:opacity-90 disabled:opacity-60">{savingReminder ? 'Đang lưu…' : 'Lưu nhắc'}</button>
            </div>
          </div>
        )}
        {vipSaveError && !isTagEditorOpen && (
          <div role="alert" className="mt-2 px-2.5 py-2 rounded-lg bg-[var(--color-danger-subtle)] text-[var(--color-danger)] text-xs flex items-center justify-between gap-2">
            <span>{vipSaveError}</span>
            <button
              type="button"
              onClick={() => setVipSaveError('')}
              className="p-1 rounded hover:bg-black/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-current"
              aria-label="Đóng thông báo lỗi nhãn"
            >
              <X size={12} />
            </button>
          </div>
        )}
      </div>
    </>
  );
}
