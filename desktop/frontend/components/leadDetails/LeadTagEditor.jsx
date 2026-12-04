import React from 'react';
import { X, Tag, Plus, Check, Trash2 } from 'lucide-react';
import { getTagChipStyle, SectionTitle } from './leadDetailsUtils.jsx';

export default function LeadTagEditor({
  MAX_TAGS_PER_CONTACT,
  MAX_TAG_LENGTH,
  TAG_PALETTE,
  allTagDefs,
  colorPickerPopover,
  colorPickerTag,
  committedTags,
  customTagDefs = [],
  customTagInput,
  deletingTagId = null,
  draftTags,
  handleAddDraftTag,
  handleApplyDraftTags,
  handleCloseTagEditor,
  handleOpenTagEditor,
  handleRemoveDraftTag,
  handleRequestDeleteTagDef,
  handleToggleTag,
  hasTag,
  isTagEditorOpen,
  newTagColor,
  savingTags,
  setColorPickerTag,
  setCustomTagInput,
  setNewTagColor,
  setTagError,
  setTagSaveError,
  tagColors,
  tagError,
  tagInputRef,
  tagSaveError,
}) {
  return (
    <>
              <SectionTitle
                icon={Tag}
                action={
                  <button
                    type="button"
                    onClick={(e) => handleOpenTagEditor(e.currentTarget)}
                    aria-label="Quản lý nhãn khách hàng"
                    className="text-xs font-semibold text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent)] rounded"
                  >
                    Quản lý nhãn
                  </button>
                }
              >
                Nhãn
              </SectionTitle>
              <p className="text-xs text-[var(--color-text-muted)] mb-2">
                Sắp xếp hộp thư bằng cách gắn nhãn khách hàng (chọn nhiều).
              </p>

              {tagSaveError && !isTagEditorOpen && (
                <div role="alert" className="mb-2 p-2 rounded-lg bg-[var(--color-danger-subtle)] text-[var(--color-danger)] text-xs flex items-center justify-between">
                  <span>{tagSaveError}</span>
                  <button type="button" onClick={() => setTagSaveError('')} className="p-1 hover:opacity-80 cursor-pointer">
                    <X size={12} />
                  </button>
                </div>
              )}

              <div className="flex flex-wrap gap-1.5 items-center">
                {/* Mọi nhãn đã định nghĩa: đang gắn = màu, đã bỏ tích = xám (không mất nhãn) */}
                {allTagDefs.map((tagName) => {
                  const isSelected = hasTag(committedTags, tagName);
                  const tagColorEntry = tagColors[tagName.toLowerCase()] || {};
                  const chipStyle = isSelected ? getTagChipStyle(tagColorEntry) : undefined;
                  return (
                    <button
                      key={tagName.toLowerCase()}
                      type="button"
                      onClick={() => handleToggleTag(tagName)}
                      aria-pressed={isSelected}
                      disabled={savingTags}
                      aria-label={`${isSelected ? 'Bỏ chọn' : 'Chọn'} nhãn ${tagName}`}
                      style={chipStyle}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold transition-all cursor-pointer border ${
                        isSelected
                          ? (chipStyle
                            ? 'shadow-xs ring-1 ring-black/10 hover:opacity-80'
                            : 'bg-[var(--color-accent-subtle)] text-[var(--color-accent)] border-[var(--color-accent)]/30 shadow-xs ring-1 ring-[var(--color-accent)]/20')
                          : 'bg-[var(--color-bg-surface)] hover:bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)] border-[var(--color-border)]'
                      } disabled:opacity-50 disabled:cursor-not-allowed`}
                    >
                      {isSelected ? (
                        <Check size={12} strokeWidth={2.5} className="shrink-0" />
                      ) : (
                        <Tag size={12} strokeWidth={1.75} className="text-[var(--color-text-muted)] shrink-0" />
                      )}
                      <span className="truncate max-w-[120px]">{tagName}</span>
                      <span
                        role="button"
                        tabIndex={0}
                        aria-label={`Đổi màu nhãn ${tagName}`}
                        title="Đổi màu nền + màu chữ của nhãn"
                        onClick={(e) => { e.stopPropagation(); setColorPickerTag({ name: tagName, bg: tagColorEntry.bg || '#6366F1', text: tagColorEntry.text || '#FFFFFF' }); }}
                        className="inline-flex w-3.5 h-3.5 rounded-full border border-white/40 cursor-pointer hover:scale-110 transition-transform shrink-0 ml-0.5"
                        style={{ background: `linear-gradient(135deg, ${tagColorEntry.bg || '#6366F1'} 55%, ${tagColorEntry.text || '#FFFFFF'} 55%)` }}
                      />
                    </button>
                  );
                })}

                {/* 3. Add custom tag button */}
                <button
                  type="button"
                  onClick={(e) => handleOpenTagEditor(e.currentTarget)}
                  disabled={savingTags}
                  aria-label="Thêm nhãn mới"
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold border border-dashed border-[var(--color-border)] text-[var(--color-text-muted)] hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] bg-[var(--color-bg-panel)] transition-colors cursor-pointer disabled:opacity-50"
                >
                  <Plus size={12} strokeWidth={2} />
                  <span>Thêm</span>
                </button>
              </div>

              {colorPickerTag && !isTagEditorOpen && colorPickerPopover}

              {/* Inline Tags Editor */}
              {isTagEditorOpen && (
                <div
                  role="dialog"
                  aria-label="Chỉnh sửa nhãn khách hàng"
                  className="mt-2.5 p-3 rounded-xl bg-[var(--color-bg-surface)] border border-[var(--color-border)] shadow-md space-y-3 select-none"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-[var(--color-text-primary)] flex items-center gap-1.5">
                      <Tag size={13} className="text-[var(--color-accent)]" />
                      Chỉnh sửa nhãn ({draftTags.length}/{MAX_TAGS_PER_CONTACT})
                    </span>
                    <button
                      type="button"
                      onClick={handleCloseTagEditor}
                      aria-label="Đóng bảng chỉnh sửa nhãn"
                      className="w-5 h-5 inline-flex items-center justify-center rounded text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] transition-colors cursor-pointer"
                    >
                      <X size={13} />
                    </button>
                  </div>

                  {/* Selected tags with remove controls */}
                  <div>
                    <p className="text-[11px] text-[var(--color-text-muted)] mb-1.5">Nhãn đang gắn cho khách này:</p>
                    {draftTags.length === 0 ? (
                      <p className="text-xs italic text-[var(--color-text-muted)] py-1">Chưa có nhãn nào được chọn.</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
                        {draftTags.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full text-xs font-medium bg-[var(--color-bg-panel)] border border-[var(--color-border)] text-[var(--color-text-primary)] shadow-xs"
                          >
                            <span className="truncate max-w-[130px]">{tag}</span>
                            <button
                              type="button"
                              onClick={() => handleRemoveDraftTag(tag)}
                              aria-label={`Gỡ nhãn ${tag} khỏi khách này`}
                              title={`Gỡ nhãn "${tag}" khỏi khách này`}
                              className="w-4 h-4 rounded-full inline-flex items-center justify-center text-[var(--color-text-muted)] hover:text-[var(--color-danger)] hover:bg-[var(--color-danger-subtle)] transition-colors cursor-pointer"
                            >
                              <X size={10} strokeWidth={2.5} />
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Input to add new custom tag */}
                  <div className="space-y-1.5 pt-1 border-t border-[var(--color-border)]">
                    <label htmlFor="custom-tag-input" className="text-[11px] font-semibold text-[var(--color-text-secondary)]">
                      Thêm nhãn tùy chỉnh
                    </label>
                    <div className="flex items-center gap-1.5">
                      <input
                        id="custom-tag-input"
                        ref={tagInputRef}
                        type="text"
                        value={customTagInput}
                        onChange={(e) => {
                          setCustomTagInput(e.target.value);
                          setTagError('');
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            handleAddDraftTag();
                          } else if (e.key === 'Escape') {
                            e.preventDefault();
                            handleCloseTagEditor();
                          }
                        }}
                        maxLength={MAX_TAG_LENGTH}
                        placeholder="Tên nhãn (tối đa 40 ký tự)"
                        className="flex-1 min-w-0 bg-[var(--color-bg-panel)] text-xs text-[var(--color-text-primary)] px-2.5 py-1.5 rounded-lg border border-[var(--color-border)] focus:outline-none focus:border-[var(--color-accent)] focus:ring-1 focus:ring-[var(--color-accent)]"
                      />
                      <button
                        type="button"
                        onClick={handleAddDraftTag}
                        disabled={!customTagInput.trim() || draftTags.length >= MAX_TAGS_PER_CONTACT}
                        className="h-7 px-2.5 inline-flex items-center gap-1 text-xs font-semibold rounded-lg bg-[var(--color-bg-panel)] hover:bg-[var(--color-bg-hover)] text-[var(--color-accent)] border border-[var(--color-border)] hover:border-[var(--color-accent)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
                      >
                        <Plus size={13} strokeWidth={2} />
                        Thêm
                      </button>
                    </div>
                    <div className="mt-2 p-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-panel)]">
                      <div className="flex items-center justify-between mb-1.5">
                        <span className="text-[10px] font-semibold text-[var(--color-text-muted)]">Màu nhãn mới</span>
                        <span
                          className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold border"
                          style={{ backgroundColor: newTagColor.bg, color: newTagColor.text, borderColor: newTagColor.bg }}
                        >
                          Xem trước
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 mb-1.5">
                        {TAG_PALETTE.map((c) => (
                          <button
                            key={c}
                            type="button"
                            aria-label={'Chọn màu nền ' + c}
                            onClick={() => setNewTagColor((prev) => ({ ...prev, bg: c }))}
                            className={`w-5 h-5 rounded-full border-2 cursor-pointer transition-transform hover:scale-110 ${newTagColor.bg === c ? 'border-white ring-1 ring-white/60 scale-110' : 'border-transparent'}`}
                            style={{ backgroundColor: c }}
                          />
                        ))}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] text-[var(--color-text-muted)]">Màu chữ:</span>
                        {['#FFFFFF', '#000000'].map((tc) => (
                          <button
                            key={tc}
                            type="button"
                            aria-label={'Chọn màu chữ ' + (tc === '#FFFFFF' ? 'trắng' : 'đen')}
                            onClick={() => setNewTagColor((prev) => ({ ...prev, text: tc }))}
                            className={`w-5 h-5 rounded-full border-2 cursor-pointer ${newTagColor.text === tc ? 'border-[var(--color-accent)] ring-1 ring-[var(--color-accent)]' : 'border-[var(--color-border)]'}`}
                            style={{ backgroundColor: tc }}
                          />
                        ))}
                      </div>
                    </div>
              {isTagEditorOpen && colorPickerPopover}

                  </div>

                  {/* Quản lý & xóa hẳn nhãn tùy chỉnh khỏi hệ thống */}
                  <div className="space-y-1.5 pt-2 border-t border-[var(--color-border)]">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-[var(--color-text-secondary)]">
                        Nhãn tùy chỉnh ({customTagDefs.length})
                      </span>
                      <span className="text-[10px] text-[var(--color-text-muted)]">Xóa hẳn khỏi hệ thống</span>
                    </div>
                    {customTagDefs.length === 0 ? (
                      <p className="text-[11px] italic text-[var(--color-text-muted)]">
                        Chưa có nhãn tùy chỉnh nào. 3 nhãn mặc định luôn được giữ lại.
                      </p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto pr-1">
                        {customTagDefs.map((tagDef) => {
                          const isDeleting = Number(deletingTagId) === Number(tagDef.id);
                          return (
                            <span
                              key={tagDef.id}
                              className="inline-flex items-center gap-1.5 pl-2 pr-1 py-0.5 rounded-full text-xs font-medium bg-[var(--color-bg-panel)] border border-[var(--color-border)] text-[var(--color-text-primary)]"
                            >
                              <span
                                className="w-2.5 h-2.5 rounded-full shrink-0 border border-black/10"
                                style={{ backgroundColor: tagDef.color || '#6366F1' }}
                              />
                              <span className="truncate max-w-[110px]">{tagDef.name}</span>
                              <button
                                type="button"
                                disabled={isDeleting || savingTags}
                                onClick={() => handleRequestDeleteTagDef?.(tagDef)}
                                aria-label={`Xóa hẳn nhãn ${tagDef.name} khỏi hệ thống`}
                                title={`Xóa hẳn nhãn "${tagDef.name}" khỏi hệ thống`}
                                className="w-4 h-4 rounded-full inline-flex items-center justify-center text-[var(--color-text-muted)] hover:text-[var(--color-danger)] hover:bg-[var(--color-danger-subtle)] transition-colors cursor-pointer disabled:opacity-40"
                              >
                                <Trash2 size={10} strokeWidth={2.25} />
                              </button>
                            </span>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Error message */}
                  {(tagError || tagSaveError) && (
                    <p role="alert" className="text-[11px] text-[var(--color-danger)] font-medium">
                      {tagError || tagSaveError}
                    </p>
                  )}

                  {/* Action buttons: Áp dụng & Hủy */}
                  <div className="flex items-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={handleApplyDraftTags}
                      disabled={savingTags}
                      className="flex-1 h-7 inline-flex items-center justify-center gap-1 text-xs font-semibold rounded-lg bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-[var(--color-text-on-accent)] shadow-xs transition-colors cursor-pointer disabled:opacity-50"
                    >
                      {savingTags ? 'Đang lưu...' : 'Áp dụng'}
                    </button>
                    <button
                      type="button"
                      onClick={handleCloseTagEditor}
                      disabled={savingTags}
                      className="flex-1 h-7 inline-flex items-center justify-center text-xs font-semibold rounded-lg bg-[var(--color-bg-panel)] hover:bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)] border border-[var(--color-border)] transition-colors cursor-pointer disabled:opacity-50"
                    >
                      Hủy
                    </button>
                  </div>
                </div>
              )}

    </>
  );
}
