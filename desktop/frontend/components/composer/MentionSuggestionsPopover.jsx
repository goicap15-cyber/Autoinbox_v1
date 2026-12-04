import React from 'react';
import { Users } from 'lucide-react';

export default function MentionSuggestionsPopover({
  applyMentionRow,
  mention,
  mentionAvatarUrl,
  mentionIndex,
  mentionListRef,
  mentionRows,
  setMentionIndex,
}) {
  return (
    <>
      {mention && mentionRows.length > 0 && (
        <div className="absolute bottom-full left-4 right-4 z-40 mb-1.5 overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-bg-panel)] shadow-2xl">
          <div ref={mentionListRef} className="max-h-64 overflow-y-auto py-1">
            {mentionRows.map((row, idx) => (
              <button
                key={row.key}
                type="button"
                data-active={idx === mentionIndex ? 'true' : undefined}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => applyMentionRow(row)}
                onMouseEnter={() => setMentionIndex(idx)}
                className={`flex w-full items-center gap-2.5 px-3 py-2 text-left transition-colors ${idx === mentionIndex ? 'bg-[var(--color-bg-hover)]' : ''}`}
              >
                {row.everyone ? (
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--color-accent)]/15 text-[var(--color-accent)]">
                    <Users size={16} strokeWidth={1.75} />
                  </span>
                ) : (
                  <span className="relative flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[var(--color-accent)] text-xs font-bold text-[var(--color-text-on-accent)]">
                    {row.name.charAt(0).toUpperCase()}
                    {row.avatar && (
                      <img
                        key={row.key + ':' + row.avatar}
                        src={mentionAvatarUrl(row.avatar)}
                        alt=""
                        className="absolute inset-0 h-full w-full object-cover"
                        onError={(event) => { event.currentTarget.style.display = 'none'; }}
                      />
                    )}
                  </span>
                )}
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-[var(--color-text-primary)]">{row.name}</span>
                  {(row.subtitle || row.everyone) && (
                    <span className="block truncate text-[11px] text-[var(--color-text-muted)]">{row.subtitle || 'Nhắc đến mọi người trong cuộc trò chuyện này'}</span>
                  )}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  );
}
