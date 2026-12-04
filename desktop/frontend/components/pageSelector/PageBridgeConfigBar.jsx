import React from 'react';
import { Lock } from 'lucide-react';

export default function PageBridgeConfigBar({
  bridgeUrl,
  handleSaveBridge,
  savingBridge,
  setBridgeUrl,
  verifyToken,
}) {
  return (
    <>
        {/* Cấu hình cầu nối hosting */}
        <div className="px-5 py-3 border-b border-[var(--color-border,#284057)] bg-[var(--color-bg-panel,#0f1b2b)] space-y-2">
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={bridgeUrl}
              onChange={(e) => setBridgeUrl(e.target.value)}
              placeholder="https://ten-mien-cua-ban/webhook.php"
              className="flex-1 bg-[var(--color-bg-surface,#132235)] border border-[var(--color-border,#284057)] rounded-xl px-3 py-1.5 text-xs text-[var(--color-text-primary,#f8fafc)] placeholder:text-[var(--color-text-muted,#7f95aa)] focus:outline-none focus:border-[var(--color-accent,#0ea5e9)] transition-colors font-mono"
            />
            <button type="button" onClick={handleSaveBridge} disabled={savingBridge}
              className="px-3 py-1.5 bg-[var(--color-bg-surface,#132235)] hover:bg-[var(--color-bg-elevated,#172b42)] disabled:opacity-50 text-xs font-medium text-[var(--color-text-primary,#f8fafc)] border border-[var(--color-border,#284057)] rounded-xl transition-colors shrink-0">
              {savingBridge ? 'Đang lưu…' : 'Lưu URL'}
            </button>
          </div>
          {verifyToken && (
            <div className="flex items-center gap-2 text-[10px] text-[var(--color-text-muted,#7f95aa)]">
              <Lock size={11} className="shrink-0" />
              <span className="font-mono truncate" title="Verify token khai báo cùng URL webhook trên Facebook">
                Verify token: {verifyToken}
              </span>
            </div>
          )}
        </div>
    </>
  );
}
