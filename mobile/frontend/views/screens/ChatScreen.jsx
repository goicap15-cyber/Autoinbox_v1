import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiFetch, apiJson, apiUpload, uid } from '../../services/api.js';
import { pageColor } from '../../utils/pageColor.js';
import { emitSendMessage } from '../../controllers/useMobileSocket.js';
import { fmtDay, fmtRemaining, fmtTime, lastCustomerMessageTs, msgTimestamp, replyWindow } from '../../utils/time.js';

function keyOf(m) {
  if (m.client_message_id) return `c:${m.client_message_id}`;
  if (m.fb_message_id) return `f:${m.fb_message_id}`;
  return `i:${m.id}`;
}

function mergeMessages(prev, incoming) {
  const indexByKey = new Map(prev.map((m, i) => [keyOf(m), i]));
  const next = [...prev];
  for (const m of incoming) {
    const i = indexByKey.get(keyOf(m));
    if (i >= 0) {
      next[i] = { ...next[i], ...m, pending: false, failed: null };
    } else {
      indexByKey.set(keyOf(m), next.length);
      next.push(m);
    }
  }
  return next;
}

function usableMediaUrl(row) {
  const url = row.media_url || '';
  return url.startsWith('/') || url.startsWith('http') ? url : null;
}

function fmtSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

// Bộ emoji dùng thường gặp trong tư vấn bán hàng — đủ gọn để không cần thư viện ngoài
const EMOJIS = [
  '😀', '😁', '😂', '🤣', '😊', '😇', '🙂', '😉', '😍', '🥰', '😘', '🤗',
  '🤔', '🤨', '😐', '😴', '🥱', '😔', '😢', '😭', '😤', '😡', '🤯', '😱',
  '🥳', '🤩', '😋', '🤤', '😅', '😎', '🥺', '🙈', '👍', '👎', '👌', '✌️',
  '🤝', '🙏', '💪', '👏', '🙋', '👋', '❤️', '🧡', '💛', '💚', '💙', '💜',
  '🖤', '💔', '💯', '🔥', '⭐', '✨', '⚡', '🎉', '🎊', '🎁', '🛒', '🛍️',
  '💰', '💵', '💳', '📈', '📦', '🚚', '⏰', '⏳', '📅', '✅', '❌', '❗',
  '❓', '💡', '📷', '📞', '📱', '💬', '📧', '🔗', '🏠', '🏢', '🔧', '🛠️',
  '🧱', '🏗️', '🎨', '🌿', '🌸', '🌹', '🍀', '☀️', '🌙', '🌈', '☕', '🍚',
  '🍜', '🍰', '🍺', '🚗', '✈️', '🐶', '🐱', '🌙'
];

const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

function ComposerIconBtn({ label, onClick, disabled, children, busy }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-slate-500 active:bg-slate-200 disabled:opacity-40 ${busy ? 'animate-pulse text-sky-600' : ''}`}
    >
      {children}
    </button>
  );
}

function MessageBubble({ m }) {
  const outgoing = Number(m.is_outgoing) === 1;
  const mediaUrl = usableMediaUrl(m);
  const mediaType = m.media_type || 'text';
  const hasMedia = mediaType !== 'text' && mediaType !== 'call';
  return (
    <div className={`flex ${outgoing ? 'justify-end' : 'justify-start'}`}>
      <div
        className={`max-w-[80%] rounded-2xl px-3 py-2 text-[15px] leading-snug shadow-sm ${
          outgoing
            ? 'rounded-br-md bg-sky-600 text-white'
            : 'rounded-bl-md border border-slate-200 bg-white text-slate-900'
        } ${m.pending ? 'opacity-60' : ''} ${m.failed ? 'border border-red-400' : ''}`}
      >
        {hasMedia && mediaUrl && mediaType === 'image' ? (
          <img src={mediaUrl} alt={m.media_name || 'Đính kèm'} className="mb-1 max-h-64 rounded-lg" />
        ) : null}
        {hasMedia && mediaUrl && mediaType === 'video' ? (
          <video src={mediaUrl} controls className="mb-1 max-h-64 rounded-lg" />
        ) : null}
        {hasMedia && mediaType !== 'image' && mediaType !== 'video' && (mediaUrl || m.media_name) ? (
          <div className={`mb-1 rounded-lg px-2 py-1 text-xs ${outgoing ? 'bg-white/20' : 'bg-slate-100 text-slate-500'}`}>
            📎 {m.media_name || '[Đính kèm]'}
          </div>
        ) : null}
        {hasMedia && !mediaUrl && !m.media_name ? (
          <div className={`mb-1 rounded-lg px-2 py-1 text-xs ${outgoing ? 'bg-white/20' : 'bg-slate-100 text-slate-500'}`}>
            [Đính kèm {mediaType}]
          </div>
        ) : null}
        {m.content ? <div className="whitespace-pre-wrap break-words">{m.content}</div> : null}
        {m.failed ? <div className="mt-1 text-xs text-red-100">{m.failed}</div> : null}
        <div className={`mt-0.5 text-right text-[10px] ${outgoing ? 'text-sky-100' : 'text-slate-400'}`}>
          {m.pending && !m.failed ? 'Đang gửi…' : fmtTime(msgTimestamp(m))}
        </div>
      </div>
    </div>
  );
}

export default function ChatScreen({ thread, connected, socketRef, lastEvent, onBack }) {
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [now, setNow] = useState(Date.now());
  const [panel, setPanel] = useState(null); // 'emoji' | 'templates' | null
  const [templates, setTemplates] = useState([]);
  const [attachment, setAttachment] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [fileErr, setFileErr] = useState('');
  const [extOnline, setExtOnline] = useState(null);
  const listRef = useRef(null);
  const nearBottomRef = useRef(true);
  const draftRef = useRef(null);
  const imageInputRef = useRef(null);
  const fileInputRef = useRef(null);
  const threadId = thread.id;
  // Hội thoại cá nhân: không có cửa sổ 24h của Page — gửi cuối vẫn qua extension trên máy PC
  const isPersonal = thread.sourceType === 'personal_messenger';

  const load = useCallback(async () => {
    try {
      const rows = await apiJson(`/api/threads/${encodeURIComponent(threadId)}/messages`);
      setMessages(Array.isArray(rows) ? rows : []);
      setError('');
    } catch (err) {
      if (err.code !== 'AUTH_EXPIRED') setError(err.message || 'Không thể tải tin nhắn.');
    } finally {
      setLoading(false);
    }
  }, [threadId]);

  useEffect(() => {
    setLoading(true);
    nearBottomRef.current = true;
    setPanel(null);
    setAttachment(null);
    setFileErr('');
    load();
    apiFetch(`/api/threads/${encodeURIComponent(threadId)}/unread`, {
      method: 'POST',
      body: JSON.stringify({ unread: 0 })
    }).catch(() => {});
  }, [load, threadId]);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    apiJson('/api/quick-templates').then((rows) => {
      if (!cancelled) setTemplates(Array.isArray(rows) ? rows : []);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // Hội thoại cá nhân: trạng thái máy trực theo account của thread (chrome extension PC)
  useEffect(() => {
    if (!isPersonal) return;
    let cancelled = false;
    apiJson('/api/accounts').then((list) => {
      if (cancelled) return;
      const acc = (Array.isArray(list) ? list : []).find((a) => String(a.id) === String(thread.accountId));
      setExtOnline(acc ? Boolean(acc.is_extension_connected) : null);
    }).catch(() => {
      if (!cancelled) setExtOnline(null);
    });
    return () => { cancelled = true; };
  }, [isPersonal, thread.accountId]);

  useEffect(() => {
    if (!lastEvent) return;
    const { event, payload } = lastEvent;
    if (payload?.thread_id && String(payload.thread_id) !== String(threadId)) return;
    if (event === 'NEW_MESSAGE') {
      setMessages((prev) => mergeMessages(prev, [payload]));
    } else if (event === 'THREAD_MESSAGES_UPDATED' && Array.isArray(payload?.messages)) {
      setMessages((prev) => {
        const knownIds = new Set(payload.messages.map(keyOf));
        const keptPendings = prev.filter((m) => m.pending && m.client_message_id && !knownIds.has(`c:${m.client_message_id}`));
        return [...payload.messages, ...keptPendings];
      });
    } else if (event === 'MESSAGE_SEND_FAILED' || event === 'SEND_ERROR') {
      const cmid = payload?.client_message_id;
      if (cmid) {
        setMessages((prev) => prev.map((m) => (
          m.client_message_id === cmid ? { ...m, pending: false, failed: payload.error || 'Gửi thất bại.' } : m
        )));
      }
    }
  }, [lastEvent, threadId]);

  useEffect(() => {
    if (!nearBottomRef.current) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, loading]);

  // Ô nhập kiểu Messenger: tự giãn theo nội dung, chặn ở ~5 dòng
  useEffect(() => {
    const el = draftRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 112)}px`;
  }, [draft]);

  const lastCustomerTs = useMemo(() => lastCustomerMessageTs(messages), [messages]);
  const window_ = useMemo(() => replyWindow(lastCustomerTs, now), [lastCustomerTs, now]);

  const insertIntoDraft = (text) => {
    setDraft((prev) => (prev ? `${prev} ${text}` : text));
  };

  const pickAndUpload = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setFileErr('');
    if (file.size > MAX_UPLOAD_BYTES) {
      setFileErr('File tối đa 25MB.');
      return;
    }
    const fd = new FormData();
    fd.append('file', file, file.name);
    setUploading(true);
    apiUpload(`/api/threads/${encodeURIComponent(threadId)}/outbound-attachments`, fd)
      .then((data) => {
        const att = data?.attachment;
        if (att) {
          setAttachment({
            id: att.id,
            name: att.safe_name || att.original_name || file.name,
            size: att.byte_size,
            mediaType: att.media_type,
            previewUrl: att.preview_url || null
          });
        }
      })
      .catch((err) => {
        if (err.code !== 'AUTH_EXPIRED') {
          setFileErr(err?.message && err.message !== 'null' ? err.message : 'Không thể tải file lên.');
        }
      })
      .finally(() => setUploading(false));
  };

  const removeAttachment = () => {
    const att = attachment;
    setAttachment(null);
    if (att) {
      apiFetch(`/api/threads/${encodeURIComponent(threadId)}/outbound-attachments/${encodeURIComponent(att.id)}`, {
        method: 'DELETE'
      }).catch(() => {});
    }
  };

  const send = () => {
    const content = draft.trim();
    if ((!content && !attachment) || !connected) return;
    const clientMessageId = uid();
    setDraft('');
    nearBottomRef.current = true;
    setMessages((prev) => [
      ...prev,
      {
        client_message_id: clientMessageId,
        content,
        is_outgoing: 1,
        media_type: attachment?.mediaType || 'text',
        media_url: attachment?.previewUrl || null,
        media_name: attachment?.name || null,
        timestamp_ms: Date.now(),
        pending: true
      }
    ]);
    emitSendMessage(socketRef.current, { threadId, content, clientMessageId, attachmentId: attachment?.id || null });
    setAttachment(null);
  };

  return (
    <div className="flex h-dvh flex-col bg-slate-50">
      <header className="safe-top flex items-center gap-2 border-b border-slate-200 bg-white px-2 pb-2">
        <button
          type="button"
          onClick={onBack}
          aria-label="Quay lại"
          className="rounded-full p-2 text-slate-600 active:bg-slate-100"
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold text-slate-900">{thread.name}</div>
          <div className="flex items-center gap-1 truncate text-[11px] text-slate-400">
            {thread.pageName ? (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: pageColor(thread.pageId) }} />
            ) : null}
            <span className="truncate">{thread.pageName || (isPersonal ? 'Cá nhân' : 'Fanpage')}</span>
            {!isPersonal && window_.status === 'expired' ? <span className="shrink-0">· ngoài cửa sổ 24h</span> : null}
            {isPersonal && extOnline === true ? <span className="shrink-0">· máy trực đang chạy</span> : null}
            {isPersonal && extOnline === false ? <span className="shrink-0 text-amber-600">· máy trực ngắt</span> : null}
          </div>
        </div>
        <span className={`mr-2 inline-block h-2 w-2 rounded-full ${connected ? 'bg-emerald-500' : 'bg-red-500'}`} />
      </header>

      <main
        ref={listRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
        }}
        className="no-scrollbar flex-1 space-y-2 overflow-y-auto px-3 py-3"
      >
        {loading ? (
          <div className="py-10 text-center text-sm text-slate-400">Đang tải tin nhắn…</div>
        ) : error ? (
          <div className="py-10 text-center">
            <div className="mb-3 text-sm text-red-500">{error}</div>
            <button type="button" onClick={load} className="rounded-full bg-sky-600 px-4 py-2 text-sm font-medium text-white">
              Thử lại
            </button>
          </div>
        ) : (
          (() => {
            const rendered = [];
            let lastDay = '';
            for (const m of messages) {
              const ts = msgTimestamp(m);
              const day = ts ? fmtDay(ts) : '';
              if (day && day !== lastDay) {
                rendered.push(
                  <div key={`d-${day}-${ts}`} className="flex justify-center py-1">
                    <span className="rounded-full bg-slate-200 px-3 py-1 text-[11px] text-slate-500">{day}</span>
                  </div>
                );
                lastDay = day;
              }
              rendered.push(<MessageBubble key={keyOf(m)} m={m} />);
            }
            if (!rendered.length) {
              rendered.push(
                <div key="empty" className="py-10 text-center text-sm text-slate-400">Chưa có tin nhắn nào.</div>
              );
            }
            return rendered;
          })()
        )}
      </main>

      <footer className="safe-bottom border-t border-slate-200 bg-white px-3 pt-2">
        {isPersonal ? (
          extOnline === false ? (
            <div className="pb-1 text-[11px] text-amber-600">
              Máy trực chưa kết nối — tin sẽ gửi khi Chrome trên máy PC bật lại.
            </div>
          ) : null
        ) : window_.status === 'open' ? (
          <div className="pb-1 text-[11px] text-emerald-600">
            Cửa sổ 24h còn {fmtRemaining(window_.remainingMs)}
          </div>
        ) : window_.status === 'expired' ? (
          <div className="pb-1 text-[11px] text-amber-600">
            Ngoài cửa sổ 24h — tin sẽ gửi qua máy trực, cần máy CRM đang bật Chrome.
          </div>
        ) : null}

        {panel === 'emoji' ? (
          <div className="mb-2 rounded-xl border border-slate-200 bg-white p-2">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500">Emoji</span>
              <button type="button" onClick={() => setPanel(null)} aria-label="Đóng" className="rounded-full p-1 text-slate-400 active:bg-slate-100">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="grid max-h-44 grid-cols-8 gap-1 overflow-y-auto">
              {EMOJIS.map((e, i) => (
                <button
                  key={`${e}-${i}`}
                  type="button"
                  onClick={() => insertIntoDraft(e)}
                  className="rounded-lg py-1 text-xl active:bg-slate-100"
                >
                  {e}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {panel === 'templates' ? (
          <div className="mb-2 rounded-xl border border-slate-200 bg-white p-2">
            <div className="mb-1 flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500">Mẫu nhanh</span>
              <button type="button" onClick={() => setPanel(null)} aria-label="Đóng" className="rounded-full p-1 text-slate-400 active:bg-slate-100">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12" /></svg>
              </button>
            </div>
            <div className="max-h-44 space-y-1 overflow-y-auto">
              {templates.length === 0 ? (
                <div className="py-3 text-center text-xs text-slate-400">Chưa có mẫu nhanh nào (tạo trên app PC).</div>
              ) : templates.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => { insertIntoDraft(t.content); setPanel(null); }}
                  className="w-full rounded-lg bg-slate-50 px-2.5 py-2 text-left active:bg-slate-200"
                >
                  <div className="truncate text-[13px] font-medium text-slate-800">{t.title || t.content}</div>
                  {t.title && t.content ? (
                    <div className="truncate text-[11px] text-slate-400">{t.content}</div>
                  ) : null}
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {attachment ? (
          <div className="mb-2 flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 p-2">
            {attachment.previewUrl && attachment.mediaType === 'image' ? (
              <img src={attachment.previewUrl} alt="" className="h-10 w-10 rounded-lg object-cover" />
            ) : (
              <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-slate-200 text-lg">📎</div>
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium text-slate-800">{attachment.name}</div>
              <div className="text-[11px] text-slate-400">{fmtSize(attachment.size)}</div>
            </div>
            <button type="button" onClick={removeAttachment} aria-label="Bỏ đính kèm" className="rounded-full p-1.5 text-slate-400 active:bg-slate-200">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M18 6L6 18M6 6l12 12" /></svg>
            </button>
          </div>
        ) : null}

        {fileErr ? <div className="pb-1 text-[11px] text-red-500">{fileErr}</div> : null}

        <div className="flex items-end gap-1 pb-2">
          <div className="flex shrink-0 items-center pb-0.5">
            <ComposerIconBtn label="Gửi ảnh" busy={uploading} disabled={uploading} onClick={() => imageInputRef.current?.click()}>
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" /><circle cx="8.5" cy="8.5" r="1.5" /><polyline points="21 15 16 10 5 21" />
              </svg>
            </ComposerIconBtn>
            <ComposerIconBtn label="Gửi file" busy={uploading} disabled={uploading} onClick={() => fileInputRef.current?.click()}>
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              </svg>
            </ComposerIconBtn>
            <ComposerIconBtn label="Mẫu nhanh" onClick={() => setPanel(panel === 'templates' ? null : 'templates')}>
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
              </svg>
            </ComposerIconBtn>
            <ComposerIconBtn label="Emoji" onClick={() => setPanel(panel === 'emoji' ? null : 'emoji')}>
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="10" /><path d="M8 14s1.5 2 4 2 4-2 4-2" /><line x1="9" y1="9" x2="9.01" y2="9" /><line x1="15" y1="9" x2="15.01" y2="9" />
              </svg>
            </ComposerIconBtn>
          </div>
          <div className="min-w-0 flex-1 rounded-[20px] bg-slate-100 focus-within:bg-slate-200/60">
            <textarea
              ref={draftRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              rows={1}
              placeholder={connected ? 'Nhập tin nhắn…' : 'Mất kết nối máy chủ…'}
              className="block max-h-28 w-full resize-none bg-transparent px-3.5 py-2 text-[15px] leading-5 text-slate-900 outline-none placeholder:text-slate-400"
            />
          </div>
          <button
            type="button"
            onClick={send}
            disabled={(!draft.trim() && !attachment) || !connected}
            aria-label="Gửi"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-sky-600 text-white disabled:opacity-40"
          >
            <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor">
              <path d="M3.4 20.4l17.45-7.48a1 1 0 0 0 0-1.84L3.4 3.6a.993.993 0 0 0-1.39.91L2 9.12c0 .5.37.93.87.99L17 12 2.87 13.88c-.5.07-.87.5-.87 1l.01 4.61c0 .71.73 1.2 1.39.91z" />
            </svg>
          </button>
        </div>

        <input ref={imageInputRef} type="file" accept="image/*" className="hidden" onChange={pickAndUpload} />
        <input ref={fileInputRef} type="file" className="hidden" onChange={pickAndUpload} />
      </footer>
    </div>
  );
}
