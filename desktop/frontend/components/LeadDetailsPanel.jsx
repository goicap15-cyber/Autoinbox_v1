import React, { useState, useEffect, useRef } from 'react';
import { Phone, Star, Bell, Archive, X, UserRound } from 'lucide-react';
import EmptyState from './EmptyState.jsx';
import { ConfirmDialog, Toast } from './CrmFeedback.jsx';
import { HexColorPicker } from 'react-colorful';
import {
  STARTER_TAGS,
  DEFAULT_LEAD_TAGS,
  DEFAULT_TAG_NAMES,
  MAX_TAG_LENGTH,
  MAX_TAGS_PER_CONTACT,
  parseTags,
  hasTag,
  addTag,
  removeTag,
  toggleTag,
  areTagsEqual,
} from '../utils/tags.js';
import { parseCustomFields, addCustomField, removeCustomField } from '../utils/customFields.js';
import {
  PHONE_SOURCE_LABELS,
  pickAvatarColor,
  pickInitials,
  toDateTimeLocal,
  Divider,
  ExportFooter,
} from './leadDetails/leadDetailsUtils.jsx';
import LeadProfileHeader from './leadDetails/LeadProfileHeader.jsx';
import LeadContactForm from './leadDetails/LeadContactForm.jsx';
import LeadReminderSection from './leadDetails/LeadReminderSection.jsx';
import LeadTagEditor from './leadDetails/LeadTagEditor.jsx';
import { LeadNotesPreview, LeadNotesAndHistoryTabs } from './leadDetails/LeadNotesAndHistoryTab.jsx';

let cachedPanelLeadTags = null;

export default function LeadDetailsPanel({ contactInfo, onSaveContact, onExportLeads, onCloseDrawer, leadStatuses = [], onCreateLeadStatus, onDeleteLeadStatus, onSetReminder, onCompleteReminder, onCancelReminder, onArchiveThread }) {
  const [activeTab, setActiveTab] = useState('INFO');
  const [profileCopied, setProfileCopied] = useState(false);
  // Màu nhãn khách hàng (bảng lead_tags): map lowercase name -> hex
  const [tagColors, setTagColors] = useState({});
  const [colorPickerTag, setColorPickerTag] = useState(null);
  // Danh sách định nghĩa nhãn từ bảng lead_tags (để chip chưa chọn vẫn hiện)
  const [tagDefs, setTagDefs] = useState([]);
  const [deletingTagId, setDeletingTagId] = useState(null);
  // Palette màu inline cho nhãn mới (luôn hiển thị trong editor)
  const TAG_PALETTE = ['#22C55E', '#3B82F6', '#F59E0B', '#EF4444', '#8B5CF6', '#EC4899',
    '#14B8A6', '#F97316', '#6366F1', '#84CC16', '#0EA5E9', '#64748B'];
  const [newTagColor, setNewTagColor] = useState({ bg: '#6366F1', text: '#FFFFFF' });
  const newTagColorRef = useRef(newTagColor);
  useEffect(() => { newTagColorRef.current = newTagColor; }, [newTagColor]);
  useEffect(() => {
    let cancelled = false;
    const applyRows = (rows) => {
      if (cancelled || !Array.isArray(rows)) return;
      const map = {};
      DEFAULT_LEAD_TAGS.forEach((def) => {
        map[def.name.toLowerCase()] = { bg: def.color, text: def.text_color || '#FFFFFF' };
      });
      rows.forEach((row) => {
        map[String(row.name || '').toLowerCase()] = {
          bg: row.color || '#6366F1',
          text: row.text_color || '#FFFFFF'
        };
      });
      setTagColors(map);
      setTagDefs(rows);
    };
    const fetchLeadTags = (force = false) => {
      if (!force && cachedPanelLeadTags !== null) {
        applyRows(cachedPanelLeadTags);
        return;
      }
      fetch('/api/lead-tags').then((r) => (r.ok ? r.json() : [])).then((rows) => {
        if (Array.isArray(rows)) cachedPanelLeadTags = rows;
        applyRows(rows);
      }).catch(() => {});
    };
    fetchLeadTags(false);
    const onUpdated = () => {
      cachedPanelLeadTags = null;
      fetchLeadTags(true);
    };
    window.addEventListener('crm:lead-tags-updated', onUpdated);
    return () => {
      cancelled = true;
      window.removeEventListener('crm:lead-tags-updated', onUpdated);
    };
  }, []);
  const [nickname, setNickname] = useState('');
  const [phone, setPhone] = useState('');
  const [acceptingPhoneCandidateId, setAcceptingPhoneCandidateId] = useState(null);
  const [phoneCandidateError, setPhoneCandidateError] = useState('');
  const [email, setEmail] = useState('');
  const [address, setAddress] = useState('');
  const [notes, setNotes] = useState('');
  const [leadCaptured, setLeadCaptured] = useState(false);
  const [statusId, setStatusId] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [notice, setNotice] = useState(null);
  const [isReminderEditorOpen, setIsReminderEditorOpen] = useState(false);
  const [reminderDueAt, setReminderDueAt] = useState(() => toDateTimeLocal());
  const [reminderNote, setReminderNote] = useState('');
  const [reminderError, setReminderError] = useState('');
  const [savingReminder, setSavingReminder] = useState(false);
  const [showCreateStatus, setShowCreateStatus] = useState(false);
  const [newStatusName, setNewStatusName] = useState('');
  const [newStatusColor, setNewStatusColor] = useState('#2684FF');
  const [isColorPickerOpen, setIsColorPickerOpen] = useState(false);
  const [creatingStatus, setCreatingStatus] = useState(false);
  const [createStatusError, setCreateStatusError] = useState('');
  const colorTriggerRef = useRef(null);

  // Tags state (Spec 028)
  const [committedTags, setCommittedTags] = useState(() => parseTags(contactInfo?.tags));
  const [draftTags, setDraftTags] = useState([]);
  const [isTagEditorOpen, setIsTagEditorOpen] = useState(false);
  const [customTagInput, setCustomTagInput] = useState('');
  const [tagError, setTagError] = useState('');
  const [tagSaveError, setTagSaveError] = useState('');
  const [vipSaveError, setVipSaveError] = useState('');
  const [savingTags, setSavingTags] = useState(false);
  const tagOpenerRef = useRef(null);
  const tagInputRef = useRef(null);
  // Keep an immediately-current draft for consecutive Add/Enter actions.
  // React state is async; reading draftTags again before the next render used
  // to reuse the previous array and silently lose the 2nd/3rd custom label.
  const draftTagsRef = useRef([]);
  const activeTagContactRef = useRef('');
  const tagOperationRef = useRef(0);

  // Custom detail fields state ("+ Thêm chi tiết")
  const [committedCustomFields, setCommittedCustomFields] = useState(() => parseCustomFields(contactInfo?.custom_fields));
  const [showAddDetail, setShowAddDetail] = useState(false);
  const [newDetailLabel, setNewDetailLabel] = useState('');
  const [newDetailValue, setNewDetailValue] = useState('');
  const [customFieldError, setCustomFieldError] = useState('');
  const [savingCustomFields, setSavingCustomFields] = useState(false);

  const [saving, setSaving] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const successTimerRef = useRef(null);

  // A tag-save response may only update the customer for which it started.
  const currentTagContactKey = contactInfo?.thread_id == null ? '' : String(contactInfo.thread_id);
  if (activeTagContactRef.current !== currentTagContactKey) {
    activeTagContactRef.current = currentTagContactKey;
    tagOperationRef.current += 1;
  }

  useEffect(() => {
    if (!contactInfo) return;
    setNickname(contactInfo.nickname || '');
    setPhone(contactInfo.phone || '');
    setAcceptingPhoneCandidateId(null);
    setPhoneCandidateError('');
    setEmail(contactInfo.email || '');
    setAddress(contactInfo.address || '');
    setNotes(contactInfo.notes || '');
    setLeadCaptured(Boolean(contactInfo.lead_captured));
    setStatusId(contactInfo.status_id != null ? Number(contactInfo.status_id) : null);
    setShowCreateStatus(false);
    setNewStatusName('');
    setNewStatusColor('#2684FF');
    setIsColorPickerOpen(false);
    setCreatingStatus(false);
    setCreateStatusError('');
    setConfirmation(null);
    setNotice(null);
    setIsReminderEditorOpen(false);
    setReminderDueAt(toDateTimeLocal(contactInfo.reminder_due_at));
    setReminderNote(contactInfo.reminder_note || '');
    setReminderError('');
    setSavingReminder(false);

    // Tags sync & reset on contact switch
    setCommittedTags(parseTags(contactInfo.tags));
    setDraftTags([]);
    draftTagsRef.current = [];
    setIsTagEditorOpen(false);
    setCustomTagInput('');
    setTagError('');
    setTagSaveError('');
    setVipSaveError('');
    setSavingTags(false);

    // Custom detail fields sync & reset on contact switch
    setCommittedCustomFields(parseCustomFields(contactInfo.custom_fields));
    setShowAddDetail(false);
    setNewDetailLabel('');
    setNewDetailValue('');
    setCustomFieldError('');
    setSavingCustomFields(false);
  }, [
    contactInfo?.thread_id,
    contactInfo?.name,
    contactInfo?.contact_name,
    contactInfo?.avatar_url,
    contactInfo?.nickname,
    contactInfo?.phone,
    contactInfo?.email,
    contactInfo?.address,
    contactInfo?.notes,
    contactInfo?.lead_captured,
    contactInfo?.status_id,
    contactInfo?.reminder_due_at,
    contactInfo?.reminder_note,
    contactInfo?.tags,
    contactInfo?.custom_fields
  ]);

  useEffect(() => () => {
    if (successTimerRef.current) clearTimeout(successTimerRef.current);
  }, []);

  const currentStatus = leadStatuses.find((s) => s.id === statusId) || null;

  const savePayload = (override = {}) => ({
    ...contactInfo,
    nickname,
    phone,
    email,
    address,
    notes,
    tags: committedTags,
    lead_captured: leadCaptured,
    status_id: statusId,
    custom_fields: committedCustomFields,
    ...override
  });

  const handleToggleTag = async (tagToToggle, fromVipQuickAction = false) => {
    if (savingTags) return;
    const previousTags = [...committedTags];
    const toggleResult = toggleTag(committedTags, tagToToggle);
    if (toggleResult.error) {
      setTagSaveError(toggleResult.error);
      if (fromVipQuickAction) setVipSaveError(toggleResult.error);
      return;
    }
    if (areTagsEqual(previousTags, toggleResult.tags)) return;

    // Bỏ tích chỉ gỡ nhãn khỏi khách, không được làm mất định nghĩa nhãn:
    // nhãn cũ chưa có trong bảng lead_tags sẽ được tạo để chip vẫn hiện xám.
    const wasAttached = hasTag(previousTags, tagToToggle);
    const stillAttached = hasTag(toggleResult.tags, tagToToggle);
    if (wasAttached && !stillAttached) {
      const lk = String(tagToToggle).toLowerCase();
      const known = tagDefs.some((d) => String((d && d.name) || '').toLowerCase() === lk)
        || Object.prototype.hasOwnProperty.call(tagColors, lk);
      if (!known) {
        const fallback = tagColors[lk] || { bg: '#6366F1', text: '#FFFFFF' };
        setTagDefs((prev) => (prev.some((d) => String((d && d.name) || '').toLowerCase() === lk)
          ? prev : [...prev, { name: tagToToggle, color: fallback.bg, text_color: fallback.text }]));
        fetch('/api/lead-tags', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: tagToToggle, color: fallback.bg, text_color: fallback.text })
        }).catch(() => {});
      }
    }

    const operationId = tagOperationRef.current + 1;
    tagOperationRef.current = operationId;
    setCommittedTags(toggleResult.tags);
    setTagSaveError('');
    if (fromVipQuickAction) setVipSaveError('');
    setSavingTags(true);
    try {
      await onSaveContact?.(savePayload({ tags: toggleResult.tags }));
    } catch (err) {
      if (tagOperationRef.current === operationId) {
        const message = 'Không thể lưu thay đổi nhãn. Vui lòng thử lại.';
        setCommittedTags(previousTags);
        setTagSaveError(message);
        if (fromVipQuickAction) setVipSaveError(message);
      }
    } finally {
      if (tagOperationRef.current === operationId) {
        setSavingTags(false);
      }
    }
  };

  const handleOpenTagEditor = (openerElement) => {
    tagOpenerRef.current = openerElement || null;
    const nextDraft = [...committedTags];
    draftTagsRef.current = nextDraft;
    setDraftTags(nextDraft);
    setCustomTagInput('');
    setTagError('');
    setTagSaveError('');
    setIsTagEditorOpen(true);
    setTimeout(() => {
      tagInputRef.current?.focus();
    }, 50);
  };

  const handleCloseTagEditor = () => {
    setIsTagEditorOpen(false);
    setDraftTags([]);
    draftTagsRef.current = [];
    setCustomTagInput('');
    setTagError('');
    setTagSaveError('');
    if (tagOpenerRef.current && typeof tagOpenerRef.current.focus === 'function') {
      setTimeout(() => {
        try {
          tagOpenerRef.current?.focus();
        } catch (_) {}
      }, 0);
    }
  };

  const handleAddCustomField = async () => {
    if (savingCustomFields) return;
    const previous = committedCustomFields;
    const result = addCustomField(committedCustomFields, { label: newDetailLabel, value: newDetailValue });
    if (result.error) {
      setCustomFieldError(result.error);
      return;
    }
    setCommittedCustomFields(result.fields);
    setCustomFieldError('');
    setSavingCustomFields(true);
    try {
      await onSaveContact?.(savePayload({ custom_fields: result.fields }));
      setShowAddDetail(false);
      setNewDetailLabel('');
      setNewDetailValue('');
    } catch (err) {
      setCommittedCustomFields(previous);
      setCustomFieldError('Không thể lưu trường chi tiết. Vui lòng thử lại.');
    } finally {
      setSavingCustomFields(false);
    }
  };

  const handleRemoveCustomField = async (indexToRemove) => {
    if (savingCustomFields) return;
    const previous = committedCustomFields;
    const updated = removeCustomField(committedCustomFields, indexToRemove);
    setCommittedCustomFields(updated);
    setSavingCustomFields(true);
    try {
      await onSaveContact?.(savePayload({ custom_fields: updated }));
    } catch (err) {
      setCommittedCustomFields(previous);
      setCustomFieldError('Không thể xóa trường chi tiết. Vui lòng thử lại.');
    } finally {
      setSavingCustomFields(false);
    }
  };

  const handleCancelAddDetail = () => {
    setShowAddDetail(false);
    setNewDetailLabel('');
    setNewDetailValue('');
    setCustomFieldError('');
  };

  const handleAddDraftTag = () => {
    const trimmed = String(tagInputRef.current?.value ?? customTagInput).trim();
    if (!trimmed) {
      setTagError('Tên nhãn không được để trống.');
      return false;
    }
    const result = addTag(draftTagsRef.current, trimmed);
    if (result.error) {
      setTagError(result.error);
      return false;
    }
    draftTagsRef.current = result.tags;
    setDraftTags(result.tags);
    setCustomTagInput('');
    setTagError('');
    // Luu mau va dinh nghia cho nhan vua them (palette inline chon TRUOC khi bam Them)
    const chosen = newTagColorRef.current;
    const lk = trimmed.toLowerCase();
    setTagColors((prev) => ({ ...prev, [lk]: { bg: chosen.bg, text: chosen.text } }));
    setTagDefs((prev) => (prev.some((d) => String((d && d.name) || '').toLowerCase() === lk)
      ? prev : [...prev, { name: trimmed, color: chosen.bg, text_color: chosen.text }]));
    fetch('/api/lead-tags', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: trimmed, color: chosen.bg, text_color: chosen.text })
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((saved) => {
        if (!saved || !saved.id) return;
        const savedLower = String(saved.name || trimmed).toLowerCase();
        setTagDefs((prev) =>
          prev.map((d) =>
            String((d && d.name) || '').toLowerCase() === savedLower
              ? { ...d, id: saved.id, name: saved.name || d.name, color: saved.color || d.color, text_color: saved.text_color || d.text_color }
              : d
          )
        );
        window.dispatchEvent(new CustomEvent('crm:lead-tags-updated'));
      })
      .catch(() => {});
    setNewTagColor({ bg: '#6366F1', text: '#FFFFFF' });
    return true;
  };

  const handleSaveTagColor = async (tagName, hex) => {
    setColorPickerTag(null);
    setTagColors((prev) => ({ ...prev, [String(tagName).toLowerCase()]: hex }));
    try {
      await fetch('/api/lead-tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: tagName, color: hex })
      });
    } catch (_) {}
  };

  const handleRemoveDraftTag = (tagToRemove) => {
    const updated = removeTag(draftTagsRef.current, tagToRemove);
    draftTagsRef.current = updated;
    setDraftTags(updated);
    setTagError('');
  };

  const handleDeleteTagDef = async (tagDef) => {
    if (!tagDef || !tagDef.id) return;
    setDeletingTagId(tagDef.id);
    setTagSaveError('');
    try {
      const res = await fetch(`/api/lead-tags/${tagDef.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        setTagSaveError(errData.error || 'Không thể xóa nhãn. Vui lòng thử lại.');
        return;
      }
      const targetLower = String(tagDef.name || '').trim().toLowerCase();
      setTagDefs((prev) => prev.filter((d) => Number(d.id) !== Number(tagDef.id)));
      setCommittedTags((prev) => prev.filter((t) => String(t || '').trim().toLowerCase() !== targetLower));
      const nextDraft = draftTagsRef.current.filter((t) => String(t || '').trim().toLowerCase() !== targetLower);
      draftTagsRef.current = nextDraft;
      setDraftTags(nextDraft);
      setTagColors((prev) => {
        const next = { ...prev };
        delete next[targetLower];
        return next;
      });
      if (colorPickerTag && String(colorPickerTag.name || '').trim().toLowerCase() === targetLower) {
        setColorPickerTag(null);
      }
      window.dispatchEvent(new CustomEvent('crm:lead-tags-updated'));
    } catch (_) {
      setTagSaveError('Không thể xóa nhãn. Vui lòng thử lại.');
    } finally {
      setDeletingTagId(null);
    }
  };

  const handleRequestDeleteTagDef = (tagDef) => {
    if (!tagDef || !tagDef.id) return;
    setConfirmation({
      tone: 'danger',
      title: `Xóa hẳn nhãn "${tagDef.name}"?`,
      description: 'Nhãn này sẽ bị xóa vĩnh viễn khỏi danh sách nhãn và tự động gỡ khỏi tất cả khách hàng đang gắn nhãn này.',
      confirmLabel: 'Xóa hẳn',
      onConfirm: () => handleDeleteTagDef(tagDef),
    });
  };

  const handleApplyDraftTags = async () => {
    if (savingTags) return;
    const pendingInput = String(tagInputRef.current?.value ?? customTagInput).trim();
    if (pendingInput && !handleAddDraftTag()) {
      return;
    }
    const latestDraftTags = [...draftTagsRef.current];
    if (areTagsEqual(committedTags, latestDraftTags)) {
      handleCloseTagEditor();
      return;
    }

    const previousTags = [...committedTags];
    setCommittedTags(latestDraftTags);
    setSavingTags(true);
    setTagSaveError('');
    try {
      await onSaveContact?.(savePayload({ tags: latestDraftTags }));
      handleCloseTagEditor();
    } catch (err) {
      setCommittedTags(previousTags);
      setTagSaveError('Lưu nhãn thất bại. Vui lòng thử lại.');
    } finally {
      setSavingTags(false);
    }
  };

  const handleCreateStatus = async () => {
    const name = newStatusName.trim();
    if (!name || creatingStatus) return;
    setCreatingStatus(true);
    setCreateStatusError('');
    try {
      const created = await onCreateLeadStatus?.(name, newStatusColor);
      if (created?.id == null) {
        setCreateStatusError('Không thể tạo trạng thái. Vui lòng thử lại.');
        return;
      }
      setStatusId(Number(created.id));
      setShowCreateStatus(false);
      setNewStatusName('');
      setNewStatusColor('#2684FF');
      setIsColorPickerOpen(false);
    } finally {
      setCreatingStatus(false);
    }
  };

  const handleDeleteStatus = () => {
    if (!currentStatus) return;
    const deletingStatus = currentStatus;
    setConfirmation({
      tone: 'danger',
      title: 'Xóa trạng thái?',
      description: `Các hội thoại đang dùng “${deletingStatus.name}” sẽ chuyển về “Chưa đặt”. Thao tác này không thể hoàn tác.`,
      confirmLabel: 'Xóa trạng thái',
      onConfirm: async () => {
        const success = await onDeleteLeadStatus?.(deletingStatus.id);
        if (!success) throw new Error('Không thể xóa trạng thái. Vui lòng thử lại.');
        setStatusId(null);
        setNotice({ tone: 'success', message: 'Đã xóa trạng thái.' });
      }
    });
  };

  const handleToggleLead = async () => {
    const updated = !leadCaptured;
    setLeadCaptured(updated);
    await onSaveContact?.(savePayload({ lead_captured: updated }));
  };

  // spec 035: a deliberate accept action for a dated phone candidate. Sends
  // phone_capture_id so the server resolves and adopts that exact capture's
  // normalized value/provenance (never a free-text phone edit) - the local
  // optimistic update mirrors what the server will do, since onSaveContact
  // commits the payload object as-is rather than the server's response.
  const handleAcceptPhoneCandidate = async (candidate) => {
    if (acceptingPhoneCandidateId) return;
    setAcceptingPhoneCandidateId(candidate.id);
    setPhoneCandidateError('');
    try {
      await onSaveContact?.(savePayload({
        phone: candidate.normalized_phone,
        phone_capture_id: candidate.id,
        phone_source: 'message_capture',
        phone_captured_at: Number(candidate.message_timestamp_ms) > 0
          ? new Date(Number(candidate.message_timestamp_ms)).toISOString()
          : candidate.detected_at
      }));
      setPhone(candidate.normalized_phone);
    } catch (err) {
      setPhoneCandidateError(err?.message || 'Không thể chọn số điện thoại này. Vui lòng thử lại.');
    } finally {
      setAcceptingPhoneCandidateId(null);
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setSaveSuccess(false);
    try {
      await onSaveContact?.(savePayload());
      setSaveSuccess(true);
      successTimerRef.current = setTimeout(() => setSaveSuccess(false), 2000);
    } finally {
      setSaving(false);
    }
  };

  if (!contactInfo) {
    return (
      <div className="w-[var(--lead-panel-width)] bg-[var(--color-bg-panel)] border-l border-[var(--color-border)] flex flex-col h-full shrink-0 select-none">
        <div className="h-[var(--header-height)] border-b border-[var(--color-border)] px-4 flex items-center justify-between shrink-0">
          <h3 className="font-bold text-[var(--color-text-primary)] text-base">Thông tin khách hàng</h3>
        </div>
        <div className="flex-1 min-h-0 overflow-y-auto">
          <EmptyState icon={UserRound} title="Chưa chọn hội thoại" description="Chọn một hội thoại để xem thông tin khách hàng." />
        </div>
        <ExportFooter onExportLeads={onExportLeads} />
      </div>
    );
  }

  const isPlaceholderFacebookName = (val) => {
    const norm = String(val || '').trim().toLocaleLowerCase('vi-VN');
    return !norm || norm === 'khách hàng' || norm.startsWith('khách hàng (') || norm === 'customer' || norm === 'người dùng facebook' || norm === 'facebook user';
  };
  const facebookName = (!isPlaceholderFacebookName(contactInfo.contact_name) ? contactInfo.contact_name : '')
    || (!isPlaceholderFacebookName(contactInfo.name) ? contactInfo.name : '')
    || contactInfo.contact_name
    || contactInfo.name
    || 'Khách hàng';
  const name = nickname.trim() || facebookName;
  const effectiveLeadCaptured = Boolean(leadCaptured || String(phone || '').trim() || String(email || '').trim());
  const nameInitials = pickInitials(name);
  const avatarColor = pickAvatarColor(contactInfo.thread_id || name);
  const accountText = contactInfo.account_name || contactInfo.account_id || 'FB Account';

  const openReminderEditor = () => {
    setReminderDueAt(toDateTimeLocal(contactInfo.reminder_due_at));
    setReminderNote(contactInfo.reminder_note || '');
    setReminderError('');
    setIsReminderEditorOpen(true);
  };

  const closeReminderEditor = () => {
    setIsReminderEditorOpen(false);
    setReminderError('');
  };

  const handleSaveReminder = async () => {
    const dueAt = new Date(reminderDueAt);
    if (Number.isNaN(dueAt.getTime()) || dueAt.getTime() <= Date.now()) {
      setReminderError('Hãy chọn thời điểm ở tương lai.');
      return;
    }
    setSavingReminder(true);
    setReminderError('');
    try {
      await onSetReminder?.(contactInfo.thread_id, dueAt.toISOString(), reminderNote);
      closeReminderEditor();
    } catch (error) {
      setReminderError(error.message || 'Không thể lưu nhắc. Vui lòng thử lại.');
    } finally {
      setSavingReminder(false);
    }
  };

  const handleCompleteReminder = async () => {
    setSavingReminder(true);
    setReminderError('');
    try {
      await onCompleteReminder?.(contactInfo.thread_id);
      closeReminderEditor();
    } catch (error) {
      setReminderError(error.message || 'Không thể hoàn thành nhắc.');
    } finally {
      setSavingReminder(false);
    }
  };

  const handleCancelReminder = () => {
    setConfirmation({
      tone: 'danger',
      title: 'Hủy lời nhắc?',
      description: 'Lời nhắc này sẽ không còn xuất hiện trong danh sách chăm sóc.',
      confirmLabel: 'Hủy lời nhắc',
      onConfirm: async () => {
        await onCancelReminder?.(contactInfo.thread_id);
        closeReminderEditor();
        setNotice({ tone: 'success', message: 'Đã hủy lời nhắc.' });
      }
    });
  };

  const archiveThread = async (restore) => {
    try {
      await onArchiveThread?.(contactInfo.thread_id, restore);
      setNotice({ tone: 'success', message: restore ? 'Đã khôi phục hội thoại vào Inbox.' : 'Đã lưu trữ hội thoại.' });
    } catch (error) {
      setNotice({ tone: 'error', message: error.message || 'Không thể cập nhật lưu trữ.' });
    }
  };

  const handleArchiveAction = () => {
    const restore = Boolean(contactInfo.archived_at);
    if (restore) {
      archiveThread(true);
      return;
    }
    setConfirmation({
      tone: 'primary',
      title: 'Lưu trữ hội thoại?',
      description: 'Tin nhắn và thông tin khách vẫn được giữ nguyên. Hội thoại sẽ được ẩn khỏi Inbox cho đến khi khôi phục hoặc khách nhắn tin mới.',
      confirmLabel: 'Lưu trữ',
      onConfirm: () => archiveThread(false)
    });
  };

  // Mọi nhãn hiển thị: 4 nhãn mặc định + định nghĩa lead_tags + nhãn đang gắn
  const allTagDefs = (() => {
    const seen = new Set();
    const list = [];
    const push = (name) => {
      const key = String(name || '').trim();
      if (!key) return;
      const lk = key.toLowerCase();
      if (seen.has(lk)) return;
      seen.add(lk);
      list.push(key);
    };
    DEFAULT_TAG_NAMES.forEach(push);
    tagDefs.forEach((d) => push(d && d.name));
    committedTags.forEach(push);
    return list;
  })();

  // Các nhãn tùy chỉnh có thể xóa hẳn khỏi hệ thống (không bao gồm 4 nhãn mặc định)
  const customTagDefs = tagDefs.filter(
    (d) => d && d.id && !DEFAULT_TAG_NAMES.some((s) => s.toLowerCase() === String(d.name || '').trim().toLowerCase())
  );

  // Popover đổi màu nhãn — dùng chung trong và ngoài editor.
  // Chỉ tạo JSX khi colorPickerTag có giá trị: biểu thức trong JSX được tính
  // ngay lúc tạo phần tử, đọc .name trên null sẽ làm sập toàn bộ app.
  const colorPickerPopover = colorPickerTag ? (
    <div className="p-3 rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-surface)] space-y-2">
      <div className="text-[11px] font-semibold text-[var(--color-text-primary)]">
        Màu nhãn: {colorPickerTag.name}
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[10px] text-[var(--color-text-muted)] w-14 shrink-0">Màu nền</span>
        <HexColorPicker
          color={colorPickerTag.bg}
          onChange={(hex) => setColorPickerTag((prev) => ({ ...prev, bg: hex }))}
        />
      </div>
      <div className="flex items-center gap-2">
        <span className="text-[10px] text-[var(--color-text-muted)] w-14 shrink-0">Màu chữ</span>
        <HexColorPicker
          color={colorPickerTag.text}
          onChange={(hex) => setColorPickerTag((prev) => ({ ...prev, text: hex }))}
        />
      </div>
      <div className="flex items-center gap-2 pt-1">
        <span
          className="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-semibold border"
          style={{ backgroundColor: colorPickerTag.bg, color: colorPickerTag.text, borderColor: colorPickerTag.bg }}
        >
          Xem trước
        </span>
        <button
          type="button"
          onClick={async () => {
            const name = colorPickerTag.name;
            setTagColors((prev) => ({ ...prev, [name.toLowerCase()]: { bg: colorPickerTag.bg, text: colorPickerTag.text } }));
            try {
              await fetch('/api/lead-tags', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, color: colorPickerTag.bg, text_color: colorPickerTag.text })
              });
              window.dispatchEvent(new CustomEvent('crm:lead-tags-updated'));
            } catch (_) {}
            setColorPickerTag(null);
          }}
          className="ml-auto px-2.5 py-1 rounded-lg text-[11px] font-bold bg-[var(--color-accent)] text-[var(--color-text-on-accent)] hover:opacity-90 transition-opacity cursor-pointer"
        >
          Lưu màu
        </button>
        <button
          type="button"
          onClick={() => setColorPickerTag(null)}
          className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-[var(--color-text-muted)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
        >
          Đóng
        </button>
      </div>
    </div>
  ) : null;

  const isVip = hasTag(committedTags, 'VIP');
  const quickActions = [
    { icon: Phone, label: 'Gọi', className: 'text-[var(--color-success)] bg-[var(--color-success-subtle)]' },
    { icon: Star, label: 'VIP', className: 'text-[var(--color-warning)] bg-[var(--color-warning-subtle)]' },
    { id: 'reminder', icon: Bell, label: 'Nhắc', className: 'text-[var(--color-accent)] bg-[var(--color-accent-subtle)]' },
    { id: 'archive', icon: Archive, label: contactInfo.archived_at ? 'Khôi phục' : 'Lưu', className: 'text-[var(--color-text-secondary)] bg-[var(--color-bg-surface)]' }
  ];

  return (
    <div className="w-[var(--lead-panel-width)] bg-[var(--color-bg-panel)] border-l border-[var(--color-border)] flex flex-col h-full shrink-0 select-none">
      <LeadProfileHeader
                avatarColor={avatarColor}
                closeReminderEditor={closeReminderEditor}
                contactInfo={contactInfo}
                currentStatus={currentStatus}
                handleArchiveAction={handleArchiveAction}
                handleCancelReminder={handleCancelReminder}
                handleCompleteReminder={handleCompleteReminder}
                handleSaveReminder={handleSaveReminder}
                handleToggleLead={handleToggleLead}
                handleToggleTag={handleToggleTag}
                isReminderEditorOpen={isReminderEditorOpen}
                isTagEditorOpen={isTagEditorOpen}
                isVip={isVip}
                leadCaptured={effectiveLeadCaptured}
                name={name}
                nameInitials={nameInitials}
                onCloseDrawer={onCloseDrawer}
                openReminderEditor={openReminderEditor}
                profileCopied={profileCopied}
                quickActions={quickActions}
                reminderDueAt={reminderDueAt}
                reminderError={reminderError}
                reminderNote={reminderNote}
                savingReminder={savingReminder}
                savingTags={savingTags}
                setProfileCopied={setProfileCopied}
                setReminderDueAt={setReminderDueAt}
                setReminderNote={setReminderNote}
                setVipSaveError={setVipSaveError}
                vipSaveError={vipSaveError}
              />

      {/* Tabs */}
      <div className="grid grid-cols-3 gap-1 bg-[var(--color-bg-surface)] p-1 mx-4 mt-3 rounded-xl shrink-0">
        {[
          { id: 'INFO', label: 'Thông tin' },
          { id: 'NOTES', label: 'Ghi chú' },
          { id: 'HISTORY', label: 'Lịch sử' }
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setActiveTab(tab.id)}
            className={`h-8 text-xs font-bold rounded-lg transition-colors ${
              activeTab === tab.id
                ? 'bg-[var(--color-bg-panel)] text-[var(--color-text-primary)] shadow-sm'
                : 'text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)]'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        <div className="px-4 py-4">
          {activeTab === 'INFO' && (
            <>
              <LeadContactForm
                PHONE_SOURCE_LABELS={PHONE_SOURCE_LABELS}
                acceptingPhoneCandidateId={acceptingPhoneCandidateId}
                accountText={accountText}
                address={address}
                committedCustomFields={committedCustomFields}
                contactInfo={contactInfo}
                customFieldError={customFieldError}
                email={email}
                facebookName={facebookName}
                handleAcceptPhoneCandidate={handleAcceptPhoneCandidate}
                handleAddCustomField={handleAddCustomField}
                handleCancelAddDetail={handleCancelAddDetail}
                handleRemoveCustomField={handleRemoveCustomField}
                newDetailLabel={newDetailLabel}
                newDetailValue={newDetailValue}
                nickname={nickname}
                phone={phone}
                phoneCandidateError={phoneCandidateError}
                savingCustomFields={savingCustomFields}
                setAddress={setAddress}
                setCustomFieldError={setCustomFieldError}
                setEmail={setEmail}
                setNewDetailLabel={setNewDetailLabel}
                setNewDetailValue={setNewDetailValue}
                setNickname={setNickname}
                setPhone={setPhone}
                setShowAddDetail={setShowAddDetail}
                showAddDetail={showAddDetail}
              />

              <Divider />

              <LeadReminderSection
                colorTriggerRef={colorTriggerRef}
                createStatusError={createStatusError}
                creatingStatus={creatingStatus}
                currentStatus={currentStatus}
                handleCreateStatus={handleCreateStatus}
                handleDeleteStatus={handleDeleteStatus}
                isColorPickerOpen={isColorPickerOpen}
                leadStatuses={leadStatuses}
                newStatusColor={newStatusColor}
                newStatusName={newStatusName}
                setCreateStatusError={setCreateStatusError}
                setCreatingStatus={setCreatingStatus}
                setIsColorPickerOpen={setIsColorPickerOpen}
                setNewStatusColor={setNewStatusColor}
                setNewStatusName={setNewStatusName}
                setShowCreateStatus={setShowCreateStatus}
                setStatusId={setStatusId}
                showCreateStatus={showCreateStatus}
                statusId={statusId}
              />

              <Divider />

              <LeadTagEditor
                MAX_TAGS_PER_CONTACT={MAX_TAGS_PER_CONTACT}
                MAX_TAG_LENGTH={MAX_TAG_LENGTH}
                TAG_PALETTE={TAG_PALETTE}
                allTagDefs={allTagDefs}
                colorPickerPopover={colorPickerPopover}
                colorPickerTag={colorPickerTag}
                committedTags={committedTags}
                customTagDefs={customTagDefs}
                customTagInput={customTagInput}
                deletingTagId={deletingTagId}
                draftTags={draftTags}
                handleAddDraftTag={handleAddDraftTag}
                handleApplyDraftTags={handleApplyDraftTags}
                handleCloseTagEditor={handleCloseTagEditor}
                handleOpenTagEditor={handleOpenTagEditor}
                handleRemoveDraftTag={handleRemoveDraftTag}
                handleRequestDeleteTagDef={handleRequestDeleteTagDef}
                handleToggleTag={handleToggleTag}
                hasTag={hasTag}
                isTagEditorOpen={isTagEditorOpen}
                newTagColor={newTagColor}
                savingTags={savingTags}
                setColorPickerTag={setColorPickerTag}
                setCustomTagInput={setCustomTagInput}
                setNewTagColor={setNewTagColor}
                setTagError={setTagError}
                setTagSaveError={setTagSaveError}
                tagColors={tagColors}
                tagError={tagError}
                tagInputRef={tagInputRef}
                tagSaveError={tagSaveError}
              />

              <Divider />

              <LeadNotesPreview notes={notes} setActiveTab={setActiveTab} />
            </>
          )}

          <LeadNotesAndHistoryTabs
            activeTab={activeTab}
            notes={notes}
            setNotes={setNotes}
            contactInfo={contactInfo}
            leadCaptured={leadCaptured}
          />
        </div>
      </div>

      <ConfirmDialog
        isOpen={Boolean(confirmation)}
        title={confirmation?.title || ''}
        description={confirmation?.description || ''}
        confirmLabel={confirmation?.confirmLabel}
        tone={confirmation?.tone}
        onClose={() => setConfirmation(null)}
        onConfirm={async () => {
          try {
            await confirmation?.onConfirm?.();
            setConfirmation(null);
          } catch (error) {
            setConfirmation(null);
            setNotice({ tone: 'error', message: error.message || 'Thao tác không thành công. Vui lòng thử lại.' });
          }
        }}
      />
      <Toast notice={notice} onDismiss={() => setNotice(null)} />

      <div className="border-t border-[var(--color-border)] bg-[var(--color-bg-panel)] shrink-0 p-3.5 space-y-2.5">
        <button
          type="button"
          onClick={handleSave}
          disabled={saving}
          className={`w-full h-9.5 rounded-xl text-xs font-semibold transition-colors ${
            saveSuccess
              ? 'bg-[var(--color-success-subtle)] text-[var(--color-success)] border border-[var(--color-success)]/30'
              : 'bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] disabled:opacity-40 text-[var(--color-text-on-accent)] shadow-sm'
          }`}
        >
          {saving ? 'Đang lưu...' : saveSuccess ? 'Đã cập nhật' : 'Lưu thông tin'}
        </button>
        <ExportFooter onExportLeads={onExportLeads} />
      </div>
    </div>
  );
}
