import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Tag, Check, Plus, X } from 'lucide-react';
import {
  DEFAULT_LEAD_TAGS,
  MAX_TAG_LENGTH,
  MAX_TAGS_PER_CONTACT,
  parseTags,
  hasTag,
  addTag,
  toggleTag,
} from '../../utils/tags.js';

const QUICK_PALETTE = [
  '#22C55E', '#3B82F6', '#F59E0B', '#8B5CF6', '#EF4444', '#EC4899',
  '#14B8A6', '#F97316', '#6366F1', '#0EA5E9',
];

let cachedLeadTagRows = null;

export default function ComposerQuickTagBar({ activeContact, onSaveContact }) {
  const [tagDefs, setTagDefs] = useState(() => cachedLeadTagRows || []);
  const [saving, setSaving] = useState(false);
  const [optimisticTags, setOptimisticTags] = useState(null);
  const [addingNew, setAddingNew] = useState(false);
  const [newTagName, setNewTagName] = useState('');
  const [newTagColor, setNewTagColor] = useState('#6366F1');
  const [errorMsg, setErrorMsg] = useState('');
  const inputRef = useRef(null);

  const loadTagDefs = useCallback((force = false) => {
    if (!force && cachedLeadTagRows !== null) {
      setTagDefs(cachedLeadTagRows);
      return;
    }
    fetch('/api/lead-tags')
      .then((res) => (res.ok ? res.json() : []))
      .then((rows) => {
        if (Array.isArray(rows)) {
          cachedLeadTagRows = rows;
          setTagDefs(rows);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadTagDefs(false);
    const onTagsUpdated = () => {
      cachedLeadTagRows = null;
      loadTagDefs(true);
    };
    window.addEventListener('crm:lead-tags-updated', onTagsUpdated);
    return () => window.removeEventListener('crm:lead-tags-updated', onTagsUpdated);
  }, [loadTagDefs]);

  useEffect(() => {
    setOptimisticTags(null);
    setAddingNew(false);
    setNewTagName('');
    setErrorMsg('');
  }, [activeContact?.thread_id]);

  useEffect(() => {
    setOptimisticTags(null);
  }, [activeContact?.tags]);

  useEffect(() => {
    if (addingNew) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [addingNew]);

  const currentTags = useMemo(
    () => (optimisticTags !== null ? optimisticTags : parseTags(activeContact?.tags)),
    [optimisticTags, activeContact?.tags]
  );

  const tagColorMap = useMemo(() => {
    const map = {};
    DEFAULT_LEAD_TAGS.forEach((def) => {
      map[def.name.toLowerCase()] = { bg: def.color, text: def.text_color || '#FFFFFF' };
    });
    tagDefs.forEach((row) => {
      if (!row?.name) return;
      map[String(row.name).trim().toLowerCase()] = {
        bg: row.color || '#6366F1',
        text: row.text_color || '#FFFFFF',
      };
    });
    return map;
  }, [tagDefs]);

  const allDisplayTags = useMemo(() => {
    const seen = new Set();
    const list = [];
    const push = (rawName) => {
      const clean = String(rawName || '').trim();
      if (!clean) return;
      const lower = clean.toLowerCase();
      if (seen.has(lower)) return;
      seen.add(lower);
      list.push(clean);
    };
    // 4 nhãn mặc định luôn nằm đầu theo thứ tự cố định
    DEFAULT_LEAD_TAGS.forEach((def) => push(def.name));
    // Các nhãn tùy chỉnh người dùng thêm mới hiển thị nối tiếp ngay bên cạnh
    tagDefs.forEach((row) => push(row?.name));
    currentTags.forEach(push);
    return list;
  }, [tagDefs, currentTags]);

  if (!activeContact?.thread_id) return null;

  const persistTagsForContact = async (nextTags, fallbackTags) => {
    if (!onSaveContact) return;
    setSaving(true);
    setErrorMsg('');
    try {
      await onSaveContact({
        ...activeContact,
        tags: nextTags,
      });
    } catch (_) {
      setOptimisticTags(fallbackTags);
      setErrorMsg('Không thể lưu nhãn.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleQuickTag = async (tagName) => {
    if (saving) return;
    const prevTags = [...currentTags];
    const toggled = toggleTag(prevTags, tagName);
    if (toggled.error) {
      setErrorMsg(toggled.error);
      return;
    }
    setOptimisticTags(toggled.tags);
    await persistTagsForContact(toggled.tags, prevTags);
  };

  const handleCreateQuickTag = async (e) => {
    e?.preventDefault();
    const trimmed = newTagName.trim();
    if (!trimmed || saving) return;
    if (trimmed.length > MAX_TAG_LENGTH) {
      setErrorMsg(`Tối đa ${MAX_TAG_LENGTH} ký tự.`);
      return;
    }

    setSaving(true);
    setErrorMsg('');
    try {
      const res = await fetch('/api/lead-tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: trimmed,
          color: newTagColor,
          text_color: '#FFFFFF',
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setErrorMsg(err?.error || 'Không thể thêm nhãn mới.');
        setSaving(false);
        return;
      }
      const savedDef = await res.json().catch(() => null);
      if (savedDef?.name) {
        setTagDefs((prev) => {
          const exists = prev.some((d) => String(d.name || '').toLowerCase() === savedDef.name.toLowerCase());
          return exists
            ? prev.map((d) => (String(d.name || '').toLowerCase() === savedDef.name.toLowerCase() ? savedDef : d))
            : [...prev, savedDef];
        });
      }
      window.dispatchEvent(new CustomEvent('crm:lead-tags-updated'));

      // Tự động gắn luôn nhãn vừa tạo cho khách đang mở nếu chưa vượt giới hạn
      if (!hasTag(currentTags, trimmed) && currentTags.length < MAX_TAGS_PER_CONTACT) {
        const added = addTag(currentTags, trimmed);
        if (!added.error) {
          const prevTags = [...currentTags];
          setOptimisticTags(added.tags);
          await onSaveContact?.({
            ...activeContact,
            tags: added.tags,
          }).catch(() => {
            setOptimisticTags(prevTags);
          });
        }
      }

      setNewTagName('');
      setAddingNew(false);
    } catch (_) {
      setErrorMsg('Không thể thêm nhãn mới.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5 select-none" aria-label="Gắn nhãn nhanh khách hàng">
      <Tag size={13} strokeWidth={1.8} className="text-[var(--color-text-muted)] shrink-0 mr-0.5" />
      {allDisplayTags.map((tagName) => {
        const isSelected = hasTag(currentTags, tagName);
        const colors = tagColorMap[tagName.toLowerCase()] || { bg: '#6366F1', text: '#FFFFFF' };
        return (
          <button
            key={tagName.toLowerCase()}
            type="button"
            disabled={saving}
            onClick={() => handleToggleQuickTag(tagName)}
            aria-pressed={isSelected}
            title={isSelected ? `Bỏ gắn nhãn "${tagName}"` : `Gắn nhãn "${tagName}"`}
            style={
              isSelected
                ? { backgroundColor: colors.bg, color: colors.text || '#FFFFFF', borderColor: colors.bg }
                : undefined
            }
            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] leading-5 transition-all cursor-pointer border disabled:opacity-60 ${
              isSelected
                ? 'font-semibold shadow-xs hover:opacity-90'
                : 'font-medium bg-[var(--color-bg-surface)] hover:bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)] border-[var(--color-border)]'
            }`}
          >
            {isSelected ? (
              <Check size={11} strokeWidth={2.8} className="shrink-0" />
            ) : (
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: colors.bg }}
              />
            )}
            <span className="truncate max-w-[140px]">{tagName}</span>
          </button>
        );
      })}

      {!addingNew ? (
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            setErrorMsg('');
            setAddingNew(true);
          }}
          title="Thêm nhãn dán mới"
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] leading-5 font-medium border border-dashed border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] bg-[var(--color-bg-panel)] transition-colors cursor-pointer disabled:opacity-50"
        >
          <Plus size={11} strokeWidth={2.2} />
          <span>Thêm</span>
        </button>
      ) : (
        <form onSubmit={handleCreateQuickTag} className="inline-flex flex-wrap items-center gap-1.5 bg-[var(--color-bg-surface)] border border-[var(--color-border)] rounded-full pl-2.5 pr-1 py-0.5 shadow-xs">
          <input
            ref={inputRef}
            type="text"
            value={newTagName}
            maxLength={MAX_TAG_LENGTH}
            onChange={(e) => {
              setNewTagName(e.target.value);
              setErrorMsg('');
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setAddingNew(false);
                setNewTagName('');
                setErrorMsg('');
              }
            }}
            placeholder="Tên nhãn mới..."
            className="w-28 bg-transparent text-[11px] text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none"
          />
          <div className="inline-flex items-center gap-1">
            {QUICK_PALETTE.slice(0, 6).map((hex) => (
              <button
                key={hex}
                type="button"
                onClick={() => setNewTagColor(hex)}
                aria-label={`Chọn màu ${hex}`}
                className={`w-3.5 h-3.5 rounded-full cursor-pointer transition-transform ${
                  newTagColor === hex ? 'scale-125 ring-1 ring-[var(--color-text-primary)]' : 'opacity-80 hover:opacity-100'
                }`}
                style={{ backgroundColor: hex }}
              />
            ))}
          </div>
          <button
            type="submit"
            disabled={!newTagName.trim() || saving}
            className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-[var(--color-accent)] text-[var(--color-text-on-accent)] hover:opacity-90 disabled:opacity-40 cursor-pointer"
          >
            Lưu
          </button>
          <button
            type="button"
            onClick={() => {
              setAddingNew(false);
              setNewTagName('');
              setErrorMsg('');
            }}
            aria-label="Hủy thêm nhãn"
            className="w-5 h-5 inline-flex items-center justify-center rounded-full text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
          >
            <X size={11} />
          </button>
        </form>
      )}

      {errorMsg && (
        <span className="text-[11px] text-[var(--color-danger)] ml-1">{errorMsg}</span>
      )}
    </div>
  );
}
