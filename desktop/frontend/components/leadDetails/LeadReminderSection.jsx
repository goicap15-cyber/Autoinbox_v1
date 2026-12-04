import React from 'react';
import { Activity, X, Trash2 } from 'lucide-react';
import { SectionTitle } from './leadDetailsUtils.jsx';
import LeadStatusColorPicker from '../LeadStatusColorPicker.jsx';

export default function LeadReminderSection({
  colorTriggerRef,
  createStatusError,
  creatingStatus,
  currentStatus,
  handleCreateStatus,
  handleDeleteStatus,
  isColorPickerOpen,
  leadStatuses,
  newStatusColor,
  newStatusName,
  setCreateStatusError,
  setCreatingStatus,
  setIsColorPickerOpen,
  setNewStatusColor,
  setNewStatusName,
  setShowCreateStatus,
  setStatusId,
  showCreateStatus,
  statusId,
}) {
  return (
    <>
              <SectionTitle
                icon={Activity}
                action={
                  !showCreateStatus && (
                    <button type="button" onClick={() => { setShowCreateStatus(true); setCreateStatusError(''); }} className="text-xs font-semibold text-[var(--color-accent)] hover:text-[var(--color-accent-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] rounded">
                      + Tạo trạng thái mới
                    </button>
                  )
                }
              >
                Trạng thái
              </SectionTitle>
              <p className="text-xs text-[var(--color-text-muted)] mb-2">Theo dõi giai đoạn chăm sóc của khách hàng.</p>

              <div className="flex items-center gap-1.5">
                <select
                  value={statusId ?? ''}
                  onChange={(event) => setStatusId(event.target.value ? Number(event.target.value) : null)}
                  className="flex-1 min-w-0 bg-[var(--color-bg-panel)] text-[var(--color-text-primary)] text-sm font-semibold focus:outline-none cursor-pointer rounded-lg px-2.5 py-1.5 border border-[var(--color-border)] transition-colors"
                >
                  <option value="" className="bg-[var(--color-bg-panel)] text-[var(--color-text-primary)]">Chưa đặt</option>
                  {leadStatuses.map((s) => (
                    <option key={s.id} value={s.id} className="bg-[var(--color-bg-panel)] text-[var(--color-text-primary)]">{s.name}</option>
                  ))}
                </select>
                {currentStatus && (
                  <button
                    type="button"
                    onClick={handleDeleteStatus}
                    title={`Xóa trạng thái "${currentStatus.name}"`}
                    aria-label={`Xóa trạng thái "${currentStatus.name}"`}
                    className="shrink-0 w-8 h-8 flex items-center justify-center rounded-lg text-[var(--color-text-muted)] hover:text-[var(--color-danger)] hover:bg-[var(--color-danger-subtle)] transition-colors"
                  >
                    <Trash2 size={14} strokeWidth={1.8} />
                  </button>
                )}
              </div>

              {showCreateStatus && (
                <div className="mt-2 space-y-2.5 p-3 rounded-xl bg-[var(--color-bg-surface)] border border-[var(--color-border)]">
                  <input
                    type="text"
                    value={newStatusName}
                    onChange={(event) => {
                      setNewStatusName(event.target.value);
                      if (createStatusError) setCreateStatusError('');
                    }}
                    placeholder="Tên trạng thái mới"
                    aria-label="Tên trạng thái mới"
                    aria-invalid={Boolean(createStatusError)}
                    className="w-full bg-transparent text-sm text-[var(--color-text-primary)] focus:outline-none placeholder:text-[var(--color-text-muted)] border-b border-[var(--color-border)] pb-1.5"
                  />
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <div className="flex items-center gap-2">
                      <button
                        ref={colorTriggerRef}
                        type="button"
                        onClick={() => setIsColorPickerOpen((prev) => !prev)}
                        aria-label={`Chọn màu cho trạng thái (Hiện tại: ${newStatusColor})`}
                        aria-expanded={isColorPickerOpen}
                        className="h-8 px-2.5 flex items-center gap-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg-panel)] hover:bg-[var(--color-bg-hover)] text-xs font-semibold text-[var(--color-text-primary)] transition-colors cursor-pointer"
                      >
                        <span
                          className="w-4 h-4 rounded-full border border-black/10 dark:border-white/10 shadow-sm shrink-0"
                          style={{ backgroundColor: newStatusColor }}
                        />
                        <span className="font-mono text-xs font-bold">{newStatusColor}</span>
                      </button>
                      <span className="text-[11px] text-[var(--color-text-muted)]">
                        Đổi màu
                      </span>
                    </div>
                  </div>

                  {isColorPickerOpen && (
                    <LeadStatusColorPicker
                      value={newStatusColor}
                      onApply={(appliedColor) => {
                        setNewStatusColor(appliedColor);
                        setIsColorPickerOpen(false);
                      }}
                      onCancel={() => {
                        setIsColorPickerOpen(false);
                      }}
                      triggerRef={colorTriggerRef}
                    />
                  )}

                  {createStatusError && (
                    <p role="alert" className="text-[11px] text-[var(--color-danger)]">
                      {createStatusError}
                    </p>
                  )}

                  <div className="flex gap-2 pt-1">
                    <button
                      type="button"
                      onClick={handleCreateStatus}
                      disabled={!newStatusName.trim() || creatingStatus}
                      className="flex-1 h-7 rounded-lg text-xs font-semibold bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-[var(--color-text-on-accent)] cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] focus-visible:ring-offset-2"
                    >
                      {creatingStatus ? 'Đang tạo…' : 'Tạo'}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowCreateStatus(false);
                        setNewStatusName('');
                        setNewStatusColor('#2684FF');
                        setIsColorPickerOpen(false);
                        setCreatingStatus(false);
                        setCreateStatusError('');
                      }}
                      className="flex-1 h-7 rounded-lg text-xs font-semibold bg-[var(--color-bg-panel)] hover:bg-[var(--color-bg-hover)] text-[var(--color-text-secondary)] border border-[var(--color-border)] cursor-pointer transition-colors"
                    >
                      Hủy
                    </button>
                  </div>
                </div>
              )}

    </>
  );
}
