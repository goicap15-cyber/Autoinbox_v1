import React from 'react';
import { FileText, Clock } from 'lucide-react';
import { SectionTitle, HistoryLine } from './leadDetailsUtils.jsx';

export function LeadNotesPreview({ notes, setActiveTab }) {
  return (
    <>
              <SectionTitle
                icon={FileText}
                action={<button type="button" onClick={() => setActiveTab('NOTES')} className="text-xs font-semibold text-[var(--color-accent)] hover:text-[var(--color-accent-hover)]">+ Thêm</button>}
              >
                Ghi chú
              </SectionTitle>
              <div className="mt-2 bg-[var(--color-warning-subtle)] border border-[var(--color-warning)]/20 rounded-lg p-3">
                <p className="text-sm text-[var(--color-text-secondary)] leading-relaxed">
                  {notes || 'Khách quan tâm sản phẩm. Cần ghi chú nhu cầu, báo giá và lịch chăm sóc.'}
                </p>
                <p className="mt-1.5 text-xs text-[var(--color-warning)] font-medium">Gần đây</p>
              </div>
    </>
  );
}

export function LeadNotesAndHistoryTabs({ activeTab, notes, setNotes, contactInfo, leadCaptured }) {
  return (
    <>
          {activeTab === 'NOTES' && (
            <div className="space-y-2.5">
              <SectionTitle icon={FileText}>Ghi chú chăm sóc</SectionTitle>
              <p className="text-xs text-[var(--color-text-muted)]">Nhu cầu, sản phẩm quan tâm, báo giá, lịch hẹn chăm sóc...</p>
              <textarea
                rows={8}
                placeholder="Nhập ghi chú..."
                value={notes}
                onChange={(event) => setNotes(event.target.value)}
                className="w-full bg-[var(--color-bg-surface)] text-[var(--color-text-primary)] text-xs p-3.5 rounded-xl border border-[var(--color-border)] focus:outline-none focus:border-[var(--color-accent)] resize-none placeholder:text-[var(--color-text-muted)] leading-relaxed min-h-[180px]"
              />
            </div>
          )}

          {activeTab === 'HISTORY' && (
            <div className="space-y-2.5">
              <SectionTitle icon={Clock}>Lịch sử tương tác</SectionTitle>
              <p className="text-xs text-[var(--color-text-muted)] mb-1">Theo dõi những lượt tương tác quan trọng của khách hàng.</p>
              <div>
                <HistoryLine label="Thread ID" value={contactInfo.thread_id} mono />
                <HistoryLine label="Nguồn" value="Facebook Messenger" />
                <HistoryLine label="Bóc tách liên hệ" value={leadCaptured ? 'Thành công' : 'Chưa có'} success={leadCaptured} />
              </div>
            </div>
          )}
    </>
  );
}
