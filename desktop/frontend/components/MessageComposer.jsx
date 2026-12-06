import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Send, Image, Paperclip, Smile, FileText, Loader2, AlertCircle, WifiOff, ThumbsUp, Plus, Trash2, RefreshCw, Users } from 'lucide-react';
import EmojiPickerPopover from './EmojiPickerPopover.jsx';
import AttachmentStagingBar from './composer/AttachmentStagingBar.jsx';
import ComposerQuickTagBar from './composer/ComposerQuickTagBar.jsx';
import QuickTemplatesPopover from './composer/QuickTemplatesPopover.jsx';
import MentionSuggestionsPopover from './composer/MentionSuggestionsPopover.jsx';

const normVi = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/đ/g, 'd')
  .replace(/Đ/g, 'D')
  .toLowerCase();

const mentionAvatarUrl = (url) => {
  const s = String(url || '');
  return s.startsWith('/api/') || /^https?:/i.test(s) ? s : `/api/avatars/${s}`;
};

let cachedQuickTemplates = null;

// Vùng mention đang mở: '@' ở đầu dòng hoặc sau khoảng trắng, không có
// khoảng trắng giữa '@' và con trỏ. Trả về null khi không có mention.
const scanMention = (text, caret) => {
  const t = String(text || '');
  const end = Math.max(0, Math.min(Number.isFinite(caret) ? caret : t.length, t.length));
  for (let i = end - 1; i >= 0; i -= 1) {
    const ch = t[i];
    if (ch === '@') {
      if (i > 0 && !/\s/.test(t[i - 1])) return null;
      return { start: i, query: t.slice(i + 1, end) };
    }
    if (/\s/.test(ch)) return null;
  }
  return null;
};

export default function MessageComposer({
  onSendMessage,
  onStageAttachment,
  onDiscardAttachment,
  activeContact = null,
  onSaveContact = null,
  capabilities = null,
  senderIdentity = null,
  groupMembers = [],
  disabled = false,
  disabledReason = 'Không thể gửi - tài khoản Facebook chưa kết nối'
}) {
  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(null);
  const [showTemplates, setShowTemplates] = useState(false);
  const [templates, setTemplates] = useState(() => cachedQuickTemplates || []);
  const [templatesLoaded, setTemplatesLoaded] = useState(() => Boolean(cachedQuickTemplates));
  const [templateLoadError, setTemplateLoadError] = useState(null);
  const [isAddingTemplate, setIsAddingTemplate] = useState(false);
  const [newTemplateContent, setNewTemplateContent] = useState('');
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [deletingTemplateId, setDeletingTemplateId] = useState(null);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [attachment, setAttachment] = useState(null);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [removingAttachment, setRemovingAttachment] = useState(false);
  const [draggingAttachment, setDraggingAttachment] = useState(false);
  const textareaRef = useRef(null);
  const emojiButtonRef = useRef(null);
  const imageInputRef = useRef(null);
  const fileInputRef = useRef(null);
  const selectionRef = useRef({ start: 0, end: 0 });
  const dragDepthRef = useRef(0);
  const restoreFocusAfterSendRef = useRef(false);
  const [mention, setMention] = useState(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const mentionListRef = useRef(null);
  // Mention đã chọn trong phiên soạn: [{ name, user_id }] — gửi kèm tin để
  // extension đổi "@Tên" thành chip mention xanh thật bên Messenger.
  const pickedMentionsRef = useRef([]);

  const loadTemplates = useCallback(async (force = false) => {
    if (!force && cachedQuickTemplates !== null) {
      setTemplates(cachedQuickTemplates);
      setTemplatesLoaded(true);
      return;
    }
    try {
      setTemplateLoadError(null);
      const res = await fetch('/api/quick-templates');
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          cachedQuickTemplates = data;
          setTemplates(data);
          setTemplateLoadError(null);
        } else {
          setTemplateLoadError('Dữ liệu mẫu câu không đúng định dạng');
        }
      } else {
        const errData = await res.json().catch(() => ({}));
        setTemplateLoadError(errData.error || `Lỗi máy chủ (${res.status})`);
      }
    } catch (err) {
      setTemplateLoadError(err.message || 'Không thể kết nối máy chủ');
    } finally {
      setTemplatesLoaded(true);
    }
  }, []);

  useEffect(() => {
    loadTemplates();
  }, [loadTemplates]);

  // Đặt lại ô nhập & đính kèm khi chuyển hội thoại mà không phải hủy/dựng lại cả cây DOM MessageComposer
  const activeComposerThreadId = activeContact?.thread_id ? String(activeContact.thread_id) : '';
  const prevComposerThreadIdRef = useRef(activeComposerThreadId);
  useEffect(() => {
    if (prevComposerThreadIdRef.current === activeComposerThreadId) return;
    prevComposerThreadIdRef.current = activeComposerThreadId;
    setInputText('');
    setAttachment(null);
    setError(null);
    setMention(null);
    setMentionIndex(0);
    setShowEmojiPicker(false);
    setShowTemplates(false);
    pickedMentionsRef.current = [];
    if (textareaRef.current) {
      textareaRef.current.style.height = '36px';
    }
  }, [activeComposerThreadId]);

  const handleCreateTemplate = async (e) => {
    e?.preventDefault();
    const content = newTemplateContent.trim();
    if (!content || savingTemplate) return;

    setSavingTemplate(true);
    try {
      const res = await fetch('/api/quick-templates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content })
      });
      const data = await res.json();
      if (res.ok && data.template) {
        setTemplates((prev) => {
          const next = [...prev, data.template];
          cachedQuickTemplates = next;
          return next;
        });
        setNewTemplateContent('');
        setIsAddingTemplate(false);
      } else {
        setError(data.error || 'Không thể tạo mẫu câu mới');
      }
    } catch (err) {
      setError(err.message || 'Lỗi khi lưu mẫu câu');
    } finally {
      setSavingTemplate(false);
    }
  };

  const handleDeleteTemplate = async (e, id) => {
    e?.stopPropagation();
    if (deletingTemplateId) return;

    setDeletingTemplateId(id);
    try {
      const res = await fetch(`/api/quick-templates/${id}`, { method: 'DELETE' });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || 'Không thể xóa mẫu câu');
      }
      setTemplates((prev) => {
        const next = prev.filter((t) => t.id !== id);
        cachedQuickTemplates = next;
        return next;
      });
    } catch (err) {
      setError(err.message || 'Lỗi khi xóa mẫu câu');
    } finally {
      setDeletingTemplateId(null);
    }
  };

  const resizeInput = useCallback((target) => {
    if (!target) return;
    target.style.height = 'auto';
    target.style.height = Math.min(Math.max(target.scrollHeight, 36), 132) + 'px';
  }, []);

  const rememberSelection = () => {
    const target = textareaRef.current;
    if (!target) return;
    selectionRef.current = {
      start: target.selectionStart ?? inputText.length,
      end: target.selectionEnd ?? inputText.length
    };
  };

  const closeEmojiPicker = useCallback(({ restoreFocus = false } = {}) => {
    setShowEmojiPicker(false);
    if (restoreFocus) requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  useEffect(() => {
    if (disabled) {
      closeEmojiPicker();
      setMention(null);
    }
  }, [disabled, closeEmojiPicker]);

  useEffect(() => {
    if (sending || disabled || !restoreFocusAfterSendRef.current) return;
    restoreFocusAfterSendRef.current = false;
    // The textarea is disabled while sending. Wait until React has committed
    // the enabled state before restoring keyboard focus for the next message.
    const frame = requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [sending, disabled]);

  // Đổi text từ ngoài luồng gõ (chèn emoji, chọn mẫu, gửi xong) có thể làm
  // mention cũ lệch vị trí — đóng luôn thay vì chèn sai chỗ.
  useEffect(() => {
    if (!mention) return;
    const at = mention.start;
    if (at < 0 || at >= inputText.length || inputText[at] !== '@'
      || inputText.slice(at + 1, at + 1 + mention.query.length) !== mention.query) {
      setMention(null);
    }
  }, [inputText, mention]);

  // Danh sách @ chỉ lấy từ group_members (quét panel "Thành viên trong đoạn chat"
  // lưu theo thread_id) — KHÔNG trộn nguồn khác để khỏi lẫn user nhóm khác.
  const localMemberRows = useMemo(() => {
    const seen = new Set();
    const rows = [];
    for (const m of (groupMembers || [])) {
      const name = String(m?.name || '').trim();
      if (!name) continue;
      const key = normVi(name);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        key: 'gm:' + String(m.id || name),
        name,
        subtitle: '',
        avatar: m.avatar_url || m.avatar || null,
        userId: /^\d{5,}$/.test(String(m.id || '')) ? String(m.id) : null,
        everyone: false
      });
    }
    return rows;
  }, [groupMembers]);

  const mentionRows = useMemo(() => {
    if (!mention) return [];
    const q = normVi(mention.query.trim());
    const source = localMemberRows;
    // "@t" -> những người có tên BẮT ĐẦU bằng "t" đứng trước, sau đó mới đến
    // tên chứa "t" ở giữa — đúng thứ tự user kỳ vọng.
    const startsWithRows = q ? source.filter((m) => normVi(m.name).startsWith(q)) : [];
    const includesRows = q ? source.filter((m) => normVi(m.name).includes(q) && !startsWithRows.includes(m)) : [];
    const rows = (q ? [...startsWithRows, ...includesRows] : source).slice(0, 60);
    if (localMemberRows.length >= 2 && (!q || normVi('mọi người').includes(q))) {
      rows.push({
        key: 'everyone',
        name: 'mọi người',
        subtitle: 'Nhắc đến mọi người trong cuộc trò chuyện này',
        avatar: null,
        userId: '2211776809571916',
        everyone: true
      });
    }
    return rows;
  }, [mention, localMemberRows]);

  useEffect(() => {
    if (!mention) return;
    const el = mentionListRef.current?.querySelector('[data-active="true"]');
    el?.scrollIntoView({ block: 'nearest' });
  }, [mentionIndex, mention]);

  const submitContent = async (rawContent) => {
    const submittedAttachment = attachment;
    // Allow text caption to be sent alongside attachment
    const content = String(rawContent || '').trim();
    if ((!content && !submittedAttachment) || sending || disabled || uploadingAttachment) return;

    const clientMessageId = 'client_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    restoreFocusAfterSendRef.current = true;
    setSending(true);
    setError(null);
    try {
      await onSendMessage({
        contract_version: submittedAttachment ? 2 : 1,
        content,
        client_message_id: clientMessageId,
        attachment_id: submittedAttachment?.id || null,
        attachment: submittedAttachment,
        mentions: pickedMentionsRef.current.slice()
      });
      setInputText('');
      setAttachment(null);
      setMention(null);
      pickedMentionsRef.current = [];
      selectionRef.current = { start: 0, end: 0 };
      requestAnimationFrame(() => resizeInput(textareaRef.current));
    } catch (err) {
      setError(err.message || 'Không gửi được tin nhắn');
    } finally {
      setSending(false);
    }
  };

  const handleSend = async (event) => {
    event?.preventDefault();
    await submitContent(inputText);
  };

  const handleQuickLike = async () => {
    await submitContent('👍');
  };

  const handleKeyDown = (event) => {
    if (mention && mentionRows.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setMentionIndex((prev) => (prev + 1) % mentionRows.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setMentionIndex((prev) => (prev - 1 + mentionRows.length) % mentionRows.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        applyMentionRow(mentionRows[mentionIndex] || mentionRows[0]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setMention(null);
        return;
      }
    }
    if (event.key === 'Escape' && showEmojiPicker) {
      event.preventDefault();
      closeEmojiPicker({ restoreFocus: true });
      return;
    }
    if (event.key === 'Enter' && event.shiftKey === false) {
      event.preventDefault();
      handleSend(event);
    }
  };

  const insertEmoji = (emoji) => {
    const target = textareaRef.current;
    const fallback = inputText.length;
    const start = Math.min(selectionRef.current.start ?? fallback, inputText.length);
    const end = Math.min(selectionRef.current.end ?? fallback, inputText.length);
    const nextText = inputText.slice(0, start) + emoji + inputText.slice(end);
    const nextCursor = start + emoji.length;
    setInputText(nextText);
    selectionRef.current = { start: nextCursor, end: nextCursor };
    requestAnimationFrame(() => {
      if (!target) return;
      target.focus();
      target.setSelectionRange(nextCursor, nextCursor);
      resizeInput(target);
    });
  };

  const handleInputChange = (event) => {
    const next = event.target.value;
    setInputText(next);
    rememberSelection();
    const nextMention = scanMention(next, event.target.selectionStart);
    setMention(nextMention);
    setMentionIndex(0);
  };

  const applyMentionRow = (row) => {
    if (!row || !mention || !row.name) return;
    const target = textareaRef.current;
    const head = inputText.slice(0, mention.start);
    const tailStart = mention.start + 1 + mention.query.length;
    const token = '@' + row.name + ' ';
    const nextCursor = head.length + token.length;
    const nextText = head + token + inputText.slice(tailStart);
    const record = { name: row.name, user_id: row.userId || (row.everyone ? '2211776809571916' : '') };
    if (!pickedMentionsRef.current.some((m) => m.name === record.name)) {
      pickedMentionsRef.current.push(record);
    }
    setMention(null);
    setInputText(nextText);
    selectionRef.current = { start: nextCursor, end: nextCursor };
    requestAnimationFrame(() => {
      if (!target) return;
      target.focus();
      target.setSelectionRange(nextCursor, nextCursor);
      resizeInput(target);
    });
  };

  const chooseTemplate = (template) => {
    const text = typeof template === 'string' ? template : (template?.content || '');
    setInputText(text);
    setShowTemplates(false);
    setIsAddingTemplate(false);
    selectionRef.current = { start: text.length, end: text.length };
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(text.length, text.length);
      resizeInput(textareaRef.current);
    });
  };

  // Gợi ý mẫu nhanh khi đang gõ: đếm số từ (>=3 ký tự, bỏ dấu) của draft
  // xuất hiện trong nội dung mẫu. Chỉ gợi ý — không chiếm phím nào (Enter
  // vẫn gửi); chọn bằng chuột thì thay toàn bộ draft bằng mẫu.
  const templateSuggestions = useMemo(() => {
    if (!inputText.trim() || templates.length === 0) return [];
    const words = new Set(normVi(inputText).match(/[a-z0-9]{3,}/g) || []);
    if (words.size === 0) return [];
    const scored = [];
    for (const tpl of templates) {
      const content = typeof tpl === 'string' ? tpl : (tpl?.content || '');
      if (!content) continue;
      const hay = normVi(content);
      let score = 0;
      for (const word of words) {
        if (hay.includes(word)) score += 1;
      }
      if (score > 0) scored.push({ id: typeof tpl === 'string' ? tpl : tpl.id, content, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, 3);
  }, [inputText, templates]);

  const showTemplateSuggestions = !mention && !showTemplates && !disabled && templateSuggestions.length > 0;

  const selectAttachment = async (file, kind) => {
    if (!file || attachment || uploadingAttachment || disabled) return;
    const capability = capabilities?.[kind];
    if (capability?.enabled === false) {
      setError(capabilities?.disabled_reason || (kind === 'image'
        ? 'Nguồn gửi này chưa hỗ trợ gửi ảnh.'
        : 'Nguồn gửi này chưa hỗ trợ gửi PDF.'));
      return;
    }
    if (capability?.max_bytes && file.size > capability.max_bytes) {
      setError('File vượt giới hạn ' + Math.round(capability.max_bytes / 1024 / 1024) + ' MB.');
      return;
    }

    setUploadingAttachment(true);
    setError(null);
    try {
      const staged = await onStageAttachment(file);
      setAttachment(staged);
    } catch (uploadError) {
      setError(uploadError.message || 'Không tải được file đính kèm.');
    } finally {
      setUploadingAttachment(false);
      if (imageInputRef.current) imageInputRef.current.value = '';
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const removeAttachment = async () => {
    if (!attachment || removingAttachment) return;
    setRemovingAttachment(true);
    setError(null);
    try {
      await onDiscardAttachment(attachment.id);
      setAttachment(null);
    } catch (removeError) {
      setError(removeError.message || 'Không gỡ được file đính kèm.');
    } finally {
      setRemovingAttachment(false);
    }
  };

  const attachmentKind = (file) => {
    const type = String(file?.type || '').toLowerCase();
    const name = String(file?.name || '').toLowerCase();
    if (type.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(name)) return 'image';
    // Chromium on Windows can expose MP4/MOV as application/pdf. Infer the
    // transport kind from the extension so the v2 media contract is retained.
    if (type.startsWith('video/') || /\.(mp4|mov|avi|webm|mkv)$/i.test(name)) return 'video';
    return 'file';
  };

  const composerRef = useRef(null);

  const isFileDragEvent = (event) => {
    if (!event.dataTransfer?.types) return false;
    const types = Array.from(event.dataTransfer.types);
    return types.some((t) => t.toLowerCase() === 'files' || t.toLowerCase().startsWith('image/'));
  };

  const handleDragEnter = useCallback((event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDraggingAttachment(true);
  }, []);

  const handleDragOver = useCallback((event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = attachment || disabled ? 'none' : 'copy';
  }, [attachment, disabled]);

  const handleDragLeave = useCallback((event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDraggingAttachment(false);
  }, []);

  const handleDrop = useCallback((event) => {
    if (!isFileDragEvent(event)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDraggingAttachment(false);
    let files = Array.from(event.dataTransfer?.files || []);
    if (files.length === 0 && event.dataTransfer?.items) {
      files = Array.from(event.dataTransfer.items)
        .filter((item) => item.kind === 'file')
        .map((item) => item.getAsFile())
        .filter(Boolean);
    }
    if (files.length === 0) return;
    if (files.length > 1) {
      setError('Mỗi tin nhắn chỉ đính kèm được 1 file.');
      return;
    }
    selectAttachment(files[0], attachmentKind(files[0]));
  }, [attachment, disabled, capabilities]);

  useEffect(() => {
    const target = composerRef.current?.closest('.chat-thread') || composerRef.current;
    if (!target) return;

    target.addEventListener('dragenter', handleDragEnter);
    target.addEventListener('dragover', handleDragOver);
    target.addEventListener('dragleave', handleDragLeave);
    target.addEventListener('drop', handleDrop);

    return () => {
      target.removeEventListener('dragenter', handleDragEnter);
      target.removeEventListener('dragover', handleDragOver);
      target.removeEventListener('dragleave', handleDragLeave);
      target.removeEventListener('drop', handleDrop);
    };
  }, [handleDragEnter, handleDragOver, handleDragLeave, handleDrop]);

  const hasText = inputText.trim().length > 0;
  const hasSendableContent = hasText || Boolean(attachment);
  // Video shares the generic picker with files. Keep that picker enabled when
  // video is supported even if arbitrary file transport is disabled.
  const genericAttachmentEnabled = !capabilities
    || capabilities?.video?.enabled === true
    || capabilities?.file?.enabled !== false;
  const iconButtonClass = 'w-8 h-8 inline-flex items-center justify-center hover:bg-[var(--color-bg-hover)] rounded-full transition-colors flex-shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/40 disabled:opacity-40 disabled:cursor-not-allowed';

  return (
    <div
      ref={composerRef}
      className="chat-composer relative px-4 pt-2.5 pb-2.5 bg-[var(--color-bg-panel)] border-t border-[var(--color-border)] select-none shrink-0 w-full sticky bottom-0"
    >
      <ComposerQuickTagBar
        activeContact={activeContact}
        onSaveContact={onSaveContact}
      />

      <AttachmentStagingBar
        attachment={attachment}
        capabilities={capabilities}
        disabled={disabled}
        disabledReason={disabledReason}
        draggingAttachment={draggingAttachment}
        error={error}
        removeAttachment={removeAttachment}
        removingAttachment={removingAttachment}
        senderIdentity={senderIdentity}
        setError={setError}
        uploadingAttachment={uploadingAttachment}
      />

      <QuickTemplatesPopover
        chooseTemplate={chooseTemplate}
        deletingTemplateId={deletingTemplateId}
        handleCreateTemplate={handleCreateTemplate}
        handleDeleteTemplate={handleDeleteTemplate}
        isAddingTemplate={isAddingTemplate}
        loadTemplates={loadTemplates}
        newTemplateContent={newTemplateContent}
        savingTemplate={savingTemplate}
        setIsAddingTemplate={setIsAddingTemplate}
        setNewTemplateContent={setNewTemplateContent}
        setShowTemplates={setShowTemplates}
        setTemplatesLoaded={setTemplatesLoaded}
        showTemplateSuggestions={showTemplateSuggestions}
        showTemplates={showTemplates}
        templateLoadError={templateLoadError}
        templateSuggestions={templateSuggestions}
        templates={templates}
        templatesLoaded={templatesLoaded}
      />

      <MentionSuggestionsPopover
        applyMentionRow={applyMentionRow}
        mention={mention}
        mentionAvatarUrl={mentionAvatarUrl}
        mentionIndex={mentionIndex}
        mentionListRef={mentionListRef}
        mentionRows={mentionRows}
        setMentionIndex={setMentionIndex}
      />

      <form onSubmit={handleSend} className="flex items-end gap-2 bg-[var(--color-bg-surface)] rounded-2xl px-3 py-2 shadow-sm focus-within:ring-2 focus-within:ring-[var(--color-accent)]/10 transition-all">
        <div className="relative flex-shrink-0">
          <button
            ref={emojiButtonRef}
            type="button"
            aria-label="Chọn biểu tượng cảm xúc"
            aria-haspopup="dialog"
            aria-expanded={showEmojiPicker}
            disabled={disabled || sending}
            onClick={() => {
              rememberSelection();
              setShowTemplates(false);
              setShowEmojiPicker((value) => !value);
            }}
            className={iconButtonClass + ' text-[var(--color-warning)]'}
          >
            <Smile size={20} strokeWidth={1.75} />
          </button>
          <EmojiPickerPopover
            open={showEmojiPicker}
            onClose={closeEmojiPicker}
            onSelect={insertEmoji}
            triggerRef={emojiButtonRef}
          />
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept=".pdf,.txt,.csv,.json,.xml,.html,.md,.zip,.rar,.7z,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.mp3,.wav,.mp4,.mov,.avi"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            selectAttachment(file, attachmentKind(file));
          }}
        />
        <button
          type="button"
          aria-label="Đính kèm tệp hoặc video"
          title={!genericAttachmentEnabled
            ? (capabilities.disabled_reason || 'Nguồn gửi này chưa hỗ trợ tệp hoặc video')
            : 'Đính kèm tệp hoặc video'}
          disabled={disabled || sending || uploadingAttachment || Boolean(attachment) || !genericAttachmentEnabled}
          onClick={() => fileInputRef.current?.click()}
          className={iconButtonClass + ' text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]'}
        >
          <Paperclip size={19} strokeWidth={1.75} />
        </button>
        <input
          ref={imageInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
          className="hidden"
          onChange={(event) => selectAttachment(event.target.files?.[0], 'image')}
        />
        <button
          type="button"
          aria-label="Đính kèm ảnh"
          title={capabilities?.image?.enabled === false
            ? (capabilities.disabled_reason || 'Nguồn gửi này chưa hỗ trợ ảnh')
            : 'Đính kèm ảnh'}
          disabled={disabled || sending || uploadingAttachment || Boolean(attachment) || capabilities?.image?.enabled === false}
          onClick={() => imageInputRef.current?.click()}
          className={iconButtonClass + ' text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]'}
        >
          <Image size={19} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          aria-label="Mở mẫu trả lời nhanh"
          aria-expanded={showTemplates}
          title="Mẫu nhanh"
          disabled={disabled || sending}
          onClick={() => {
            closeEmojiPicker();
            setShowTemplates((value) => !value);
          }}
          className={iconButtonClass + ' text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]'}
        >
          <FileText size={18} strokeWidth={1.75} />
        </button>

        <textarea
          ref={textareaRef}
          rows={1}
          value={inputText}
          onChange={handleInputChange}
          onInput={(event) => resizeInput(event.target)}
          onSelect={rememberSelection}
          onClick={rememberSelection}
          onKeyUp={rememberSelection}
          onKeyDown={handleKeyDown}
          disabled={disabled || sending}
          aria-label="Nội dung tin nhắn"
          placeholder={disabled ? disabledReason : 'Nhập tin nhắn...'}
          className="flex-1 bg-transparent text-sm focus:outline-none text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] resize-none disabled:opacity-50 leading-5 py-2 max-h-32 min-h-9"
          style={{ height: 36 }}
        />

        <button
          type={hasSendableContent ? 'submit' : 'button'}
          onClick={hasSendableContent ? undefined : handleQuickLike}
          disabled={disabled || sending}
          className={
            'w-10 h-10 rounded-full transition-all flex-shrink-0 flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/50 ' +
            (hasSendableContent
              ? 'bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-[var(--color-text-on-accent)] shadow-sm'
              : 'text-[var(--color-accent)] hover:bg-[var(--color-bg-hover)]')
          }
          title={hasSendableContent ? 'Gửi tin nhắn' : 'Gửi biểu tượng thích'}
          aria-label={hasSendableContent ? 'Gửi tin nhắn' : 'Gửi biểu tượng thích'}
        >
          {sending
            ? <Loader2 size={18} className="animate-spin motion-reduce:animate-none" />
            : hasSendableContent
              ? <Send size={17} strokeWidth={1.8} />
              : <ThumbsUp size={19} strokeWidth={1.8} />}
        </button>
      </form>
    </div>
  );
}

