import React, { useEffect, useState } from 'react';
import { Cpu, AlertTriangle, Activity, RefreshCw, Star } from 'lucide-react';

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

export default function PerformanceModePanel({ accounts = [] }) {
  const [profile, setProfile] = useState(null);
  const [rotation, setRotation] = useState(null);
  const [saving, setSaving] = useState(false);
  const [savingRotation, setSavingRotation] = useState(false);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    let active = true;
    const fetchAll = () => {
      fetch('/api/settings/performance-mode')
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (active && data && data.mode) {
            setProfile(data);
            applyDocumentPerfClass(data);
          }
        })
        .catch(() => {});
      fetch('/api/settings/rotation-pool')
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (active && data && data.config) {
            setRotation(data);
          }
        })
        .catch(() => {});
    };
    fetchAll();
    const timer = setInterval(fetchAll, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  const updateRotation = async (patch, successMsg) => {
    if (savingRotation) return;
    setSavingRotation(true);
    setFeedback('');
    try {
      const res = await fetch('/api/settings/rotation-pool', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Không thể lưu cài đặt xoay vòng');
      }
      setRotation(data);
      if (successMsg) setFeedback(successMsg);
    } catch (err) {
      setFeedback(err?.message || 'Lỗi lưu cài đặt xoay vòng');
    } finally {
      setSavingRotation(false);
    }
  };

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

      {rotation?.config && (
        <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <RefreshCw size={13} className="text-sky-400 shrink-0" />
              <span className="text-xs font-semibold text-slate-100">
                Xoay vòng Chrome thông minh (cho máy nhiều acc)
              </span>
            </div>
            <button
              type="button"
              disabled={savingRotation}
              role="switch"
              aria-checked={Boolean(rotation.config.enabled)}
              onClick={() => updateRotation(
                { enabled: !rotation.config.enabled },
                !rotation.config.enabled
                  ? 'Đã bật chế độ xoay vòng Chrome để chống tràn RAM.'
                  : 'Đã tắt chế độ xoay vòng Chrome.'
              )}
              className={
                'px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors cursor-pointer disabled:opacity-50 ' +
                (rotation.config.enabled
                  ? 'bg-sky-500/20 border-sky-500/50 text-sky-200'
                  : 'bg-slate-800 border-slate-700 text-slate-400 hover:text-slate-200')
              }
            >
              {rotation.config.enabled ? 'Đang bật' : 'Đang tắt'}
            </button>
          </div>

          {!rotation.config.enabled && accounts.length >= 8 && (hw.totalRamGb || 16) <= 16.5 && (
            <div className="flex items-start gap-2 px-2.5 py-1.5 rounded-lg bg-amber-500/10 border border-amber-500/25 text-[11px] text-amber-200">
              <AlertTriangle size={13} className="text-amber-400 shrink-0 mt-0.5" />
              <span>
                Máy {hw.totalRamGb} GB đang cầm <strong>{accounts.length} tài khoản</strong> — khuyên bật xoay vòng (tối đa{' '}
                <strong>{rotation.recommendedMaxActiveChromes || 6} Chrome</strong> song song) để tránh đầy RAM sau 10 phút.
              </span>
            </div>
          )}

          {rotation.config.enabled && (
            <div className="space-y-2 pt-1">
              {rotation.autoEnabled && (
                <div className="text-[11px] text-sky-300/90">
                  Tự động bật do máy đang cầm nhiều tài khoản — bạn có thể tắt hoặc tùy chỉnh bất cứ lúc nào.
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-300">
                <span>
                  Số Chrome tối đa chạy cùng lúc (gợi ý máy này:{' '}
                  <strong className="text-sky-300">{rotation.recommendedMaxActiveChromes || 6}</strong>):
                </span>
                <div className="flex items-center gap-2">
                  <select
                    disabled={savingRotation}
                    aria-label="Số Chrome chạy song song tối đa"
                    value={rotation.config.maxActiveChromes}
                    onChange={(e) => updateRotation({ maxActiveChromes: Number(e.target.value) }, 'Đã cập nhật số Chrome chạy song song tối đa.')}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100 outline-none focus:border-sky-500"
                  >
                    {[2, 3, 4, 5, 6, 8, 10, 12].map((n) => (
                      <option key={n} value={n}>{n} Chrome</option>
                    ))}
                  </select>
                  <select
                    disabled={savingRotation}
                    aria-label="Chu kỳ mỗi lượt xoay"
                    value={rotation.config.sliceDurationMs || 600000}
                    onChange={(e) => updateRotation({ sliceDurationMs: Number(e.target.value) }, 'Đã cập nhật chu kỳ xoay vòng Chrome.')}
                    className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1 text-xs text-slate-100 outline-none focus:border-sky-500"
                  >
                    <option value={300000}>Xoay mỗi 5 phút</option>
                    <option value={600000}>Xoay mỗi 10 phút (Khuyên dùng)</option>
                    <option value={900000}>Xoay mỗi 15 phút</option>
                  </select>
                </div>
              </div>

              {accounts.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] text-slate-400">
                    Bấm để <strong className="text-amber-300">★ Ghim luôn bật 24/7</strong> (các acc còn lại sẽ tự xoay vòng cào tin; khi nhân viên nhắn tin acc đang nghỉ sẽ tự bật nóng):
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {accounts.map((acc) => {
                      const id = String(acc.id);
                      const pinned = (rotation.config.pinnedAccountIds || []).map(String).includes(id);
                      const isWaiting = (rotation.waitingAccountIds || []).map(String).includes(id);
                      return (
                        <button
                          key={id}
                          type="button"
                          disabled={savingRotation}
                          onClick={() => {
                            const current = (rotation.config.pinnedAccountIds || []).map(String);
                            const next = pinned ? current.filter((x) => x !== id) : [...current, id];
                            updateRotation({ pinnedAccountIds: next });
                          }}
                          className={
                            'inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] transition-colors cursor-pointer ' +
                            (pinned
                              ? 'bg-amber-500/15 border-amber-500/40 text-amber-200'
                              : 'bg-slate-950/70 border-slate-800 text-slate-300 hover:border-slate-700')
                          }
                        >
                          <Star size={11} className={pinned ? 'fill-amber-400 text-amber-400' : 'text-slate-500'} />
                          <span className="max-w-[130px] truncate">{acc.name || id}</span>
                          {isWaiting && !pinned && (
                            <span className="text-[9px] px-1 rounded bg-slate-800 text-slate-400">chờ lượt</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {feedback && (
        <p className="text-[11px] text-emerald-300/90 leading-relaxed">{feedback}</p>
      )}
    </div>
  );
}
