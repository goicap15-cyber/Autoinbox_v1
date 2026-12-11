import React, { useState, useEffect } from 'react';
import {
  X,
  Zap,
  Plus,
  Trash2,
  AlertCircle,
  Edit3,
  Check,
  RotateCcw,
  FlaskConical,
  Clock,
  Timer,
  ShieldCheck,
} from 'lucide-react';
import Time24Input from './Time24Input.jsx';
import { validateTime24Window } from '../utils/time24.js';

// Đọc lỗi từ response JSON của server, fallback theo mã trạng thái
async function readApiError(res) {
  try {
    const data = await res.json();
    return data.error || `Lỗi máy chủ (${res.status})`;
  } catch {
    return `Lỗi máy chủ (${res.status})`;
  }
}

function mergeKeywordInput(existingList, rawInput) {
  const parts = String(rawInput || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return existingList;
  const next = [...existingList];
  for (const k of parts) {
    if (!next.some((x) => x.toLowerCase() === k.toLowerCase())) {
      next.push(k);
    }
  }
  return next;
}

const COOLDOWN_PRESETS = [
  { value: 0, label: 'Chỉ 1 lần / khách' },
  { value: 1, label: 'Lặp lại sau 1 giờ' },
  { value: 6, label: 'Lặp lại sau 6 giờ' },
  { value: 24, label: 'Lặp lại sau 24 giờ' },
  { value: 72, label: 'Lặp lại sau 3 ngày' },
  { value: 168, label: 'Lặp lại sau 7 ngày' },
];

function formatCooldownLabel(hours) {
  const h = Number(hours || 0);
  if (h <= 0) return '1 lần/khách';
  if (h % 24 === 0) return `Lặp ${h / 24} ngày`;
  return `Lặp ${h}h`;
}

const DEFAULT_CONFIG = {
  match_mode: 'word',
  accent_insensitive: true,
  cooldown_hours: 0,
  delay_seconds: 0,
  active_from: '',
  active_to: '',
};

export default function AutoReplyModal({ accountId, initialAccounts = [], onClose }) {
  const seedAccounts = Array.isArray(initialAccounts) ? initialAccounts : [];
  const [accounts, setAccounts] = useState(() => seedAccounts);
  const [selectedAccountId, setSelectedAccountId] = useState(
    () => accountId || (seedAccounts.length > 0 ? String(seedAccounts[0].id) : '')
  );
  const [rules, setRules] = useState([]);
  const [keywordInput, setKeywordInput] = useState('');
  const [pendingKeywords, setPendingKeywords] = useState([]);
  const [responseTemplate, setResponseTemplate] = useState('');
  const [createConfig, setCreateConfig] = useState({ ...DEFAULT_CONFIG });
  const [loading, setLoading] = useState(true);
  const [addingToRuleId, setAddingToRuleId] = useState(null);
  const [addingKeyword, setAddingKeyword] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Inline edit state
  const [editingRuleId, setEditingRuleId] = useState(null);
  const [editDraft, setEditDraft] = useState(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // Test Match simulator state
  const [testInput, setTestInput] = useState('');
  const [testLoading, setTestLoading] = useState(false);
  const [testResult, setTestResult] = useState(null);

  // Nạp danh sách tài khoản để chọn tài khoản cấu hình auto-reply
  useEffect(() => {
    const loadAccounts = async () => {
      try {
        const res = await fetch('/api/accounts');
        if (!res.ok) {
          setErrorMsg(await readApiError(res));
          return;
        }
        const data = await res.json();
        const list = Array.isArray(data) ? data : (Array.isArray(data?.accounts) ? data.accounts : []);
        setAccounts(list);
        setSelectedAccountId((prev) => {
          if (prev && list.some((a) => String(a.id) === String(prev))) return prev;
          return list.length > 0 ? String(list[0].id) : '';
        });
        if (list.length === 0) setLoading(false);
      } catch {
        setErrorMsg('Không tải được danh sách tài khoản');
      }
    };
    loadAccounts();
  }, []);

  const loadRules = async (accId) => {
    setLoading(true);
    try {
      const res = await fetch(`/api/accounts/${accId}/auto-replies`);
      if (!res.ok) {
        setErrorMsg(await readApiError(res));
        setRules([]);
        return;
      }
      const data = await res.json();
      setRules(Array.isArray(data) ? data : []);
    } catch {
      setErrorMsg('Không tải được danh sách quy tắc');
      setRules([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (selectedAccountId) {
      setTestResult(null);
      setEditingRuleId(null);
      setEditDraft(null);
      loadRules(selectedAccountId);
    }
  }, [selectedAccountId]);

  const flashSuccess = (msg) => {
    setSuccessMsg(msg);
    setTimeout(() => setSuccessMsg((curr) => (curr === msg ? '' : curr)), 3000);
  };

  const addPendingKeyword = () => {
    const next = mergeKeywordInput(pendingKeywords, keywordInput);
    if (next.length === pendingKeywords.length) return;
    setPendingKeywords(next);
    setKeywordInput('');
  };

  const handleAddRule = async (e) => {
    e.preventDefault();
    const finalKeywords = mergeKeywordInput(pendingKeywords, keywordInput);
    if (finalKeywords.length === 0 || !responseTemplate.trim()) return;

    const timeCheck = validateTime24Window(createConfig.active_from, createConfig.active_to);
    if (!timeCheck.valid) {
      setErrorMsg(timeCheck.error);
      return;
    }

    const payload = {
      keywords: finalKeywords,
      response_template: responseTemplate,
      match_mode: createConfig.match_mode,
      accent_insensitive: createConfig.accent_insensitive ? 1 : 0,
      cooldown_hours: Number(createConfig.cooldown_hours || 0),
      delay_seconds: Math.max(0, Math.min(60, Number(createConfig.delay_seconds || 0))),
      active_from: timeCheck.active_from,
      active_to: timeCheck.active_to,
    };

    const res = await fetch(`/api/accounts/${selectedAccountId}/auto-replies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      setErrorMsg(await readApiError(res));
      return;
    }

    setErrorMsg('');
    setKeywordInput('');
    setPendingKeywords([]);
    setResponseTemplate('');
    setCreateConfig({ ...DEFAULT_CONFIG });
    flashSuccess('Đã thêm quy tắc tự động phản hồi.');
    loadRules(selectedAccountId);
  };

  const startEditRule = (rule) => {
    setEditingRuleId(rule.id);
    setEditDraft({
      response_template: rule.response_template || '',
      match_mode: rule.match_mode === 'contains' ? 'contains' : 'word',
      accent_insensitive: rule.accent_insensitive !== 0,
      cooldown_hours: Number(rule.cooldown_hours || 0),
      delay_seconds: Number(rule.delay_seconds || 0),
      active_from: rule.active_from || '',
      active_to: rule.active_to || '',
    });
  };

  const cancelEditRule = () => {
    setEditingRuleId(null);
    setEditDraft(null);
  };

  const handleSaveEditRule = async (ruleId) => {
    if (!editDraft || !editDraft.response_template.trim()) return;
    const timeCheck = validateTime24Window(editDraft.active_from, editDraft.active_to);
    if (!timeCheck.valid) {
      setErrorMsg(timeCheck.error);
      return;
    }
    setSavingEdit(true);
    try {
      const res = await fetch(`/api/auto-replies/${ruleId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          response_template: editDraft.response_template,
          match_mode: editDraft.match_mode,
          accent_insensitive: editDraft.accent_insensitive ? 1 : 0,
          cooldown_hours: Number(editDraft.cooldown_hours || 0),
          delay_seconds: Math.max(0, Math.min(60, Number(editDraft.delay_seconds || 0))),
          active_from: timeCheck.active_from,
          active_to: timeCheck.active_to,
        }),
      });
      if (!res.ok) {
        setErrorMsg(await readApiError(res));
        return;
      }
      setErrorMsg('');
      setEditingRuleId(null);
      setEditDraft(null);
      flashSuccess('Đã lưu thay đổi quy tắc.');
      loadRules(selectedAccountId);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleResetRuleFired = async (ruleId) => {
    const res = await fetch(`/api/auto-replies/${ruleId}/reset-fired`, { method: 'POST' });
    if (!res.ok) {
      setErrorMsg(await readApiError(res));
      return;
    }
    setErrorMsg('');
    setRules((prev) => prev.map((r) => (r.id === ruleId ? { ...r, fired_count: 0 } : r)));
    flashSuccess('Đã reset lịch sử gửi — quy tắc có thể kích hoạt lại cho khách cũ.');
  };

  const handleToggleRule = async (id, currentStatus) => {
    const res = await fetch(`/api/auto-replies/${id}/toggle`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: !currentStatus }),
    });
    if (!res.ok) {
      setErrorMsg(await readApiError(res));
      return;
    }
    setErrorMsg('');
    setRules((prev) => prev.map((r) => (r.id === id ? { ...r, is_active: !currentStatus ? 1 : 0 } : r)));
  };

  const handleDeleteRule = async (id) => {
    const res = await fetch(`/api/auto-replies/${id}`, { method: 'DELETE' });
    if (!res.ok) {
      setErrorMsg(await readApiError(res));
      return;
    }
    setErrorMsg('');
    if (editingRuleId === id) cancelEditRule();
    setRules((prev) => prev.filter((r) => r.id !== id));
  };

  const handleToggleKeyword = async (ruleId, kw, currentStatus) => {
    if (!kw.id) return;
    const res = await fetch(`/api/auto-replies/keywords/${kw.id}/toggle`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: !currentStatus }),
    });
    if (!res.ok) {
      setErrorMsg(await readApiError(res));
      return;
    }
    setErrorMsg('');
    setRules((prev) =>
      prev.map((r) => {
        if (r.id !== ruleId) return r;
        return {
          ...r,
          keywords: (r.keywords || []).map((k) =>
            k.id === kw.id ? { ...k, is_active: !currentStatus ? 1 : 0 } : k
          ),
        };
      })
    );
  };

  const handleDeleteKeyword = async (ruleId, kw) => {
    if (!kw.id) return;
    const res = await fetch(`/api/auto-replies/keywords/${kw.id}`, { method: 'DELETE' });
    if (!res.ok) {
      setErrorMsg(await readApiError(res));
      return;
    }
    setErrorMsg('');
    setRules((prev) =>
      prev.map((r) => {
        if (r.id !== ruleId) return r;
        return { ...r, keywords: (r.keywords || []).filter((k) => k.id !== kw.id) };
      })
    );
  };

  const handleAddKeywordToRule = async (ruleId) => {
    const trimmed = addingKeyword.trim();
    if (!trimmed) return;
    const res = await fetch(`/api/auto-replies/${ruleId}/keywords`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keyword: trimmed }),
    });
    if (!res.ok) {
      setErrorMsg(await readApiError(res));
      setAddingKeyword('');
      setAddingToRuleId(null);
      return;
    }
    const data = await res.json();
    setErrorMsg('');
    if (data.success && Array.isArray(data.keywords) && data.keywords.length > 0) {
      setRules((prev) =>
        prev.map((r) => {
          if (r.id !== ruleId) return r;
          const existing = r.keywords || [];
          const merged = [...existing];
          for (const kw of data.keywords) {
            if (!merged.some((k) => String(k.id) === String(kw.id))) merged.push(kw);
          }
          return { ...r, keywords: merged };
        })
      );
    }
    setAddingKeyword('');
    setAddingToRuleId(null);
  };

  const handleRunTestMatch = async () => {
    if (!selectedAccountId || !testInput.trim()) return;
    setTestLoading(true);
    try {
      const res = await fetch(`/api/accounts/${selectedAccountId}/auto-replies/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: testInput.trim(), contact_name: 'Nguyễn Văn A' }),
      });
      if (!res.ok) {
        setErrorMsg(await readApiError(res));
        return;
      }
      const data = await res.json();
      setTestResult(data);
    } catch {
      setErrorMsg('Không chạy được thử nghiệm khớp từ khóa');
    } finally {
      setTestLoading(false);
    }
  };

  const insertVariable = (varName) => {
    setResponseTemplate((prev) => prev + varName);
  };

  const insertEditVariable = (varName) => {
    setEditDraft((prev) => (prev ? { ...prev, response_template: (prev.response_template || '') + varName } : prev));
  };

  const ruleKeywords = (rule) => {
    if (Array.isArray(rule.keywords) && rule.keywords.length > 0) return rule.keywords;
    return [{ id: null, keyword: rule.trigger_keyword, is_active: 1 }];
  };

  const canSubmitRule =
    Boolean(selectedAccountId) &&
    (pendingKeywords.length > 0 || keywordInput.trim().length > 0) &&
    responseTemplate.trim().length > 0;

  return (
    <div className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4" onClick={onClose}>
      <div
        className="w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Zap size={18} className="text-amber-400" />
            <div>
              <h3 className="text-xs font-semibold text-slate-100 uppercase tracking-wider">
                Quản lý Phản hồi Tự động (Auto-Reply)
              </h3>
              <p className="text-[11px] text-slate-500 mt-0.5">
                Áp dụng cho tin nhắn đến trên Messenger cá nhân đang kết nối
              </p>
            </div>
          </div>
          <button onClick={onClose} className="text-slate-500 hover:text-slate-300 p-1">
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[78vh] overflow-y-auto">
          {/* Chọn tài khoản */}
          <div>
            <label className="text-xs text-slate-400 mb-1 block">Tài khoản áp dụng:</label>
            <select
              value={selectedAccountId}
              onChange={(e) => {
                setSelectedAccountId(e.target.value);
                setErrorMsg('');
              }}
              className="w-full bg-slate-950 text-slate-100 text-xs px-3 py-2 rounded-md border border-slate-800 focus:outline-none focus:border-slate-700"
            >
              {accounts.length === 0 && <option value="">Chưa có tài khoản nào</option>}
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name || acc.id} ({acc.id})
                </option>
              ))}
            </select>
          </div>

          {/* Banner lỗi / thành công */}
          {errorMsg && (
            <div className="flex items-start gap-2 p-2.5 bg-red-500/10 border border-red-500/30 rounded-md">
              <AlertCircle size={14} className="text-red-400 shrink-0 mt-0.5" />
              <p className="text-xs text-red-300 leading-relaxed flex-1">{errorMsg}</p>
              <button onClick={() => setErrorMsg('')} className="text-red-400/70 hover:text-red-300 shrink-0">
                <X size={13} />
              </button>
            </div>
          )}
          {successMsg && (
            <div className="flex items-center gap-2 p-2 bg-emerald-500/10 border border-emerald-500/30 rounded-md text-xs text-emerald-300">
              <Check size={14} className="shrink-0" />
              <span>{successMsg}</span>
            </div>
          )}

          {/* Form thêm quy tắc */}
          <form onSubmit={handleAddRule} className="p-3.5 bg-slate-950 rounded-lg border border-slate-800 space-y-3">
            <h4 className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">Thêm quy tắc mới</h4>

            <div>
              <label className="text-xs text-slate-400 mb-1 block">
                Cụm từ khóa kích hoạt (nhiều cụm cách nhau bằng dấu phẩy):
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="VD: giá, báo giá, giá bao nhiêu..."
                  value={keywordInput}
                  onChange={(e) => setKeywordInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addPendingKeyword();
                    }
                  }}
                  className="flex-1 bg-slate-900 text-slate-100 text-xs px-3 py-1.5 rounded-md border border-slate-800 focus:outline-none focus:border-slate-700"
                />
                <button
                  type="button"
                  onClick={addPendingKeyword}
                  className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs rounded-md border border-slate-700/60 flex items-center gap-1"
                >
                  <Plus size={13} /> Thêm
                </button>
              </div>
              {pendingKeywords.length > 0 && (
                <div className="flex flex-wrap gap-1.5 mt-2">
                  {pendingKeywords.map((k) => (
                    <span
                      key={k}
                      className="inline-flex items-center gap-1 text-[11px] font-mono text-amber-400 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded"
                    >
                      "{k}"
                      <button
                        type="button"
                        onClick={() => setPendingKeywords((prev) => prev.filter((x) => x !== k))}
                        className="text-amber-400/60 hover:text-amber-300"
                      >
                        <X size={11} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
                <label className="text-xs text-slate-400">Nội dung mẫu phản hồi:</label>
                <div className="flex items-center gap-2">
                  {['{ten_khach_hang}', '{account_name}', '{keyword}'].map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => insertVariable(v)}
                      className="text-[11px] text-blue-400 hover:underline font-medium"
                    >
                      + {v}
                    </button>
                  ))}
                </div>
              </div>
              <textarea
                rows={2}
                placeholder="VD: Dạ chào {ten_khach_hang}, shop xin báo giá chi tiết..."
                value={responseTemplate}
                onChange={(e) => setResponseTemplate(e.target.value)}
                className="w-full bg-slate-900 text-slate-100 text-xs p-2.5 rounded-md border border-slate-800 focus:outline-none focus:border-slate-700 resize-none"
              />
            </div>

            {/* Cấu hình thông minh */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1 border-t border-slate-800/80">
              <div>
                <label className="text-[11px] text-slate-400 mb-1 block">Chế độ khớp từ khóa</label>
                <select
                  value={createConfig.match_mode}
                  onChange={(e) => setCreateConfig((p) => ({ ...p, match_mode: e.target.value }))}
                  className="w-full bg-slate-900 text-slate-200 text-xs px-2.5 py-1.5 rounded-md border border-slate-800 focus:outline-none focus:border-slate-700"
                >
                  <option value="word">Khớp từ hoàn chỉnh (Khuyên dùng)</option>
                  <option value="contains">Chứa chuỗi bất kỳ</option>
                </select>
              </div>

              <div>
                <label className="text-[11px] text-slate-400 mb-1 block">Chống spam (Cooldown)</label>
                <select
                  value={createConfig.cooldown_hours}
                  onChange={(e) => setCreateConfig((p) => ({ ...p, cooldown_hours: Number(e.target.value) }))}
                  className="w-full bg-slate-900 text-slate-200 text-xs px-2.5 py-1.5 rounded-md border border-slate-800 focus:outline-none focus:border-slate-700"
                >
                  {COOLDOWN_PRESETS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="text-[11px] text-slate-400 mb-1 block">
                  Độ trễ tự nhiên (0–60 giây, tự hủy nếu nhân viên rep)
                </label>
                <input
                  type="number"
                  min={0}
                  max={60}
                  value={createConfig.delay_seconds}
                  onChange={(e) =>
                    setCreateConfig((p) => ({
                      ...p,
                      delay_seconds: Math.max(0, Math.min(60, Number(e.target.value) || 0)),
                    }))
                  }
                  className="w-full bg-slate-900 text-slate-200 text-xs px-2.5 py-1.5 rounded-md border border-slate-800 focus:outline-none focus:border-slate-700"
                />
              </div>

              <div>
                <label className="text-[11px] text-slate-400 mb-1 block">Khung giờ hoạt động 24h (00:00 – 23:59, để trống = 24/7)</label>
                <div className="flex items-center gap-1.5">
                  <Time24Input
                    ariaLabel="Giờ bắt đầu (00:00 - 23:59)"
                    placeholder="00:00"
                    value={createConfig.active_from}
                    onChange={(val) => setCreateConfig((p) => ({ ...p, active_from: val }))}
                  />
                  <span className="text-slate-500 text-xs">→</span>
                  <Time24Input
                    ariaLabel="Giờ kết thúc (00:00 - 23:59)"
                    placeholder="23:59"
                    value={createConfig.active_to}
                    onChange={(val) => setCreateConfig((p) => ({ ...p, active_to: val }))}
                  />
                </div>
              </div>
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={createConfig.accent_insensitive}
                onChange={(e) => setCreateConfig((p) => ({ ...p, accent_insensitive: e.target.checked }))}
                className="rounded border-slate-700 bg-slate-900 text-blue-500 focus:ring-0"
              />
              Không phân biệt dấu tiếng Việt (VD: &quot;báo giá&quot; khớp cả &quot;bao gia&quot;)
            </label>

            <button
              type="submit"
              disabled={!canSubmitRule}
              className="w-full py-2 bg-blue-600/90 hover:bg-blue-600 disabled:bg-slate-800 disabled:opacity-40 text-white font-medium text-xs rounded-md transition-colors flex items-center justify-center gap-1.5"
            >
              <Plus size={14} /> Thêm Quy Tắc
            </button>
          </form>

          {/* Thanh thử nghiệm khớp từ khóa */}
          <div className="p-3 bg-slate-950/70 rounded-lg border border-slate-800 space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
              <FlaskConical size={13} className="text-sky-400" />
              Thử nghiệm khớp từ khóa (không gửi tin thật)
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="Nhập tin nhắn khách giả lập, VD: shop ơi cho xin bao gia ạ..."
                value={testInput}
                onChange={(e) => setTestInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleRunTestMatch();
                  }
                }}
                className="flex-1 bg-slate-900 text-slate-100 text-xs px-3 py-1.5 rounded-md border border-slate-800 focus:outline-none focus:border-slate-700"
              />
              <button
                type="button"
                onClick={handleRunTestMatch}
                disabled={!selectedAccountId || !testInput.trim() || testLoading}
                className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-200 text-xs rounded-md border border-slate-700/60 shrink-0"
              >
                {testLoading ? 'Đang thử...' : 'Thử ngay'}
              </button>
            </div>
            {testResult && (
              <div
                className={`p-2.5 rounded-md border text-xs ${
                  testResult.matched
                    ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                    : 'bg-slate-900 border-slate-800 text-slate-400'
                }`}
              >
                {testResult.matched ? (
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <span className="font-semibold text-emerald-300">
                        Khớp từ khóa &quot;{testResult.keyword}&quot;
                      </span>
                      <span className="text-slate-400">• Quy tắc #{testResult.rule_id}</span>
                      {testResult.delay_seconds > 0 && (
                        <span className="text-amber-300">• Trễ {testResult.delay_seconds}s</span>
                      )}
                    </div>
                    <p className="text-slate-200 bg-slate-950/60 p-2 rounded border border-slate-800/80 whitespace-pre-wrap">
                      {testResult.response}
                    </p>
                  </div>
                ) : (
                  <span>{testResult.reason || 'Không khớp quy tắc nào.'}</span>
                )}
              </div>
            )}
          </div>

          {/* Danh sách quy tắc */}
          <div className="space-y-2.5">
            <h4 className="text-[11px] font-semibold text-slate-400 uppercase tracking-wider">
              Danh sách quy tắc ({rules.length})
            </h4>

            {!loading && rules.length === 0 && (
              <p className="text-xs text-slate-500">Chưa có quy tắc nào cho tài khoản này.</p>
            )}

            {rules.map((rule) => {
              const kws = ruleKeywords(rule);
              const isEditing = editingRuleId === rule.id && editDraft;
              return (
                <div key={rule.id} className="p-3 bg-slate-950 rounded-lg border border-slate-800 space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap gap-1.5 mb-2">
                        {kws.map((kw) => (
                          <span key={kw.id ?? kw.keyword} className="inline-flex items-center gap-1">
                            <span
                              className={`inline-flex items-center text-[11px] font-mono px-2 py-0.5 rounded border ${
                                kw.is_active
                                  ? 'text-amber-400 bg-amber-500/10 border-amber-500/20'
                                  : 'text-slate-500 bg-slate-900 border-slate-800 line-through'
                              }`}
                            >
                              &quot;{kw.keyword}&quot;
                            </span>
                            <button
                              onClick={() => handleToggleKeyword(rule.id, kw, kw.is_active)}
                              disabled={!kw.id}
                              title={kw.is_active ? 'Đang bật - bấm để tắt cụm này' : 'Đang tắt - bấm để bật cụm này'}
                              className={`relative w-8 h-4 rounded-full transition-colors shrink-0 ${
                                kw.is_active ? 'bg-emerald-500' : 'bg-slate-700'
                              } ${!kw.id ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'}`}
                            >
                              <span
                                className={`absolute top-0.5 w-3 h-3 rounded-full bg-white shadow transition-all ${
                                  kw.is_active ? 'left-4' : 'left-0.5'
                                }`}
                              />
                            </button>
                            {kw.id && kws.length > 1 && (
                              <button
                                onClick={() => handleDeleteKeyword(rule.id, kw)}
                                title="Xóa cụm từ này"
                                className="text-slate-600 hover:text-red-400 -ml-0.5"
                              >
                                <X size={11} />
                              </button>
                            )}
                          </span>
                        ))}
                        {addingToRuleId === rule.id ? (
                          <span className="inline-flex items-center gap-1">
                            <input
                              type="text"
                              autoFocus
                              placeholder="Cụm mới..."
                              value={addingKeyword}
                              onChange={(e) => setAddingKeyword(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleAddKeywordToRule(rule.id);
                                }
                              }}
                              className="w-24 bg-slate-900 text-slate-100 text-[11px] px-2 py-0.5 rounded border border-slate-700 focus:outline-none focus:border-slate-500"
                            />
                            <button
                              onClick={() => handleAddKeywordToRule(rule.id)}
                              className="text-[11px] px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-700/60"
                            >
                              OK
                            </button>
                            <button
                              onClick={() => {
                                setAddingToRuleId(null);
                                setAddingKeyword('');
                              }}
                              className="text-slate-600 hover:text-slate-400"
                            >
                              <X size={11} />
                            </button>
                          </span>
                        ) : (
                          <button
                            onClick={() => setAddingToRuleId(rule.id)}
                            title="Thêm cụm từ khóa cho quy tắc này"
                            className="inline-flex items-center gap-0.5 text-[10px] text-slate-500 hover:text-slate-300 px-1.5 py-0.5 rounded border border-dashed border-slate-700"
                          >
                            <Plus size={10} /> Thêm cụm
                          </button>
                        )}
                      </div>

                      {!isEditing && (
                        <>
                          <p className="text-xs text-slate-300 leading-relaxed whitespace-pre-wrap">
                            {rule.response_template}
                          </p>
                          <div className="flex flex-wrap items-center gap-1.5 mt-2">
                            <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-400">
                              <ShieldCheck size={10} className="text-sky-400" />
                              {rule.match_mode === 'contains' ? 'Chứa chuỗi' : 'Khớp từ'}
                              {rule.accent_insensitive !== 0 ? ' • Không dấu' : ' • Có dấu'}
                            </span>
                            <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-400">
                              {formatCooldownLabel(rule.cooldown_hours)}
                            </span>
                            {Number(rule.delay_seconds || 0) > 0 && (
                              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-amber-300">
                                <Timer size={10} /> Trễ {rule.delay_seconds}s
                              </span>
                            )}
                            {rule.active_from && rule.active_to && (
                              <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-indigo-300">
                                <Clock size={10} /> {rule.active_from}–{rule.active_to}
                              </span>
                            )}
                            <span className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-400">
                              Đã gửi: {rule.fired_count || 0} khách
                            </span>
                            {Number(rule.fired_count || 0) > 0 && (
                              <button
                                onClick={() => handleResetRuleFired(rule.id)}
                                title="Reset lịch sử đã gửi để quy tắc có thể tự trả lời lại cho khách cũ"
                                className="inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300"
                              >
                                <RotateCcw size={10} /> Reset
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        onClick={() => handleToggleRule(rule.id, rule.is_active)}
                        className={`px-2 py-0.5 rounded text-[10px] font-medium border transition-colors ${
                          rule.is_active
                            ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                            : 'bg-slate-900 text-slate-500 border-slate-800'
                        }`}
                      >
                        {rule.is_active ? 'Đang bật' : 'Tắt'}
                      </button>
                      <button
                        onClick={() => (isEditing ? cancelEditRule() : startEditRule(rule))}
                        title="Chỉnh sửa quy tắc"
                        className={`p-1 transition-colors ${
                          isEditing ? 'text-blue-400' : 'text-slate-500 hover:text-slate-200'
                        }`}
                      >
                        <Edit3 size={13} />
                      </button>
                      <button
                        onClick={() => handleDeleteRule(rule.id)}
                        title="Xóa quy tắc"
                        className="p-1 text-slate-500 hover:text-red-400 transition-colors"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </div>

                  {/* Form chỉnh sửa inline */}
                  {isEditing && (
                    <div className="pt-2.5 border-t border-slate-800 space-y-2.5">
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-1 mb-1">
                          <label className="text-[11px] text-slate-400">Nội dung phản hồi:</label>
                          <div className="flex items-center gap-2">
                            {['{ten_khach_hang}', '{account_name}', '{keyword}'].map((v) => (
                              <button
                                key={v}
                                type="button"
                                onClick={() => insertEditVariable(v)}
                                className="text-[10px] text-blue-400 hover:underline"
                              >
                                + {v}
                              </button>
                            ))}
                          </div>
                        </div>
                        <textarea
                          rows={2}
                          value={editDraft.response_template}
                          onChange={(e) =>
                            setEditDraft((p) => ({ ...p, response_template: e.target.value }))
                          }
                          className="w-full bg-slate-900 text-slate-100 text-xs p-2 rounded-md border border-slate-700 focus:outline-none focus:border-blue-500 resize-none"
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div>
                          <label className="text-[10px] text-slate-400 mb-0.5 block">Chế độ khớp</label>
                          <select
                            value={editDraft.match_mode}
                            onChange={(e) => setEditDraft((p) => ({ ...p, match_mode: e.target.value }))}
                            className="w-full bg-slate-900 text-slate-200 text-xs px-2 py-1 rounded border border-slate-700"
                          >
                            <option value="word">Khớp từ hoàn chỉnh</option>
                            <option value="contains">Chứa chuỗi bất kỳ</option>
                          </select>
                        </div>
                        <div>
                          <label className="text-[10px] text-slate-400 mb-0.5 block">Chống spam (Cooldown)</label>
                          <select
                            value={editDraft.cooldown_hours}
                            onChange={(e) =>
                              setEditDraft((p) => ({ ...p, cooldown_hours: Number(e.target.value) }))
                            }
                            className="w-full bg-slate-900 text-slate-200 text-xs px-2 py-1 rounded border border-slate-700"
                          >
                            {COOLDOWN_PRESETS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div>
                          <label className="text-[10px] text-slate-400 mb-0.5 block">Độ trễ (0–60 giây)</label>
                          <input
                            type="number"
                            min={0}
                            max={60}
                            value={editDraft.delay_seconds}
                            onChange={(e) =>
                              setEditDraft((p) => ({
                                ...p,
                                delay_seconds: Math.max(0, Math.min(60, Number(e.target.value) || 0)),
                              }))
                            }
                            className="w-full bg-slate-900 text-slate-200 text-xs px-2 py-1 rounded border border-slate-700"
                          />
                        </div>
                        <div>
                          <label className="text-[10px] text-slate-400 mb-0.5 block">Khung giờ 24h (trống = 24/7)</label>
                          <div className="flex items-center gap-1">
                            <Time24Input
                              compact
                              ariaLabel="Sửa giờ bắt đầu (00:00 - 23:59)"
                              placeholder="00:00"
                              value={editDraft.active_from}
                              onChange={(val) => setEditDraft((p) => ({ ...p, active_from: val }))}
                            />
                            <span className="text-slate-500 text-xs">→</span>
                            <Time24Input
                              compact
                              ariaLabel="Sửa giờ kết thúc (00:00 - 23:59)"
                              placeholder="23:59"
                              value={editDraft.active_to}
                              onChange={(val) => setEditDraft((p) => ({ ...p, active_to: val }))}
                            />
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 pt-1">
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={editDraft.accent_insensitive}
                            onChange={(e) =>
                              setEditDraft((p) => ({ ...p, accent_insensitive: e.target.checked }))
                            }
                            className="rounded border-slate-700 bg-slate-900"
                          />
                          Không phân biệt dấu
                        </label>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={cancelEditRule}
                            className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs rounded border border-slate-700"
                          >
                            Hủy
                          </button>
                          <button
                            type="button"
                            disabled={savingEdit || !editDraft.response_template.trim()}
                            onClick={() => handleSaveEditRule(rule.id)}
                            className="px-3 py-1 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white text-xs font-medium rounded flex items-center gap-1"
                          >
                            <Check size={12} /> {savingEdit ? 'Đang lưu...' : 'Lưu'}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-slate-800 bg-slate-950/40 text-right">
          <button
            onClick={onClose}
            className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-md text-xs font-medium border border-slate-700/60"
          >
            Đóng
          </button>
        </div>
      </div>
    </div>
  );
}
