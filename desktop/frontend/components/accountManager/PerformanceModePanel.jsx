import React, { useEffect, useState } from 'react';
import { Cpu, AlertTriangle, Activity } from 'lucide-react';

const MODE_OPTIONS = [
  { id: 'auto', label: 'Tự động', hint: 'Tự chỉnh theo tải thực tế' },
  { id: 'ultra_low', label: 'Máy cổ ≤ 4GB', hint: 'Giãn nhịp sâu, tắt hiệu ứng' },
  { id: 'low', label: 'Máy yếu 8GB', hint: 'Tiết kiệm RAM & CPU' },
  { id: 'balanced', label: 'Cân bằng', hint: 'Ổn định máy 8–16GB' },
  { id: 'high', label: 'Hiệu năng cao', hint: 'Quét nhanh, mở 3 Chrome' },
];

const PROFILE_LABELS = {
  ultra_low: 'Máy cổ (≤ 4GB RAM)',
  low: 'Tiết kiệm RAM (Máy yếu)',
  balanced: 'Cân bằng',
  high: 'Hiệu năng cao',
};

function applyDocumentPerfClass(profile) {
  try {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.classList.toggle('perf-ultra-low', Boolean(profile?.ui?.reduceEffects));
    }
  } catch (_) {}
}

export default function PerformanceModePanel() {
  const [profile, setProfile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    let active = true;
    const fetchProfile = () => {
      fetch('/api/settings/performance-mode')
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (active && data && data.mode) {
            setProfile(data);
            applyDocumentPerfClass(data);
          }
        })
        .catch(() => {});
    };
    fetchProfile();
    const timer = setInterval(fetchProfile, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const handleSelectMode = async (nextMode) => {
    if (saving || profile?.mode === nextMode) return;
    setSaving(true);
    setFeedback('');
    try {
      const res = await fetch('/api/settings/performance-mode', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: nextMode }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Không thể lưu chế độ hiệu năng');
      }
      setProfile(data);
      applyDocumentPerfClass(data);
      setFeedback('Đã áp dụng nhịp đồng bộ và giao diện ngay lập tức.');
    } catch (err) {
      setFeedback(err?.message || 'Lỗi lưu cài đặt hiệu năng');
    } finally {
      setSaving(false);
    }
  };

  if (!profile) return null;

  const effectiveLabel = PROFILE_LABELS[profile.effectiveProfile] || profile.effectiveProfile;
  const hw = profile.hardware || {};
  const memGuard = profile.memoryGuard || {};
  const live = profile.liveMetrics || null;
  const isAutoThrottled = profile.mode === 'auto' && Boolean(live?.dynamicProfile && live?.throttledReason);

  return (
    <div className="border-t border-slate-800 pt-4 space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100 uppercase tracking-wider">
          <Cpu size={14} className="text-emerald-400 shrink-0" />
          <span>Chế độ hiệu năng &amp; máy yếu</span>
        </div>
        <span className="text-[11px] text-slate-400">
          Máy: <strong className="text-slate-200">{hw.totalRamGb || '?'} GB RAM</strong>
          {hw.freeRamGb !== undefined ? ` (trống ${hw.freeRamGb} GB)` : ''} ·{' '}
          <strong className="text-slate-200">{hw.cpuCores || '?'} luồng CPU</strong>
          {live && typeof live.cpuPercent === 'number' ? (
            <>
              {' '}(dùng <strong className={live.cpuPercent >= 75 ? 'text-amber-300' : 'text-slate-200'}>{live.cpuPercent}%</strong>)
            </>
          ) : null}
          {live && typeof live.runningChromes === 'number' ? (
            <> · <strong className="text-slate-200">{live.runningChromes} Chrome</strong></>
          ) : null}
          {' '}→{' '}
          <strong className={isAutoThrottled ? 'text-amber-300' : 'text-emerald-300'}>{effectiveLabel}</strong>
        </span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-1.5" role="group" aria-label="Chọn chế độ hiệu năng">
        {MODE_OPTIONS.map((opt) => {
          const active = profile.mode === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              disabled={saving}
              aria-pressed={active}
              onClick={() => handleSelectMode(opt.id)}
              title={opt.hint}
              className={
                'px-2.5 py-2 rounded-xl border text-left transition-colors cursor-pointer disabled:opacity-50 ' +
                (active
                  ? 'bg-emerald-500/15 border-emerald-500/50 text-emerald-200'
                  : 'bg-slate-900/60 border-slate-800 text-slate-300 hover:border-slate-700 hover:bg-slate-800/60')
              }
            >
              <div className="text-xs font-semibold leading-tight">{opt.label}</div>
              <div className="text-[10px] text-slate-400 mt-0.5 leading-snug">{opt.hint}</div>
            </button>
          );
        })}
      </div>

      {isAutoThrottled && (
        <div className="flex items-start gap-2 px-2.5 py-2 rounded-lg bg-sky-500/10 border border-sky-500/30 text-[11px] text-sky-200">
          <Activity size={14} className="text-sky-400 shrink-0 mt-0.5" />
          <span>
            Đang tự động giảm tải nền vì <strong>{live.throttledReason}</strong> — sẽ tự khôi phục khi máy mát lại.
          </span>
        </div>
      )}

      {memGuard.lowMemory && memGuard.warningMessage && (
        <div className="flex items-start gap-2 px-2.5 py-2 rounded-lg bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200">
          <AlertTriangle size={14} className="text-amber-400 shrink-0 mt-0.5" />
          <span>{memGuard.warningMessage}</span>
        </div>
      )}

      {feedback && (
        <p className="text-[11px] text-emerald-300/90 leading-relaxed">{feedback}</p>
      )}
    </div>
  );
}
