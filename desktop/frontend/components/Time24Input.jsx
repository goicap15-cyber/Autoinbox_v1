import React, { useEffect, useRef, useState } from 'react';
import { Clock, X } from 'lucide-react';
import { finalizeTime24OnBlur, formatTypedTime24 } from '../utils/time24.js';

const HOURS_24 = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'));
const MINUTES_60 = Array.from({ length: 60 }, (_, i) => String(i).padStart(2, '0'));
const QUICK_PRESETS = ['00:00', '08:00', '12:00', '17:30', '22:00', '23:59'];

export default function Time24Input({
  value = '',
  onChange,
  placeholder = '00:00',
  ariaLabel = 'Giờ (00:00 - 23:59)',
  compact = false,
}) {
  const [draft, setDraft] = useState(value || '');
  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);

  useEffect(() => {
    setDraft(value || '');
  }, [value]);

  useEffect(() => {
    if (!open) return undefined;
    const handleOutside = (event) => {
      if (containerRef.current && !containerRef.current.contains(event.target)) {
        setOpen(false);
      }
    };
    const handleEscape = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open]);

  const parsedParts = (() => {
    const clean = finalizeTime24OnBlur(draft || value);
    if (!clean) return { hour: '00', minute: '00' };
    const [h = '00', m = '00'] = clean.split(':');
    return { hour: h, minute: m };
  })();

  const commitValue = (next) => {
    setDraft(next);
    if (typeof onChange === 'function') onChange(next);
  };

  const handleInputChange = (event) => {
    const next = formatTypedTime24(event.target.value, draft);
    setDraft(next);
    if (!next || /^\d{2}:\d{2}$/.test(next)) {
      if (typeof onChange === 'function') onChange(next);
    }
  };

  const handleBlur = () => {
    const finalized = finalizeTime24OnBlur(draft);
    commitValue(finalized);
  };

  const handleSelectHour = (h) => {
    commitValue(`${h}:${parsedParts.minute}`);
  };

  const handleSelectMinute = (m) => {
    commitValue(`${parsedParts.hour}:${m}`);
  };

  const handleClear = (event) => {
    event.preventDefault();
    event.stopPropagation();
    commitValue('');
    setOpen(false);
  };

  return (
    <div ref={containerRef} className="relative flex-1 min-w-0">
      <div
        className={
          'flex items-center bg-slate-900 text-slate-200 rounded-md border transition-colors ' +
          (open ? 'border-sky-500/70 ring-1 ring-sky-500/30 ' : 'border-slate-800 hover:border-slate-700 ') +
          (compact ? 'px-1.5 py-1' : 'px-2 py-1.5')
        }
      >
        <input
          type="text"
          inputMode="numeric"
          autoComplete="off"
          maxLength={5}
          aria-label={ariaLabel}
          placeholder={placeholder}
          value={draft}
          onChange={handleInputChange}
          onBlur={handleBlur}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              const finalized = finalizeTime24OnBlur(draft);
              commitValue(finalized);
              setOpen(false);
            }
          }}
          className="w-full min-w-0 bg-transparent font-mono text-xs text-slate-100 placeholder:text-slate-600 focus:outline-none"
        />
        {draft ? (
          <button
            type="button"
            onClick={handleClear}
            title="Xóa giờ (chạy 24/7)"
            aria-label="Xóa giờ"
            className="ml-1 shrink-0 rounded p-0.5 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
          >
            <X size={12} />
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            if (!open && draft) {
              commitValue(finalizeTime24OnBlur(draft));
            }
            setOpen((prev) => !prev);
          }}
          title="Chọn giờ 24h (00:00 – 23:59)"
          aria-label="Mở bảng chọn giờ 24h"
          className="ml-1 shrink-0 rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-sky-400"
        >
          <Clock size={13} />
        </button>
      </div>

      {open && (
        <div className="absolute right-0 z-50 mt-1.5 w-56 rounded-lg border border-slate-700 bg-slate-900 p-2 shadow-2xl">
          <div className="mb-1.5 flex items-center justify-between border-b border-slate-800 pb-1 text-[10px] font-semibold text-slate-400">
            <span>Hệ 24 giờ (00:00 – 23:59)</span>
            <button
              type="button"
              onClick={handleClear}
              className="text-rose-400 hover:text-rose-300"
            >
              Xóa (24/7)
            </button>
          </div>

          <div className="mb-2 flex flex-wrap gap-1">
            {QUICK_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  commitValue(preset);
                  setOpen(false);
                }}
                className={
                  'rounded px-1.5 py-0.5 font-mono text-[10px] transition-colors ' +
                  (draft === preset
                    ? 'bg-sky-600 text-white'
                    : 'bg-slate-800 text-slate-300 hover:bg-slate-700')
                }
              >
                {preset}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <div>
              <div className="mb-1 text-center text-[10px] font-medium text-slate-400">Giờ (00–23)</div>
              <div className="max-h-36 overflow-y-auto rounded border border-slate-800 bg-slate-950/70 p-1 space-y-0.5">
                {HOURS_24.map((h) => (
                  <button
                    key={h}
                    type="button"
                    onClick={() => handleSelectHour(h)}
                    className={
                      'w-full rounded py-0.5 text-center font-mono text-xs transition-colors ' +
                      (draft && parsedParts.hour === h
                        ? 'bg-blue-600 text-white font-semibold'
                        : 'text-slate-300 hover:bg-slate-800')
                    }
                  >
                    {h}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <div className="mb-1 text-center text-[10px] font-medium text-slate-400">Phút (00–59)</div>
              <div className="max-h-36 overflow-y-auto rounded border border-slate-800 bg-slate-950/70 p-1 space-y-0.5">
                {MINUTES_60.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => {
                      handleSelectMinute(m);
                      setOpen(false);
                    }}
                    className={
                      'w-full rounded py-0.5 text-center font-mono text-xs transition-colors ' +
                      (draft && parsedParts.minute === m
                        ? 'bg-blue-600 text-white font-semibold'
                        : 'text-slate-300 hover:bg-slate-800')
                    }
                  >
                    {m}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
