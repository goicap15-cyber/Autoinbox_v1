const WINDOW_24H_MS = 24 * 60 * 60 * 1000;

function pad(n) {
  return String(n).padStart(2, '0');
}

export function fmtTime(ms) {
  const d = new Date(Number(ms));
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtDay(ms) {
  const d = new Date(Number(ms));
  const today = new Date();
  const yesterday = new Date(Date.now() - 86400000);
  const sameDay = (a, b) => a.toDateString() === b.toDateString();
  if (sameDay(d, today)) return 'Hôm nay';
  if (sameDay(d, yesterday)) return 'Hôm qua';
  const year = d.getFullYear() === today.getFullYear() ? '' : `/${d.getFullYear()}`;
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}${year}`;
}

export function fmtRelative(ms) {
  const ts = Number(ms) || 0;
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return fmtTime(ts);
  const year = d.getFullYear() === now.getFullYear() ? '' : `/${d.getFullYear()}`;
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}${year}`;
}

export function msgTimestamp(row) {
  const ts = Number(row?.timestamp_ms) || 0;
  if (ts > 0) return ts;
  const parsed = row?.created_at ? Date.parse(String(row.created_at).replace(' ', 'T') + 'Z') : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function lastCustomerMessageTs(messages = []) {
  let max = 0;
  for (const m of messages) {
    if (Number(m.is_outgoing) === 1) continue;
    const ts = msgTimestamp(m);
    if (ts > max) max = ts;
  }
  return max > 0 ? max : null;
}

export function replyWindow(lastCustomerTs, now = Date.now()) {
  if (!lastCustomerTs) return { status: 'unknown', remainingMs: 0 };
  const remainingMs = lastCustomerTs + WINDOW_24H_MS - now;
  return { status: remainingMs > 0 ? 'open' : 'expired', remainingMs: Math.max(0, remainingMs) };
}

export function fmtRemaining(ms) {
  if (ms <= 0) return '0p';
  const totalMin = Math.floor(ms / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}g ${m}p` : `${m}p`;
}
