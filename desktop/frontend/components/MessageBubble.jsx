import React, { useEffect, useState } from 'react';
import { AlertTriangle, Check, CheckCheck, RefreshCw, Loader2, Phone, Video, PhoneMissed, PhoneCall, PhoneIncoming } from 'lucide-react';
import MediaViewer from './MediaViewer.jsx';
import { getMessageDisplayTime, isConfirmedOutgoing } from '../utils/messageTimestampPresentation.js';

const AVATAR_COLORS = ['#3b82f6', '#8b5cf6', '#10b981', '#ec4899', '#f97316', '#14b8a6', '#6366f1', '#ef4444'];

function pickAvatarColor(value) {
  const text = String(value || 'K');
  const total = [...text].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return AVATAR_COLORS[total % AVATAR_COLORS.length];
}

function IncomingAvatar({ url, initial, color, threadId, size = 'md' }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url, threadId]);

  const sizeClass = size === 'sm'
    ? 'w-4 h-4 text-[7px]'
    : 'w-8 h-8 text-xs';

  if (url && !failed) {
    const source = String(url).startsWith('/api/') || /^https?:/i.test(String(url))
      ? String(url)
      : `/api/avatars/${String(url)}`;
    return (
      <img
        key={`${threadId || ''}:${source}`}
        src={source}
        alt=""
        loading="lazy"
        decoding="async"
        className={`${sizeClass} rounded-full object-cover border border-[var(--color-border)] shadow-sm`}
        onError={() => setFailed(true)}
      />
    );
  }

  return (
    <div
      className={`${sizeClass} rounded-full flex items-center justify-center text-[var(--color-text-on-accent)] font-semibold shadow-sm`}
      style={{ backgroundColor: color }}
    >
      {initial}
    </div>
  );
}

// Biến URL trong nội dung tin nhắn thành liên kết bấm được (mở bằng trình
// duyệt hệ thống qua setWindowOpenHandler của Electron). Yêu cầu 2026-09-18:
// khách/operator gửi link facebook.com/share/v/... chỉ hiện chữ, không bấm được.
const CRM_URL_RE = /((?:https?:\/\/|www\.)[^\s<>"']+)/gi;
function renderRichContent(text) {
  const str = String(text || '');
  const parts = [];
  let last = 0;
  let key = 0;
  let match;
  CRM_URL_RE.lastIndex = 0;
  while ((match = CRM_URL_RE.exec(str)) !== null) {
    let raw = match[0];
    // Tách dấu câu cuối (dấu chấm/dấu ngoặc sau link không thuộc link)
    const trail = raw.match(/[.,;:!?)\]]+$/);
    const trailing = trail ? trail[0] : '';
    if (trailing) raw = raw.slice(0, raw.length - trailing.length);
    if (match.index > last) parts.push(str.slice(last, match.index));
    const href = /^https?:\/\//i.test(raw) ? raw : 'https://' + raw;
    // URL dai rat de bubble bi xuong dong lung tung (nhin tach roia). Hien thi
    // rut gon o giua (gio…cuoi) - link that van nguyen ven khi bam.
    const display = raw.length > 52
      ? raw.slice(0, 34).replace(/^https?:\/\//i, '') + '…' + raw.slice(-14)
      : raw;
    parts.push(
      <a
        key={`lnk-${key++}`}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={href}
        onClick={(event) => {
          event.preventDefault();
          try { window.open(href, '_blank'); } catch (_) {}
        }}
        className="inline underline underline-offset-2 font-medium hover:opacity-80 cursor-pointer"
      >
        {display}
      </a>
    );
    if (trailing) parts.push(trailing);
    last = match.index + match[0].length;
  }
  if (last < str.length) parts.push(str.slice(last));
  return parts;
}

function MessageBubble({ msg, activeThread, onRetry, isLastSeenByCustomer = false }) {
  const [isTimePinned, setIsTimePinned] = useState(false);
  // is_outgoing flag la nguon chan ly chinh. sender_type 'staff'/'ai' chi la go y phu
  // - KHONG duoc dung standalone vi khach hang cung co the bi gan sender_type sai boi extension.
  const hasExplicitOutgoing = msg.is_outgoing === true || msg.is_outgoing === 1
    || String(msg.is_outgoing || '').toLowerCase() === 'true'
    || String(msg.is_outgoing || '') === '1';
  const isBoolOutgoing = hasExplicitOutgoing
    || msg.from === 'me'
    || (!hasExplicitOutgoing && msg.is_outgoing !== false && msg.is_outgoing !== 0
        && (msg.sender_type === 'staff' || msg.sender_type === 'ai'));
  // Fix B (server) giữ is_outgoing=1 cho outgoing "yếu chứng" và chỉ đánh
  // direction pending chờ confirm — render như tin đi, đừng lật sang cột khách.
  const isPendingDirection = msg.direction_status === 'pending' && !isBoolOutgoing;
  const isOutgoing = isConfirmedOutgoing(msg) || Boolean(isBoolOutgoing);
  const isUnsent = Boolean(msg.is_unsent || msg.unsent);
  const content = msg.content || msg.text_content || msg.text || msg.message || '';
  const senderName = msg.sender_name || (isOutgoing ? (msg.is_ai || msg.sender_type === 'ai' ? 'AI' : 'Bạn') : activeThread?.contact_name || 'Khách hàng');
  // Persisted delivery_status is authoritative. A stale optimistic status can
  // remain 'pending' after the backend has confirmed the Messenger media.
  const status = msg.delivery_status || msg.status || (msg.is_failed ? 'failed' : msg.is_sending ? 'sending' : 'sent');
  // 'Đã xem': tin đi của operator có id <= mốc last_seen_message_id mà
  // extension bắt được từ DOM hội thoại đang mở trên tab Facebook.
  const seenUpTo = Number(activeThread?.last_seen_message_id || 0);
  const isSeenByCustomer = isOutgoing
    && seenUpTo > 0
    && Number(msg.id) > 0
    && Number(msg.id) <= seenUpTo
    && status !== 'sending' && status !== 'pending' && status !== 'failed';
  const displayTime = getMessageDisplayTime(msg);
  // Nhóm: tin đến kèm sender_name (tên thành viên) khác tên nhóm -> render
  // tên + avatar riêng của người đó thay vì avatar tổng của thread. Avatar
  // thành viên chưa kịp tải (sender_avatar_url rỗng) thì bỏ trống để không
  // lỡ gán nhầm avatar nhóm cho thành viên.
  const isCleanAvatarUrl = (url) => Boolean(url && !/\/emoji\.php|\/rsrc\.php|\/images\/emoji|\/stickers\/|\/reaction/i.test(String(url)));
  const cleanSenderAvatar = isCleanAvatarUrl(msg.sender_avatar_url)
    ? msg.sender_avatar_url
    : (isCleanAvatarUrl(msg.sender_avatar) ? msg.sender_avatar : null);
  const isGroupMemberMessage = !isOutgoing
    && Boolean(String(msg.sender_name || '').trim())
    && String(msg.sender_name).trim() !== String(activeThread?.contact_name || '').trim();
  const avatarUrl = isGroupMemberMessage
    ? cleanSenderAvatar
    : (activeThread?.avatar_url || cleanSenderAvatar || msg.avatar_url);
  const avatarSeed = String(senderName || activeThread?.contact_name || '').trim();
  const avatarInitial = (Array.from(avatarSeed)[0] || 'K').toUpperCase();
  const avatarColor = pickAvatarColor(activeThread?.id || senderName);

  const lowerContent = content.toLowerCase();
  const mediaUrl = msg.media_url || msg.attachment?.preview_url || msg.attachment?.media_url || null;
  const mediaType = msg.media_type || msg.attachment?.media_type || null;
  const hasRenderableMedia = Boolean(
    msg.local_media_path || mediaUrl || msg.attachment_id ||
    Boolean(msg.attachment?.preview_url || msg.attachment?.media_url || msg.attachment?.local_media_path || msg.attachment?.id)
  );
  const hasCallText = /(?:cuộc gọi|gọi thoại|bỏ lỡ cuộc gọi|nhỡ cuộc|audio call|video call|missed call|missed audio|missed video|call ended)/i.test(content);
  const isCallMessage = Boolean(
    msg.media_type === 'call' ||
    (!hasRenderableMedia && (
      (msg.fb_message_id && String(msg.fb_message_id).startsWith('call_')) || hasCallText
    ))
  );
  const isMissedCall = lowerContent.includes('bỏ lỡ') || lowerContent.includes('nhỡ') || lowerContent.includes('missed');
  const isVideoCall = lowerContent.includes('video');

  const hasMedia = hasRenderableMedia;
  // Messenger can echo stale composer text as an image caption even though
  // CRM sent the image separately. Hide that transport artefact.
  // Facebook can surface a transport caption as a second text bubble beside an outgoing
  // image/video. The media bubble is the canonical representation in CRM.
  const isMediaPlaceholderText = (
    /^\s*\[?(?:Ảnh|Hình ảnh|Photo|Image|Video|Tệp|Tệp đính kèm|File|Sticker|Nhãn dán|Attachment|GIF|Mở ảnh|Xem ảnh|Open photo|View photo)\]?\s*$/i.test(String(content || '').trim()) ||
    /^\s*(?:Bạn\s+|You\s+)?(?:đã gửi|sent)\s+(?:một|\d+|a|an)?\s*(?:ảnh|hình ảnh|video|tệp|file|nhãn dán|sticker|photo|image|attachment)s?\.?\s*$/i.test(String(content || '').trim()) ||
    /^\s*(?:One|\d+)\s+rich\s+content\s+attachments?\s+attached\.?\s*$/i.test(String(content || '').trim()) ||
    /^\s*(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?(?:\d{1,2}:\d{2}(?:\s*(?:ch|sa|am|pm|chiều|sáng|tối))?|\d{1,2}\s*(?:ch|sa|am|pm|chiều|sáng|tối))\s*$/i.test(String(content || '').trim()) ||
    /^\s*(?:(?:Thứ\s*(?:[2-7]|Hai|Ba|Tư|Năm|Sáu|Bảy)|Chủ Nhật|T[2-7]|CN),?\s*)?(?:\d{1,2}(?::\d{2})?(?:\s*(?:ch|sa|am|pm))?\s+)?\d{1,2}\s+(?:Tháng|thg)\s+\d{1,2}(?:,?\s*\d{4})?\s*$/i.test(String(content || '').trim())
  );
  const visibleContent = (hasMedia && isMediaPlaceholderText) ? '' : content;
  // 2026-10-08: tin "X đã trả lời một quảng cáo." kéo từ Graph watcher chỉ là
  // text trơ — link bài quảng cáo bắt từ webhook messaging_referrals lúc mở
  // hội thoại (lưu trên thread). Có link thì render card bấm được thay text.
  const isAdNotice = !isOutgoing && !hasMedia && (
    /^\s*\S.{0,120}\sđã trả lời (?:một )?quảng cáo\.?\s*$/i.test(String(visibleContent || '').trim()) ||
    /^\s*\S.{0,120}?\sreplied to (?:an |your )?ad\b\.?\s*$/i.test(String(visibleContent || '').trim())
  );
  const threadAdLink = isAdNotice ? activeThread?.ad_post_link : null;
  const threadAdTitle = isAdNotice ? activeThread?.ad_title : null;
  const threadAdPhoto = isAdNotice ? activeThread?.ad_photo_url : null;
  const isLikeText = (content?.trim() === '👍' || /^(?:thích|like|biểu tượng thích)$/i.test(content?.trim() || '')) ||
                     (visibleContent?.trim() === '👍' || /^(?:thích|like|biểu tượng thích)$/i.test(visibleContent?.trim() || ''));
  const isQuickLike = !isCallMessage && !isUnsent && !hasMedia && isLikeText;
  const pollCard = (() => {
    if (msg?.poll_card && msg.poll_card.question) return msg.poll_card;
    const raw = String(content || '');
    if (!raw.startsWith('__CRM_POLL__')) return null;
    try {
      const parsed = JSON.parse(raw.slice('__CRM_POLL__'.length));
      return parsed && parsed.question ? parsed : null;
    } catch (_) {
      return null;
    }
  })();
  const isPollActivityNotice = !pollCard && !hasMedia && !isCallMessage && (
    /^(?:.+?)\s+(?:đã\s+(?:tạo|bình chọn(?:\s+cho)?|gỡ bình chọn(?:\s+cho)?|thay đổi bình chọn(?:\s+thành)?)|created\s+a\s+poll|voted\s+for|removed\s+(?:their\s+)?vote|changed\s+(?:their\s+)?vote)\b.*?(?:cuộc thăm dò ý kiến|in\s+the\s+poll|\bpoll\b)/i.test(String(visibleContent || '').trim()) ||
    /^(?:Cuộc thăm dò ý kiến của bạn|Your poll)\b/i.test(String(visibleContent || '').trim())
  );
  const isGroupActivityNotice = !pollCard && !hasMedia && !isCallMessage && !isPollActivityNotice && (
    /^.{1,80}\s+(?:đã xóa\s+.{1,80}\s+khỏi nhóm|đã thêm\s+.{1,80}\s+vào nhóm|đã rời khỏi nhóm|đã tạo nhóm|đã đặt tên nhóm|đã đổi tên nhóm|đã thay đổi ảnh nhóm|đã đổi chủ đề|đã thay đổi chủ đề|đã đặt biệt danh|đã đổi biệt danh|đã xóa biệt danh|đã đặt biểu tượng cảm xúc|đã ghim một tin nhắn|đã bỏ ghim một tin nhắn|đã chỉ định\s+.{1,80}\s+làm quản trị viên|đã gỡ quyền quản trị viên|removed\s+.{1,80}\s+from the group|added\s+.{1,80}\s+to the group|left the group|created the group|named the group|changed the group(?:\s+name|\s+photo)?|changed the theme|set the nickname|cleared the nickname|set the quick reaction|pinned a message|unpinned a message|made\s+.{1,80}\s+an admin|removed\s+.{1,80}\s+as an admin)\b/iu.test(String(visibleContent || '').trim())
  );
  // Tin TRẢ LỜI: khối trích dẫn tin gốc lấy từ DOM Messenger (extension bóc
  // "Tin nhắn gốc: ..." lưu reply_to_text). Render quote trong bubble như
  // Messenger thay vì để text gốc chảy thành tin ảo trùng (2026-10-15).
  const replyQuote = String(msg.reply_to_text || '').trim();
  const displayUrl = msg.local_media_path || mediaUrl || msg.attachment?.local_media_path || null;
  // Never render an empty placeholder bubble.
  // A valid bubble must carry visible content text, playable media (displayUrl), or a call payload.
  if (!visibleContent && !displayUrl && !isCallMessage && !isQuickLike && !pollCard) return null;
  if (/^(?:Các bạn không phải là bạn bè trên Facebook|You(?:'re| are) not friends on Facebook|Các bạn (?:chưa|không) kết nối trên Messenger)\.?$/i.test(String(visibleContent || '').trim())) {
    return null;
  }

  if (isGroupActivityNotice) {
    return (
      <div
        onClick={() => setIsTimePinned((current) => !current)}
        className="flex flex-col items-center justify-center my-1.5 px-4 text-center select-none cursor-pointer"
      >
        <p className="text-xs text-[var(--color-text-muted)] leading-relaxed max-w-[520px]">
          {String(visibleContent || '').trim()}
        </p>
        {isTimePinned && displayTime && (
          <span className="text-[11px] text-[var(--color-text-muted)] mt-0.5">{displayTime}</span>
        )}
      </div>
    );
  }

  if (isPollActivityNotice) {
    const rawNotice = String(visibleContent || '').trim();
    const actionMatch = rawNotice.match(/^(.*?)(\s*(?:Xem cuộc thăm dò ý kiến|View poll)\.?)$/i);
    const mainText = actionMatch ? actionMatch[1].trim() : rawNotice;
    const actionText = actionMatch ? actionMatch[2].trim() : '';
    return (
      <div
        onClick={() => setIsTimePinned((current) => !current)}
        className="flex flex-col items-center justify-center my-1.5 px-4 text-center select-none cursor-pointer"
      >
        <p className="text-xs text-[var(--color-text-muted)] leading-relaxed max-w-[520px]">
          <span>{mainText}</span>
          {actionText && (
            <>
              {' '}
              <button
                type="button"
                onClick={(event) => {
                  event.stopPropagation();
                  const url = activeThread?.thread_url;
                  if (url) {
                    try { window.open(url, '_blank'); } catch (_) {}
                  }
                }}
                className="text-[#0084ff] hover:underline font-medium cursor-pointer"
              >
                {actionText}
              </button>
            </>
          )}
        </p>
        {isTimePinned && displayTime && (
          <span className="text-[11px] text-[var(--color-text-muted)] mt-0.5">{displayTime}</span>
        )}
      </div>
    );
  }

  if (pollCard) {
    return (
      <div
        onClick={() => setIsTimePinned((current) => !current)}
        className="flex flex-col items-center justify-center my-2 px-4 select-none cursor-pointer"
      >
        <div className="bg-[#f0f2f5] dark:bg-white/10 text-[var(--color-text-primary)] rounded-2xl px-4 py-3 min-w-[240px] max-w-[300px] shadow-sm space-y-2.5">
          <div className="text-center font-semibold text-[13px] leading-snug">{pollCard.question}</div>
          <div className="space-y-2">
            {(pollCard.options || []).map((opt, idx) => (
              <div key={idx} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-xs font-medium">
                  <span className="truncate">{opt.label}</span>
                  {opt.votes != null && (
                    <span className="text-[11px] opacity-70 shrink-0">+{opt.votes}</span>
                  )}
                </div>
                <div className="h-1.5 w-full rounded-full bg-black/10 dark:bg-white/15 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-[#0084ff] transition-all"
                    style={{ width: opt.votes ? '65%' : '28%' }}
                  />
                </div>
              </div>
            ))}
          </div>
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              const url = activeThread?.thread_url;
              if (url) {
                try { window.open(url, '_blank'); } catch (_) {}
              }
            }}
            className="w-full py-1.5 px-3 rounded-lg bg-black/10 dark:bg-white/15 hover:bg-black/15 dark:hover:bg-white/20 text-xs font-semibold text-center transition-colors cursor-pointer"
          >
            {pollCard.buttonLabel || 'Bình chọn'}
          </button>
        </div>
        {isTimePinned && displayTime && (
          <span className="text-[11px] text-[var(--color-text-muted)] mt-1">{displayTime}</span>
        )}
      </div>
    );
  }

  return (
    <div
      onClick={() => setIsTimePinned((current) => !current)}
      className={`group flex ${isOutgoing ? 'justify-end' : 'justify-start'} items-end gap-2 cursor-pointer select-none`}
    >
      {!isOutgoing && (
        <div className="relative flex-shrink-0">
          <IncomingAvatar
            url={avatarUrl}
            initial={avatarInitial}
            color={avatarColor}
            threadId={activeThread?.id || msg.thread_id}
          />
        </div>
      )}

      <div className={`flex flex-col max-w-[min(78%,560px)] ${isOutgoing ? 'items-end' : 'items-start'}`}>
        {isGroupMemberMessage && (
          <span className="text-[11px] font-medium text-[var(--color-text-muted)] mb-0.5 ml-1 select-text">{senderName}</span>
        )}
        {Boolean(msg.is_edited) && (
          <span className={`text-[11px] font-normal text-[var(--color-text-muted)] mb-0.5 select-none ${isOutgoing ? 'mr-1' : 'ml-1'}`}>
            Đã chỉnh sửa
          </span>
        )}
        <div
          className={`message-bubble ${
            isQuickLike || (hasMedia && !visibleContent)
              ? 'p-0 bg-transparent border-0 shadow-none'
              : `px-4 py-2.5 text-sm shadow-sm ${
                  isUnsent
                    ? 'bg-[var(--color-danger-subtle)] border border-[var(--color-danger)]/35 text-[var(--color-danger)] rounded-2xl'
                    : isOutgoing
                    ? 'bg-[var(--color-accent)] text-[var(--color-text-on-accent)] rounded-2xl rounded-br-sm'
                    : 'bg-[var(--color-bg-panel)] text-[var(--color-text-primary)] rounded-2xl rounded-bl-sm border border-[var(--color-border)]'
                }`
          } ${status === 'sending' ? 'opacity-70' : ''} ${status === 'failed' ? 'ring-2 ring-[var(--color-danger)]/50' : ''}`}
        >
          {isQuickLike ? (
            <div
              className="inline-flex items-center justify-center select-none py-1 transition-transform hover:scale-110 active:scale-95 duration-150"
              role="img"
              aria-label="Thích"
              title="Thích"
            >
              <svg
                viewBox="0 0 24 24"
                className={`w-9 h-9 ${isOutgoing ? 'fill-[#f7b125] stroke-[#f7b125]' : 'fill-[#0084ff] stroke-[#0084ff]'} stroke-1 drop-shadow-sm`}
              >
                <path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3" />
              </svg>
            </div>
          ) : (
            <>
              {isUnsent && (
                <div className="flex items-center gap-1.5 text-xs font-medium mb-1.5 pb-1.5 border-b border-[var(--color-danger)]/20">
                  <AlertTriangle size={13} strokeWidth={1.75} />
                  <span>Khách đã thu hồi</span>
                </div>
              )}
              {pollCard ? (
                <div className="min-w-[220px] max-w-[300px] space-y-2.5 py-0.5">
                  <div className="text-center font-semibold text-[13px] leading-snug">{pollCard.question}</div>
                  <div className="space-y-2">
                    {(pollCard.options || []).map((opt, idx) => (
                      <div key={idx} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-xs font-medium">
                          <span className="truncate">{opt.label}</span>
                          {opt.votes != null && (
                            <span className="text-[11px] opacity-70 shrink-0">+{opt.votes}</span>
                          )}
                        </div>
                        <div className="h-1.5 w-full rounded-full bg-black/10 dark:bg-white/15 overflow-hidden">
                          <div
                            className="h-full rounded-full bg-[var(--color-accent)] transition-all"
                            style={{ width: opt.votes ? '65%' : '28%' }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      const url = activeThread?.thread_url;
                      if (url) {
                        try { window.open(url, '_blank'); } catch (_) {}
                      }
                    }}
                    className="w-full py-1.5 px-3 rounded-lg bg-black/10 dark:bg-white/15 hover:bg-black/15 dark:hover:bg-white/20 text-xs font-semibold text-center transition-colors cursor-pointer"
                  >
                    Bình chọn
                  </button>
                </div>
              ) : isCallMessage ? (
                <div className="flex items-center gap-2.5 py-0.5">
                  <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${isOutgoing ? 'bg-white/20 text-white' : 'bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200'}`}>
                    {isMissedCall ? <PhoneMissed size={16} /> : isVideoCall ? <Video size={16} /> : isOutgoing ? <PhoneCall size={16} /> : <PhoneIncoming size={16} />}
                  </div>
                  <div className="flex flex-col">
                    <span className="font-semibold text-xs leading-tight">{content}</span>
                  </div>
                </div>
              ) : (
                <>
                  {replyQuote && (
                    <div
                      className={`rounded-lg px-2.5 py-1.5 mb-1.5 border-l-2 ${isOutgoing ? 'bg-white/15 border-white/70' : 'bg-black/5 dark:bg-white/10 border-[var(--color-accent)]'} ${msg.reply_to_id ? 'cursor-pointer hover:opacity-80 transition-opacity' : ''}`}
                      title={msg.reply_to_id ? 'Bấm để xem tin nhắn gốc' : replyQuote}
                      onClick={() => {
                        if (!msg.reply_to_id) return;
                        const el = document.querySelector(`[data-msg-key="${CSS.escape(String(msg.reply_to_id))}"]`);
                        if (!el) return;
                        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        el.classList.add('reply-target-flash');
                        window.setTimeout(() => el.classList.remove('reply-target-flash'), 1800);
                      }}
                    >
                      <div className="text-[10px] font-semibold opacity-60 mb-0.5">
                        {msg.reply_to_sender_name ? `Trả lời tin nhắn của ${msg.reply_to_sender_name}` : 'Trả lời tin nhắn'}
                      </div>
                      <div className="text-xs leading-snug opacity-90 line-clamp-2 select-text">{replyQuote}</div>
                    </div>
                  )}
                  {msg.link_preview && !hasMedia && (
                    <a
                      href={msg.link_preview.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={(event) => {
                        event.preventDefault();
                        try { window.open(msg.link_preview.url, "_blank"); } catch (_) {}
                      }}
                      className="block mt-2 mb-1 rounded-xl overflow-hidden border border-black/10 bg-black/5 dark:bg-white/5 hover:opacity-90 transition-opacity cursor-pointer"
                    >
                      {msg.link_preview.image_url && (
                        <img
                          src={msg.link_preview.image_url}
                          alt=""
                          className="w-full max-h-56 object-cover"
                          onError={(ev) => { ev.currentTarget.style.display = "none"; }}
                        />
                      )}
                      <div className="px-2.5 py-1.5">
                        {(() => {
                          // Link share ẢNH (/share/p/): Messenger hiển thị chú
                          // thích "Tên đã thêm một ảnh mới." - tái tạo đúng định
                          // dạng đó từ og:title (tên người đăng).
                          const isPhotoShare = /facebook\.com\/share\/p\//i.test(msg.link_preview.url || '');
                          let cardTitle = msg.link_preview.title || '';
                          if (isPhotoShare && cardTitle && !/\bảnh\b/i.test(cardTitle)) {
                            cardTitle = cardTitle + ' đã thêm một ảnh mới.';
                          }
                          return cardTitle ? <div className="text-[11px] font-semibold leading-snug line-clamp-2">{cardTitle}</div> : null;
                        })()}
                        {msg.link_preview.site_name && <div className="text-[10px] opacity-60 truncate mt-0.5">{msg.link_preview.site_name}</div>}
                      </div>
                    </a>
                  )}
                  <MediaViewer mediaType={mediaType} mediaUrl={mediaUrl} localMediaPath={msg.local_media_path} messageId={msg.id} threadId={msg.thread_id} />
                  {isAdNotice && threadAdLink ? (
                    <a
                      href={threadAdLink}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={threadAdLink}
                      onClick={(event) => {
                        event.preventDefault();
                        try { window.open(threadAdLink, '_blank'); } catch (_) {}
                      }}
                      className="block rounded-xl overflow-hidden border border-black/10 bg-black/5 dark:bg-white/5 hover:opacity-90 transition-opacity cursor-pointer"
                    >
                      {threadAdPhoto && (
                        <img
                          src={threadAdPhoto}
                          alt=""
                          className="w-full max-h-56 object-cover"
                          onError={(ev) => { ev.currentTarget.style.display = 'none'; }}
                        />
                      )}
                      <div className="px-2.5 py-1.5">
                        <div className="text-[11px] font-semibold leading-snug line-clamp-2">{threadAdTitle || 'Bài viết quảng cáo'}</div>
                        <div className="text-[10px] opacity-60 truncate mt-0.5">facebook.com</div>
                      </div>
                    </a>
                  ) : (
                    visibleContent && <p className={`text-inherit leading-relaxed whitespace-pre-wrap break-words select-text ${hasMedia ? 'mt-1.5' : ''}`}>{renderRichContent(visibleContent)}</p>
                  )}
                </>
              )}
            </>
          )}
        </div>

        <div
          className={`flex items-center gap-1 text-xs text-[var(--color-text-muted)] transition-all duration-200 ease-out overflow-hidden ${
            isTimePinned || status === 'sending' || status === 'pending' || status === 'failed'
              ? 'max-h-6 opacity-100 mt-1 translate-y-0'
              : 'max-h-0 opacity-0 mt-0 -translate-y-1 group-hover:max-h-6 group-hover:opacity-100 group-hover:mt-1 group-hover:translate-y-0'
          } ${isOutgoing ? 'justify-end' : 'justify-start'}`}
        >
          {isOutgoing && <span className="font-medium">{senderName}</span>}
          {displayTime ? (
            <time
              className="font-mono"
              dateTime={msg.created_at || undefined}
              title={new Date(Number(msg.timestamp_ms) || msg.created_at || msg.time || 0).toLocaleString('vi-VN')}
            >
              {displayTime}
            </time>
          ) : (
            isTimePinned && <span className="font-mono text-[10px] text-[var(--color-text-muted)] italic">Không rõ thời gian</span>
          )}
          {/* 2026-09-29: agent gửi tin page ("Người gửi: <agent>" trong BS DOM)
              được lưu làm metadata sent_by_agent - hiển thị thay vì tạo tin rác */}
          {isOutgoing && msg.sent_by_agent && (
            <span
              className="inline-flex items-center text-[10px] text-[var(--color-text-muted)]"
              title={`Agent gửi tin này: ${msg.sent_by_agent}`}
            >
              Gửi bởi: {msg.sent_by_agent}
            </span>
          )}
          {isOutgoing && (status === 'sending' || status === 'pending') && (
            <span className="inline-flex items-center gap-1">
              <Loader2 size={12} className="animate-spin text-[var(--color-accent)]" />
              {hasMedia ? (mediaType === 'video' ? 'Đang gửi video...' : 'Đang gửi ảnh...') : 'Đang gửi'}
            </span>
          )}
          {isOutgoing && status === 'failed' && (
            <button onClick={() => onRetry?.(msg)} className="inline-flex items-center gap-1 text-[var(--color-danger)] font-medium hover:underline">
              <RefreshCw size={12} strokeWidth={1.75} />
              Thử lại
            </button>
          )}
          {isOutgoing && status !== 'sending' && status !== 'pending' && status !== 'failed' && (
            isSeenByCustomer || status === 'read' || status === 'delivered' ? (
              <span className="inline-flex items-center gap-1 text-[var(--color-accent)] font-medium">
                <CheckCheck size={13} strokeWidth={1.75} />
                Đã xem
              </span>
            ) : (
              <span className="inline-flex items-center gap-1">
                <Check size={13} className="text-[var(--color-text-muted)]" strokeWidth={1.75} />
                Đã gửi
              </span>
            )
          )}
        </div>

        {/* Seen receipt avatar - hiện avatar nhỏ của khách dưới tin nhắn cuối họ đã đọc */}
        {isLastSeenByCustomer && isOutgoing && (
          <div
            className="flex justify-end mt-0.5 pr-0.5"
            title={`${activeThread?.contact_name || 'Khách hàng'} đã xem`}
            style={{ animation: 'seenAvatarFadeIn 0.35s ease-out both' }}
          >
            <IncomingAvatar
              url={avatarUrl}
              initial={avatarInitial}
              color={avatarColor}
              threadId={activeThread?.id || msg.thread_id}
              size="sm"
            />
          </div>
        )}
      </div>
    </div>
  );
}

export default React.memo(MessageBubble);
