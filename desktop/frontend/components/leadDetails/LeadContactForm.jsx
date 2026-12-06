import React from 'react';
import { Phone, Mail, X, UserRound, MapPin, Link2, MessageCircle, Trash2, User, FileText, Plus } from 'lucide-react';
import { SectionTitle, DetailRow, formatCaptureDate } from './leadDetailsUtils.jsx';

export default function LeadContactForm({
  PHONE_SOURCE_LABELS,
  acceptingPhoneCandidateId,
  accountText,
  address,
  committedCustomFields,
  contactInfo,
  customFieldError,
  email,
  facebookName,
  handleAcceptPhoneCandidate,
  handleAddCustomField,
  handleCancelAddDetail,
  handleRemoveCustomField,
  newDetailLabel,
  newDetailValue,
  nickname,
  phone,
  phoneCandidateError,
  savingCustomFields,
  setAddress,
  setCustomFieldError,
  setEmail,
  setNewDetailLabel,
  setNewDetailValue,
  setNickname,
  setPhone,
  setShowAddDetail,
  showAddDetail,
}) {
  return (
    <>
              <SectionTitle icon={User}>Chi tiết liên hệ</SectionTitle>
              <p className="text-xs text-[var(--color-text-muted)] mb-2">Bổ sung chi tiết về người liên hệ này.</p>
              <div>
                <DetailRow icon={MessageCircle} label="Nguồn" value="Facebook Messenger" />
                <DetailRow icon={Link2} label="Tài khoản" value={accountText} />
                <DetailRow icon={UserRound} label="Biệt danh trong CRM">
                  <input
                    type="text"
                    value={nickname}
                    onChange={(event) => setNickname(event.target.value.slice(0, 80))}
                    maxLength={80}
                    placeholder={facebookName}
                    aria-label="Biệt danh trong CRM"
                    className="w-full bg-transparent text-[var(--color-text-primary)] text-sm font-semibold focus:outline-none placeholder:italic placeholder:font-normal placeholder:text-[var(--color-text-muted)]"
                  />
                  <p className="mt-0.5 text-[11px] text-[var(--color-text-muted)]">Chỉ hiển thị trong CRM, không đổi tên trên Messenger.</p>
                </DetailRow>
                <DetailRow icon={Phone} label="Số điện thoại">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={phone}
                      onChange={(event) => setPhone(event.target.value)}
                      placeholder="Chưa có"
                      className="flex-1 min-w-0 bg-transparent text-[var(--color-text-primary)] text-sm font-semibold focus:outline-none placeholder:italic placeholder:font-normal placeholder:text-[var(--color-text-muted)] font-mono"
                    />
                    {phone && (contactInfo.phone_category || contactInfo.phone_category_label) && (
                      <span
                        className={
                          'shrink-0 inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold border ' +
                          (contactInfo.phone_category === 'new'
                            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30'
                            : contactInfo.phone_category === 'old'
                              ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30'
                              : 'bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30')
                        }
                        title={
                          contactInfo.phone_category === 'new'
                            ? 'Số mới: Khách nhắn sau khi kết nối Page vào CRM hoặc trong ngày hôm nay'
                            : contactInfo.phone_category === 'old'
                              ? 'Số cũ: Quét được từ lịch sử tin nhắn cũ trước đây trên Fanpage'
                              : 'Số điện thoại do nhân viên nhập tay'
                        }
                      >
                        {contactInfo.phone_category_label || (contactInfo.phone_category === 'new' ? 'Số mới' : contactInfo.phone_category === 'old' ? 'Số cũ' : 'Nhập tay')}
                      </span>
                    )}
                  </div>
                  {contactInfo.phone_source && (
                    <p className="text-[11px] text-[var(--color-text-muted)] mt-0.5">
                      {PHONE_SOURCE_LABELS[contactInfo.phone_source] || contactInfo.phone_source}
                      {contactInfo.phone_captured_at ? ` · ${formatCaptureDate(contactInfo.phone_captured_at)}` : ''}
                    </p>
                  )}
                </DetailRow>

                {Array.isArray(contactInfo.phone_candidates) && contactInfo.phone_candidates.length > 0 && (
                  <div className="ml-9 mt-1 mb-2 space-y-1.5">
                    <p className="text-[11px] text-[var(--color-text-muted)]">Số khác trong lịch sử hội thoại ({contactInfo.phone_candidates.length}):</p>
                    {contactInfo.phone_candidates.map((candidate) => (
                      <div
                        key={candidate.id}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[var(--color-bg-surface)] border border-[var(--color-border)]"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <p className="text-sm font-mono font-semibold text-[var(--color-text-primary)] truncate">{candidate.normalized_phone}</p>
                            <span
                              className={
                                'shrink-0 inline-flex items-center rounded-full px-1.5 py-px text-[9px] font-bold border ' +
                                (candidate.phone_category === 'new'
                                  ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30'
                                  : 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30')
                              }
                            >
                              {candidate.phone_category_label || (candidate.phone_category === 'new' ? 'Số mới' : 'Số cũ')}
                            </span>
                          </div>
                          <p className="text-[11px] text-[var(--color-text-muted)] truncate">{formatCaptureDate(candidate.message_timestamp_ms || candidate.detected_at)}</p>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleAcceptPhoneCandidate(candidate)}
                          disabled={acceptingPhoneCandidateId != null}
                          className="shrink-0 h-7 px-2.5 rounded-lg text-xs font-semibold bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-[var(--color-text-on-accent)] transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {acceptingPhoneCandidateId === candidate.id ? 'Đang chọn…' : 'Chọn'}
                        </button>
                      </div>
                    ))}
                    {phoneCandidateError && (
                      <p role="alert" className="text-[11px] text-[var(--color-danger)]">{phoneCandidateError}</p>
                    )}
                  </div>
                )}

                <DetailRow icon={Mail} label="Email">
                  <input
                    type="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder="Chưa có"
                    className="w-full bg-transparent text-[var(--color-text-primary)] text-sm font-semibold focus:outline-none placeholder:italic placeholder:font-normal placeholder:text-[var(--color-text-muted)] font-mono"
                  />
                </DetailRow>
                <DetailRow icon={MapPin} label="Địa chỉ">
                  <input
                    type="text"
                    value={address}
                    onChange={(event) => setAddress(event.target.value)}
                    placeholder="Nhập địa chỉ khách hàng"
                    autoComplete="street-address"
                    className="w-full bg-transparent text-[var(--color-text-primary)] text-sm font-semibold focus:outline-none placeholder:italic placeholder:font-normal placeholder:text-[var(--color-text-muted)]"
                  />
                </DetailRow>
                {committedCustomFields.map((field, idx) => (
                  <DetailRow key={`${field.label}-${idx}`} icon={FileText} label={field.label}>
                    <div className="flex items-center gap-2">
                      <p className={`flex-1 min-w-0 truncate text-sm ${field.value ? 'font-semibold text-[var(--color-text-primary)]' : 'italic text-[var(--color-text-muted)]'}`}>
                        {field.value || 'Chưa có'}
                      </p>
                      <button
                        type="button"
                        onClick={() => handleRemoveCustomField(idx)}
                        disabled={savingCustomFields}
                        title={`Xóa trường "${field.label}"`}
                        aria-label={`Xóa trường "${field.label}"`}
                        className="shrink-0 w-6 h-6 flex items-center justify-center rounded-lg text-[var(--color-text-muted)] hover:text-[var(--color-danger)] hover:bg-[var(--color-danger-subtle)] transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        <Trash2 size={13} strokeWidth={1.8} />
                      </button>
                    </div>
                  </DetailRow>
                ))}
              </div>

              {!showAddDetail && (
                <button
                  type="button"
                  onClick={() => { setShowAddDetail(true); setCustomFieldError(''); }}
                  className="mt-2 w-full flex items-center justify-center gap-2 py-2 rounded-lg border border-[var(--color-border)] text-sm font-semibold text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] transition-colors"
                >
                  <Plus size={16} strokeWidth={1.8} />
                  Thêm chi tiết
                </button>
              )}

              {showAddDetail && (
                <div className="mt-2 space-y-2.5 p-3 rounded-xl bg-[var(--color-bg-surface)] border border-[var(--color-border)]">
                  <input
                    type="text"
                    value={newDetailLabel}
                    onChange={(event) => {
                      setNewDetailLabel(event.target.value);
                      if (customFieldError) setCustomFieldError('');
                    }}
                    placeholder="Tên trường (vd: Công ty, Ngày sinh...)"
                    aria-label="Tên trường"
                    aria-invalid={Boolean(customFieldError)}
                    className="w-full bg-transparent text-sm text-[var(--color-text-primary)] focus:outline-none placeholder:text-[var(--color-text-muted)] border-b border-[var(--color-border)] pb-1.5"
                  />
                  <input
                    type="text"
                    value={newDetailValue}
                    onChange={(event) => {
                      setNewDetailValue(event.target.value);
                      if (customFieldError) setCustomFieldError('');
                    }}
                    placeholder="Giá trị"
                    aria-label="Giá trị"
                    className="w-full bg-transparent text-sm text-[var(--color-text-primary)] focus:outline-none placeholder:text-[var(--color-text-muted)] border-b border-[var(--color-border)] pb-1.5"
                  />

                  {customFieldError && (
                    <p role="alert" className="text-[11px] text-[var(--color-danger)]">
                      {customFieldError}
                    </p>
                  )}

                  <div className="flex gap-2 pt-1">
                    <button
                      type="button"
                      onClick={handleAddCustomField}
                      disabled={!newDetailLabel.trim() || savingCustomFields}
                      className="flex-1 h-7 rounded-lg text-xs font-semibold bg-[var(--color-accent)] hover:bg-[var(--color-accent-hover)] text-[var(--color-text-on-accent)] cursor-pointer transition-colors disabled:cursor-not-allowed disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)] focus-visible:ring-offset-2"
                    >
                      {savingCustomFields ? 'Đang thêm…' : 'Thêm'}
                    </button>
                    <button
                      type="button"
                      onClick={handleCancelAddDetail}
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
