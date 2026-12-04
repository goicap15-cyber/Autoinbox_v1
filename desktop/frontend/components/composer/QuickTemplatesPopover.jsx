import React from 'react';
import { FileText, Loader2, Plus, Trash2, RefreshCw } from 'lucide-react';

export default function QuickTemplatesPopover({
  chooseTemplate,
  deletingTemplateId,
  handleCreateTemplate,
  handleDeleteTemplate,
  isAddingTemplate,
  loadTemplates,
  newTemplateContent,
  savingTemplate,
  setIsAddingTemplate,
  setNewTemplateContent,
  setShowTemplates,
  setTemplatesLoaded,
  showTemplateSuggestions,
  showTemplates,
  templateLoadError,
  templateSuggestions,
  templates,
  templatesLoaded,
}) {
  return (
    <>
      {showTemplates && (
        <div className="p-2.5 bg-[var(--color-bg-panel)] rounded-xl border border-[var(--color-border)] text-xs mb-2.5 shadow-lg max-h-80 flex flex-col">
          <div className="flex justify-between items-center text-xs text-[var(--color-text-muted)] font-medium pb-2 mb-1.5 border-b border-[var(--color-border)]">
            <div className="flex items-center gap-2">
              <span className="font-semibold text-[var(--color-text-primary)]">Mẫu nhanh</span>
              <button
                type="button"
                onClick={() => setIsAddingTemplate((prev) => !prev)}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] bg-[var(--color-accent)]/10 hover:bg-[var(--color-accent)]/20 px-2 py-0.5 rounded-full transition-colors"
                title="Tạo mẫu câu trả lời mới"
              >
                <Plus size={12} strokeWidth={2} />
                <span>{isAddingTemplate ? 'Đóng form' : 'Thêm mẫu'}</span>
              </button>
            </div>
            <button
              type="button"
              onClick={() => {
                setShowTemplates(false);
                setIsAddingTemplate(false);
              }}
              className="text-[var(--color-text-muted)] hover:text-[var(--color-text-primary)] transition-colors focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/40 rounded px-1"
            >
              Đóng
            </button>
          </div>

          {isAddingTemplate && (
            <form onSubmit={handleCreateTemplate} className="mb-2 p-2 bg-[var(--color-bg-surface)] rounded-lg border border-[var(--color-border)] space-y-2">
              <textarea
                value={newTemplateContent}
                onChange={(e) => setNewTemplateContent(e.target.value)}
                placeholder="Nhập nội dung mẫu câu trả lời (VD: Báo giá, STK, địa chỉ...)"
                rows={2}
                className="w-full text-xs p-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg-panel)] text-[var(--color-text-primary)] focus:outline-none focus:border-[var(--color-accent)] resize-none"
                autoFocus
              />
              <div className="flex justify-end gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setIsAddingTemplate(false);
                    setNewTemplateContent('');
                  }}
                  className="px-2.5 py-1 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] rounded-md transition-colors"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={!newTemplateContent.trim() || savingTemplate}
                  className="inline-flex items-center gap-1 px-3 py-1 text-xs font-medium bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-[var(--color-text-on-accent)] rounded-md transition-colors disabled:opacity-50 disabled:cursor-not-allowed shadow-xs"
                >
                  {savingTemplate && <Loader2 size={11} className="animate-spin" />}
                  <span>Lưu mẫu</span>
                </button>
              </div>
            </form>
          )}

          <div className="overflow-y-auto space-y-1 pr-0.5 max-h-56">
            {!templatesLoaded ? (
              <div className="flex items-center justify-center py-4 text-[var(--color-text-muted)] gap-1.5">
                <Loader2 size={13} className="animate-spin" />
                <span>Đang tải mẫu câu...</span>
              </div>
            ) : templateLoadError ? (
              <div className="text-center py-4 px-2 space-y-2 select-none">
                <p className="text-xs text-[var(--color-danger)] leading-relaxed">{templateLoadError}</p>
                <button
                  type="button"
                  onClick={() => {
                    setTemplatesLoaded(false);
                    loadTemplates();
                  }}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] bg-[var(--color-accent)]/10 hover:bg-[var(--color-accent)]/20 rounded-md transition-colors"
                >
                  <RefreshCw size={12} strokeWidth={1.75} />
                  <span>Thử lại</span>
                </button>
              </div>
            ) : templates.length === 0 ? (
              <div className="text-center py-4 text-[var(--color-text-muted)]">
                Chưa có mẫu câu nào. Bấm <b>"+ Thêm mẫu"</b> để tạo câu mới.
              </div>
            ) : (
              templates.map((tpl) => {
                const templateText = typeof tpl === 'string' ? tpl : tpl.content;
                const templateId = typeof tpl === 'string' ? tpl : tpl.id;
                const isDeleting = deletingTemplateId === templateId;

                return (
                  <div
                    key={templateId}
                    className="group flex items-center justify-between gap-2 p-2 hover:bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] rounded-lg transition-colors text-xs cursor-pointer"
                    onClick={() => chooseTemplate(templateText)}
                  >
                    <span className="flex-1 text-left line-clamp-2 leading-relaxed">{templateText}</span>
                    <button
                      type="button"
                      disabled={isDeleting}
                      onClick={(e) => handleDeleteTemplate(e, templateId)}
                      className="opacity-0 group-hover:opacity-100 focus:opacity-100 focus-visible:opacity-100 text-[var(--color-text-muted)] hover:text-[var(--color-danger)] p-1 rounded hover:bg-[var(--color-danger)]/10 transition-all shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-danger)]/40"
                      title="Xóa mẫu câu này"
                    >
                      {isDeleting ? (
                        <Loader2 size={13} className="animate-spin text-[var(--color-danger)]" />
                      ) : (
                        <Trash2 size={13} strokeWidth={1.75} />
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {showTemplateSuggestions && (
        <div className="absolute bottom-full left-4 right-4 z-40 mb-1.5 overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-panel)] shadow-2xl">
          <div className="border-b border-[var(--color-border)] px-3 py-1.5 text-[11px] font-medium text-[var(--color-text-muted)]">
            Gợi ý mẫu nhanh — bấm để chèn
          </div>
          <div className="py-1">
            {templateSuggestions.map((suggestion, idx) => (
              <button
                key={suggestion.id ?? idx}
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => chooseTemplate(suggestion.content)}
                className="flex w-full items-start gap-2.5 px-3 py-2 text-left hover:bg-[var(--color-bg-hover)] transition-colors"
              >
                <FileText size={15} strokeWidth={1.75} className="mt-0.5 shrink-0 text-[var(--color-accent)]" />
                <span className="min-w-0 flex-1 line-clamp-2 text-xs leading-relaxed text-[var(--color-text-secondary)]">{suggestion.content}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
