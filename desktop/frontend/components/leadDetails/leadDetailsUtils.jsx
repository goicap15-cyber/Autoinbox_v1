import React from 'react';
import { Download, FileSpreadsheet } from 'lucide-react';

function getTagChipStyle(colors) {
  if (!colors || !colors.bg) return undefined;
  return { backgroundColor: colors.bg, color: colors.text || '#FFFFFF', borderColor: colors.bg };
}

const AVATAR_COLORS = ['#2684ff', '#a855f7', '#0fbd74', '#ec4899', '#ff6b2c', '#00b8a9', '#6366f1', '#ff3b4f'];

function pickAvatarColor(value) {
  const text = String(value || 'K');
  const total = [...text].reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return AVATAR_COLORS[total % AVATAR_COLORS.length];
}

function pickInitials(name) {
  const parts = String(name || 'K').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'K';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function toDateTimeLocal(value) {
  const date = value ? new Date(value) : new Date(Date.now() + 60 * 60 * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function SectionTitle({ icon: Icon, children, action }) {
  return (
    <div className="flex items-center justify-between mb-1">
      <h3 className="flex items-center gap-1.5 text-sm font-bold text-[var(--color-text-primary)]">
        {Icon && <Icon size={16} strokeWidth={1.8} className="text-[var(--color-text-muted)]" />}
        {children}
      </h3>
      {action}
    </div>
  );
}

function Divider() {
  return <div className="h-2 bg-[var(--color-bg-surface)] -mx-4 my-4" />;
}

function DetailRow({ icon: Icon, label, value, children }) {
  return (
    <div className="flex items-center gap-3 py-2 px-2 rounded-lg hover:bg-[var(--color-bg-hover)] transition-colors">
      <Icon size={16} strokeWidth={1.8} className="text-[var(--color-text-muted)] shrink-0" />
      <div className="flex-1 min-w-0">
        <p className="text-xs text-[var(--color-text-muted)] mb-0.5">{label}</p>
        {children || (
          <p className={`text-sm truncate ${value && value !== 'Chưa có' ? 'font-semibold text-[var(--color-text-primary)]' : 'italic text-[var(--color-text-muted)]'}`}>
            {value}
          </p>
        )}
      </div>
    </div>
  );
}

function formatCaptureDate(value) {
  if (!value) return '';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toLocaleString('vi-VN');
}

const PHONE_SOURCE_LABELS = {
  manual: 'Nhập tay',
  message_capture: 'Tin nhắn khách gửi',
  legacy: 'Dữ liệu cũ'
};

function HistoryLine({ label, value, mono = false, success = false }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1.5 px-2 rounded-lg hover:bg-[var(--color-bg-hover)] text-[var(--color-text-muted)]">
      <span>{label}</span>
      <span className={`${mono ? 'font-mono' : ''} ${success ? 'text-[var(--color-success)] font-medium' : 'text-[var(--color-text-secondary)]'} truncate`}>{value}</span>
    </div>
  );
}

function ExportFooter({ onExportLeads }) {
  if (!onExportLeads) return null;
  const btnClass = 'flex-1 h-8 flex items-center justify-center gap-1.5 bg-[var(--color-bg-surface)] hover:bg-[var(--color-bg-hover)] text-xs font-medium rounded-xl transition-colors border border-[var(--color-border)]';
  return (
    <div className="flex gap-2">
      <button type="button" onClick={() => onExportLeads?.('excel')} className={`${btnClass} text-[var(--color-success)]`}>
        <FileSpreadsheet size={13} strokeWidth={1.75} /> Excel
      </button>
      <button type="button" onClick={() => onExportLeads?.('csv')} className={`${btnClass} text-[var(--color-text-secondary)]`}>
        <Download size={13} strokeWidth={1.75} /> CSV
      </button>
    </div>
  );
}

export {
  PHONE_SOURCE_LABELS,
  getTagChipStyle,
  pickAvatarColor,
  pickInitials,
  toDateTimeLocal,
  SectionTitle,
  Divider,
  DetailRow,
  formatCaptureDate,
  HistoryLine,
  ExportFooter,
};
