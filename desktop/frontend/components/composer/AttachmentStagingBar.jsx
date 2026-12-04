import React, { useState, useEffect, useRef } from 'react';
import { AlertCircle, WifiOff, RefreshCw } from 'lucide-react';
import AttachmentPreview from '../AttachmentPreview.jsx';

export default function AttachmentStagingBar({
  attachment,
  capabilities = null,
  disabled,
  disabledReason,
  draggingAttachment,
  error,
  removeAttachment,
  removingAttachment,
  senderIdentity,
  setError,
  uploadingAttachment,
}) {
  const [renewingToken, setRenewingToken] = useState(false);
  const [renewStatusText, setRenewStatusText] = useState('');
  const [renewError, setRenewError] = useState('');
  const pollTimerRef = useRef(null);

  const stopPolling = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => {
    stopPolling();
    setRenewingToken(false);
    setRenewStatusText('');
    setRenewError('');
    return stopPolling;
  }, [capabilities?.thread_id, disabled]);

  const canRenewPageToken =
    disabled &&
    capabilities?.source_type === 'page_messenger' &&
    Boolean(capabilities?.account_id) &&
    Boolean(capabilities?.page_id) &&
    (capabilities?.disabled_code === 'TOKEN_EXPIRED' || capabilities?.disabled_code === 'NO_PAGE_TOKEN');

  const handleRenewPageToken = async () => {
    if (!canRenewPageToken || renewingToken) return;
    setRenewingToken(true);
    setRenewError('');
    setRenewStatusText('Đang khởi động lấy lại token...');
    stopPolling();
    try {
      const accountId = encodeURIComponent(String(capabilities.account_id));
      const res = await fetch(`/api/page-api/accounts/${accountId}/page-setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageIds: [String(capabilities.page_id)] }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        setRenewingToken(false);
        setRenewStatusText('');
        setRenewError(data?.error || `Không thể khởi động lấy lại token (${res.status}).`);
        return;
      }

      const syncId = String(data.sync_id || '');
      let ticks = 0;
      const pollOnce = async () => {
        ticks += 1;
        if (ticks > 90) {
          stopPolling();
          setRenewingToken(false);
          setRenewStatusText('');
          setRenewError('Quá thời gian chờ lấy lại token. Hãy kiểm tra cửa sổ Chrome hoặc Quản lý → Fanpage.');
          return;
        }
        try {
          const stRes = await fetch(`/api/page-api/sync-status?sync_id=${encodeURIComponent(syncId)}`);
          const stData = await stRes.json().catch(() => ({}));
          const job = stData?.job;
          if (!job) return;
          const progressText = job.message || job.step;
          if (progressText) setRenewStatusText(String(progressText));
          if (job.status === 'success' || job.status === 'done') {
            stopPolling();
            setRenewingToken(false);
            setRenewStatusText('');
            setRenewError('');
            window.dispatchEvent(new CustomEvent('crm:refresh-capabilities'));
          } else if (job.status === 'error' || job.status === 'cancelled') {
            stopPolling();
            setRenewingToken(false);
            setRenewStatusText('');
            setRenewError(job.error || job.message || 'Lấy lại token thất bại. Hãy mở Quản lý → Fanpage để kiểm tra.');
          }
        } catch (_) {
          // giữ poll ở nhịp kế tiếp nếu mạng chập chờn
        }
      };

      pollTimerRef.current = setInterval(pollOnce, 2000);
      pollOnce();
    } catch (_) {
      setRenewingToken(false);
      setRenewStatusText('');
      setRenewError('Lỗi kết nối máy chủ khi yêu cầu lấy lại token.');
    }
  };

  return (
    <>
      {draggingAttachment && (
        <div className="fixed inset-0 lg:absolute lg:inset-0 z-30 flex items-center justify-center rounded-xl border-2 border-dashed border-[var(--color-accent)] bg-[var(--color-bg-panel)]/95 text-sm font-semibold text-[var(--color-accent)] pointer-events-none">
          {attachment ? 'Gỡ file hiện tại trước khi thêm file mới' : 'Thả ảnh hoặc file vào đây'}
        </div>
      )}
      {senderIdentity?.name && (
        <div
          className="mb-2 flex min-w-0 items-center gap-2 rounded-lg border border-[var(--color-accent)]/20 bg-[var(--color-accent-subtle)] px-3 py-1.5"
          title={`Tin nhắn này sẽ được gửi bằng ${senderIdentity.name}${senderIdentity.id ? ` · ID ${senderIdentity.id}` : ''}`}
        >
          <span className="relative flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--color-accent)] text-[10px] font-extrabold text-[var(--color-text-on-accent)]">
            {String(senderIdentity.name).charAt(0).toUpperCase()}
            {senderIdentity.avatar_url && (
              <img
                src={senderIdentity.avatar_url}
                alt=""
                className="absolute inset-0 h-full w-full object-cover"
                onError={(event) => {
                  event.currentTarget.style.display = 'none';
                }}
              />
            )}
          </span>
          <span className="shrink-0 text-[11px] font-medium text-[var(--color-text-muted)]">Gửi bằng:</span>
          <strong className="min-w-0 truncate text-xs text-[var(--color-accent)]">{senderIdentity.name}</strong>
          {senderIdentity.id && (
            <span className="ml-auto shrink-0 rounded bg-[var(--color-bg-panel)] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[var(--color-text-secondary)]">
              #{String(senderIdentity.id).slice(-4)}
            </span>
          )}
        </div>
      )}
      {disabled && (
        <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-[var(--color-danger-subtle)] border border-[var(--color-danger)]/20 rounded-lg text-xs font-medium text-[var(--color-danger)] mb-2.5">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <WifiOff size={14} className="shrink-0" strokeWidth={1.75} />
            <span className="min-w-0 break-words">
              {renewingToken && renewStatusText
                ? renewStatusText
                : (renewError || disabledReason)}
            </span>
          </div>
          {canRenewPageToken && (
            <button
              type="button"
              onClick={handleRenewPageToken}
              disabled={renewingToken}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-[var(--color-danger)] text-white hover:opacity-90 transition-opacity shrink-0 cursor-pointer disabled:opacity-60 disabled:cursor-wait"
              title="Tự động mở Meta Developers trên Chrome để lấy lại Page Access Token cho Fanpage này"
            >
              <RefreshCw size={12} strokeWidth={2.2} className={renewingToken ? 'animate-spin' : ''} />
              {renewingToken ? 'Đang lấy lại...' : 'Lấy lại token'}
            </button>
          )}
        </div>
      )}

      {error && (
        <div role="alert" className="flex items-center justify-between px-3 py-2 bg-[var(--color-danger-subtle)] border border-[var(--color-danger)]/20 rounded-lg text-xs text-[var(--color-danger)] mb-2.5">
          <span className="flex items-center gap-1.5">
            <AlertCircle size={14} strokeWidth={1.75} /> {error}
          </span>
          <button
            type="button"
            onClick={() => setError(null)}
            className="text-xs underline focus-visible:ring-2 focus-visible:ring-[var(--color-danger)] rounded"
          >
            Đóng
          </button>
        </div>
      )}

      <AttachmentPreview
        attachment={attachment}
        uploading={uploadingAttachment}
        removing={removingAttachment}
        onRemove={removeAttachment}
      />
    </>
  );
}
