import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Volume2, FileText, Download, X, Play, ImageOff, RefreshCw } from 'lucide-react';

export default function MediaViewer({ mediaType, mediaUrl, localMediaPath, messageId = null, threadId = null }) {
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);
  const [overrideUrl, setOverrideUrl] = useState(null);
  const [imgStatus, setImgStatus] = useState('idle'); // 'idle' | 'refreshing' | 'failed'
  const [errorHint, setErrorHint] = useState('');
  const autoRetriedRef = useRef(false);
  const refreshedAttemptedRef = useRef(false);

  const baseUrl = localMediaPath || mediaUrl;
  const displayUrl = overrideUrl || baseUrl;

  useEffect(() => {
    setOverrideUrl(null);
    setImgStatus('idle');
    setErrorHint('');
    autoRetriedRef.current = false;
    refreshedAttemptedRef.current = false;
  }, [localMediaPath, mediaUrl, messageId]);

  useEffect(() => {
    if (!isLightboxOpen) return;
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setIsLightboxOpen(false);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isLightboxOpen]);

  const triggerRefresh = async () => {
    if (!threadId || !messageId) {
      setImgStatus('failed');
      return;
    }
    setImgStatus('refreshing');
    setErrorHint('');
    try {
      const res = await fetch(
        `/api/threads/${encodeURIComponent(String(threadId))}/messages/${encodeURIComponent(String(messageId))}/refresh-media`,
        { method: 'POST' }
      );
      const data = await res.json().catch(() => ({}));
      const nextRaw = data?.message?.local_media_path || data?.message?.media_url || null;
      if (res.ok && data?.success && nextRaw) {
        const busted = (nextRaw === displayUrl && nextRaw.startsWith('/data/'))
          ? `${nextRaw}${nextRaw.includes('?') ? '&' : '?'}t=${Date.now()}`
          : nextRaw;
        refreshedAttemptedRef.current = true;
        setOverrideUrl(busted);
        setImgStatus('idle');
        setErrorHint('');
      } else {
        setImgStatus('failed');
        setErrorHint(data?.error || (!res.ok ? `Không thể tải lại ảnh (HTTP ${res.status}).` : ''));
      }
    } catch (_) {
      setImgStatus('failed');
      setErrorHint('Lỗi kết nối máy chủ khi tải lại ảnh.');
    }
  };

  const handleImageError = () => {
    if (!autoRetriedRef.current && threadId && messageId) {
      autoRetriedRef.current = true;
      triggerRefresh();
      return;
    }
    if (refreshedAttemptedRef.current) {
      setErrorHint('Ảnh trả về không hợp lệ hoặc không thể hiển thị.');
    }
    setImgStatus('failed');
  };

  // Keep the existing video hydration path intact, but do not render a
  // synthetic message while Facebook has not exposed playable media yet.
  // The real video bubble appears automatically when media_url/local path is
  // backfilled by the existing hydration flow.
  if (!displayUrl) {
    if (mediaType === 'video') {
      return (
        <div className="mt-2 p-3 bg-[var(--color-bg-elevated)] rounded-lg border border-[var(--color-border)] flex items-center gap-2.5 max-w-xs text-xs text-[var(--color-text-secondary)]">
          <div className="w-4 h-4 rounded-full border-2 border-[var(--color-accent)] border-t-transparent animate-spin shrink-0" />
          <span>Đang đồng bộ video...</span>
        </div>
      );
    }
    return null;
  }

  const inferredImage = /\.(png|jpg|jpeg|webp|gif|bmp)(\?.*)?$/i.test(displayUrl)
    || (typeof displayUrl === 'string' && displayUrl.startsWith('data:image/'));
  const isImg = mediaType === 'image' || (mediaType !== 'video' && inferredImage);

  if (isImg) {
    if (imgStatus === 'refreshing') {
      return (
        <div className="my-0.5 flex items-center gap-2 px-3 py-2.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-elevated)] text-xs text-[var(--color-text-secondary)] max-w-[260px]">
          <RefreshCw size={14} className="animate-spin text-[var(--color-accent)] shrink-0" strokeWidth={2} />
          <span>Đang tải lại ảnh...</span>
        </div>
      );
    }

    if (imgStatus === 'failed') {
      return (
        <div className="my-0.5 flex items-center gap-2.5 px-3 py-2.5 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-elevated)] text-[var(--color-text-secondary)] max-w-[280px]">
          <ImageOff size={16} className="text-[var(--color-text-muted)] shrink-0" strokeWidth={1.75} />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-[var(--color-text-primary)]">Không tải được ảnh</div>
            <div className="text-[11px] text-[var(--color-text-muted)] leading-snug break-words">
              {errorHint || 'Link ảnh đã hết hạn hoặc không còn khả dụng.'}
            </div>
          </div>
          {threadId && messageId && (
            <button
              type="button"
              onClick={triggerRefresh}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold bg-[var(--color-accent-subtle)] text-[var(--color-accent)] hover:opacity-90 transition-opacity shrink-0 cursor-pointer"
              title="Thử tải lại ảnh từ Facebook"
              aria-label="Tải lại ảnh"
            >
              <RefreshCw size={11} strokeWidth={2} />
              <span>Tải lại</span>
            </button>
          )}
        </div>
      );
    }

    const lightboxNode = isLightboxOpen && typeof document !== 'undefined'
      ? createPortal(
          <div
            className="fixed inset-0 bg-[var(--color-overlay)] z-[9999] flex items-center justify-center p-4 fade-in"
            role="dialog"
            aria-modal="true"
            onClick={(event) => {
              event.stopPropagation();
              setIsLightboxOpen(false);
            }}
          >
            <div
              className="relative max-w-4xl max-h-[90vh]"
              onClick={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                className="absolute -top-10 right-0 text-white hover:text-[var(--color-danger)] p-2 cursor-pointer"
                onClick={(event) => {
                  event.stopPropagation();
                  setIsLightboxOpen(false);
                }}
                aria-label="Đóng ảnh"
              >
                <X size={24} />
              </button>
              <img src={displayUrl} alt="Xem ảnh phóng to" className="max-w-full max-h-[85vh] rounded-lg shadow-2xl object-contain" />
            </div>
          </div>,
          document.body
        )
      : null;

    return (
      <div className="my-0.5">
        <img
          src={displayUrl}
          alt="Ảnh đính kèm"
          onError={handleImageError}
          className="max-w-xs max-h-60 rounded-lg object-cover cursor-pointer hover:opacity-90 transition-opacity border border-[var(--color-border)]"
          onClick={(event) => {
            event.stopPropagation();
            setIsLightboxOpen(true);
          }}
        />
        {lightboxNode}
      </div>
    );
  }

  if (mediaType === 'video') {
    // Facebook may expose only the video poster while the playable stream is
    // a page-scoped blob URL. Keep that incoming video visible as a thumbnail
    // instead of passing image bytes to the video decoder.
    if (inferredImage) {
      return React.createElement(
        'a',
        { href: displayUrl, target: '_blank', rel: 'noopener noreferrer', className: 'relative block mt-2 max-w-xs overflow-hidden rounded-lg border border-[var(--color-border)] shadow-sm' },
        React.createElement('img', { src: displayUrl, alt: 'Video thumbnail', className: 'block w-full max-h-60 object-cover' }),
        React.createElement(
          'span',
          { className: 'absolute inset-0 flex items-center justify-center bg-black/20' },
          React.createElement('span', { className: 'w-11 h-11 rounded-full bg-black/65 text-white flex items-center justify-center' },
            React.createElement(Play, { size: 22, fill: 'currentColor' }))
        )
      );
    }
    return (
      <div className="rounded-2xl overflow-hidden max-w-[280px] bg-black shadow-md border border-[var(--color-border)] my-0.5">
        <video
          controls
          playsInline
          preload="metadata"
          className="w-full max-h-[380px] object-contain block bg-black"
        >
          <source src={displayUrl} type="video/mp4" />
          Trình duyệt không hỗ trợ phát video này.
        </video>
      </div>
    );
  }

  if (mediaType === 'voice') {
    return (
      <div className="mt-2 p-3 bg-[var(--color-bg-elevated)] rounded-lg border border-[var(--color-border)] flex items-center gap-3 max-w-xs">
        <Volume2 className="text-[var(--color-accent)]" size={20} strokeWidth={1.75} />
        <audio controls className="w-full h-8">
          <source src={displayUrl} />
          Trình duyệt không hỗ trợ phát voice note.
        </audio>
      </div>
    );
  }

  return (
    <div className="mt-2 p-3 bg-[var(--color-bg-elevated)] rounded-lg border border-[var(--color-border)] flex items-center justify-between gap-3 max-w-xs">
      <div className="flex items-center gap-2 overflow-hidden">
        <FileText className="text-[var(--color-text-muted)] shrink-0" size={20} strokeWidth={1.75} />
        <span className="text-xs text-[var(--color-text-secondary)] truncate">Tệp đính kèm</span>
      </div>
      <a
        href={displayUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="p-1.5 bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-[var(--color-text-on-accent)] rounded-md transition-colors"
        aria-label="Tải tệp"
      >
        <Download size={14} strokeWidth={1.75} />
      </a>
    </div>
  );
}
