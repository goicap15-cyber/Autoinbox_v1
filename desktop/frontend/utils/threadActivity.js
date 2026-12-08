const SQLITE_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/;

// SQLite CURRENT_TIMESTAMP is UTC even though it is stored without a timezone.
// Browsers otherwise interpret this shape as local time, which moves a freshly
// active thread backwards and breaks sidebar ordering.
export function normalizeThreadTimestamp(value) {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  return SQLITE_UTC_TIMESTAMP.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}Z`
    : trimmed;
}

export function threadActivityTime(thread) {
  // Server gắn last_msg_ts = timestamp của tin nhắn THẬT mới nhất. last_activity
  // bị sync/seen/mở hội thoại bump mà không có tin mới nên không đáng tin để xếp.
  const messageTs = Number(thread?.last_msg_ts);
  if (Number.isFinite(messageTs) && messageTs > 0 && messageTs <= Date.now() + 60000) return messageTs;
  const value = thread?.last_activity || thread?.updated_at || thread?.created_at || 0;
  const numeric = Number(value);
  if (typeof value !== 'string' && Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(normalizeThreadTimestamp(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function hasRealThreadMessage(thread) {
  if (Number(thread?.last_msg_ts) > 0) return true;
  const preview = String(thread?.last_message || '').trim();
  if (!preview) return false;
  if (/^(?:chưa có tin nhắn|no messages yet)$/i.test(preview)) return false;
  if (/tin nhắn và cuộc gọi được bảo mật bằng tính năng mã hóa đầu cuối/i.test(preview)) return false;
  if (/^messages and calls are (?:secured with )?end-to-end encrypt/i.test(preview)) return false;
  if (/^this is the official chat with meta business support/i.test(preview)) return false;
  if (/^(?:các bạn hiện đã (?:được kết nối trên messenger|là bạn bè)|bạn và .+ hiện đã là bạn bè|you(?:'re| are) now (?:connected on messenger|friends with .+))\.?$/i.test(preview)) return false;
  return true;
}

export function canonicalThreadIdentityKey(thread) {
  const idStr = String(thread?.id ?? '').trim();
  if (!idStr) return '';
  if (thread?.source_id) return `src:${String(thread.source_id)}:${idStr}`;
  if (thread?.account_id) return `acc:${String(thread.account_id)}:${idStr}`;
  const rawKey = String(thread?.thread_key || '').trim();
  if (rawKey && rawKey.endsWith(`:${idStr}`)) return `acc:${rawKey}`;
  return `id:${idStr}`;
}

function isEmptyPreviewValue(value) {
  const s = String(value || '').trim();
  return !s || /^(?:chưa có tin nhắn|no messages yet)$/i.test(s);
}

function mergeDuplicateThreadPair(primary, secondary) {
  const primaryTs = Math.max(Number(primary?.last_msg_ts) || 0, 0);
  const secondaryTs = Math.max(Number(secondary?.last_msg_ts) || 0, 0);
  const primaryAct = threadActivityTime(primary);
  const secondaryAct = threadActivityTime(secondary);
  const newer = (secondaryTs > primaryTs || (secondaryTs === primaryTs && secondaryAct > primaryAct))
    ? secondary
    : primary;
  const older = newer === primary ? secondary : primary;
  const bestLastMsg = !isEmptyPreviewValue(newer?.last_message)
    ? newer.last_message
    : (!isEmptyPreviewValue(older?.last_message) ? older.last_message : (newer?.last_message ?? older?.last_message ?? null));
  const mergedAcc = newer?.account_id || older?.account_id;
  const mergedId = String(newer?.id ?? older?.id ?? '');
  return {
    ...older,
    ...newer,
    id: mergedId,
    account_id: mergedAcc ?? newer?.account_id ?? older?.account_id,
    source_id: newer?.source_id ?? older?.source_id,
    thread_key: mergedAcc ? `${mergedAcc}:${mergedId}` : (newer?.thread_key || older?.thread_key || mergedId),
    contact_name: (newer?.contact_name && newer.contact_name !== 'Khách hàng') ? newer.contact_name : (older?.contact_name || newer?.contact_name),
    avatar_url: newer?.avatar_url || older?.avatar_url || null,
    phone: newer?.phone || older?.phone || null,
    status_id: newer?.status_id ?? older?.status_id ?? null,
    status_name: newer?.status_name ?? older?.status_name ?? null,
    status_color: newer?.status_color ?? older?.status_color ?? null,
    last_message: bestLastMsg,
    last_msg_ts: Math.max(primaryTs, secondaryTs) || newer?.last_msg_ts || older?.last_msg_ts,
    last_activity: secondaryAct > primaryAct ? secondary.last_activity : primary.last_activity,
  };
}

export function dedupeThreadsByIdentity(threads = []) {
  if (!Array.isArray(threads) || threads.length <= 1) return Array.isArray(threads) ? threads : [];
  const result = [];
  const indexByFullKey = new Map();
  const indexByBareId = new Map();

  for (const thread of threads) {
    if (!thread || thread.id == null) continue;
    const idStr = String(thread.id).trim();
    if (!idStr) continue;
    const fullKey = canonicalThreadIdentityKey(thread);
    let existingIdx = fullKey ? indexByFullKey.get(fullKey) : undefined;

    if (existingIdx === undefined) {
      const bareMatches = indexByBareId.get(idStr);
      if (bareMatches && bareMatches.length > 0) {
        const incomingAcc = String(thread.account_id || '').trim();
        const incomingSrc = String(thread.source_id || '').trim();
        existingIdx = bareMatches.find((idx) => {
          const cand = result[idx];
          const candAcc = String(cand?.account_id || '').trim();
          const candSrc = String(cand?.source_id || '').trim();
          if (incomingSrc && candSrc) return incomingSrc === candSrc;
          if (!incomingAcc || !candAcc) return true;
          return incomingAcc === candAcc;
        });
      }
    }

    if (existingIdx !== undefined) {
      const merged = mergeDuplicateThreadPair(result[existingIdx], thread);
      result[existingIdx] = merged;
      const mergedKey = canonicalThreadIdentityKey(merged);
      if (mergedKey) indexByFullKey.set(mergedKey, existingIdx);
    } else {
      const newIdx = result.length;
      result.push(thread);
      if (fullKey) indexByFullKey.set(fullKey, newIdx);
      const list = indexByBareId.get(idStr) || [];
      list.push(newIdx);
      indexByBareId.set(idStr, list);
    }
  }
  return result;
}

// "Mới trong ngày": last_activity từ 00:00 giờ máy hôm nay — quy tắc
// hiển thị chip/tab "Chưa xử lý" (backfill lịch sử không làm ngập hội thoại cũ).
export function isThreadActiveToday(thread) {
  const t = threadActivityTime(thread);
  if (!t) return false;
  const d = new Date(t);
  const now = new Date();
  return d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
}

// Hội thoại được ghim luôn đứng trên cùng.
function isThreadPinned(thread) {
  return Number(thread?.pinned) === 1;
}

// Thời điểm ghim — nhóm ghim xếp theo nó (mới ghim lên đầu) thay vì theo tin
// nhắn, nên hội thoại ghim KHÔNG trôi xuống khi activity thay đổi; chỉ tụt
// xuống nhóm thường khi bỏ ghim. Thiếu pinned_at (thread cũ) => 0, xuống cuối
// nhóm ghim khớp với server ('9999' DESC).
function threadPinnedTime(thread) {
  const parsed = Date.parse(normalizeThreadTimestamp(thread?.pinned_at));
  return Number.isFinite(parsed) ? parsed : 0;
}

// Hội thoại CHƯA ĐỌC (khách nhắn chưa xem) đẩy lên nhóm đầu - trên mọi hội
// thoại đã đọc; riêng nhóm chưa đọc xếp theo hoạt động gần nhất
// (reproduce 2026-10-07: khách nhắn vào hội thoại cũ bị chìm dưới đống
// hội thoại đang hoạt động vì chỉ sort theo last_activity).
// Gate "hôm nay": cờ is_unread là ảnh chấm xanh FB — không tự tắt khi CRM
// trả lời bằng API nên hội thoại cũ vẫn bị sync hâm cờ; chỉ coi là chưa đọc
// khi hội thoại thực sự hoạt động hôm nay (2026-10-21).
function isThreadUnread(thread) {
  if (Number(thread?.unread_manual) === 1) return true;
  return Number(thread?.is_unread) === 1 && hasRealThreadMessage(thread) && isThreadActiveToday(thread);
}

function hasThreadMessages(thread) {
  return Number(thread?.last_msg_ts) > 0;
}

// Ghim -> có tin nhắn trong DB -> chưa đọc -> hoạt động gần nhất.
export function sortThreadsByActivity(threads = []) {
  return dedupeThreadsByIdentity(threads)
    .map((thread, index) => ({ thread, index }))
    .sort((left, right) => {
      const leftPinned = isThreadPinned(left.thread);
      const rightPinned = isThreadPinned(right.thread);
      if (leftPinned !== rightPinned) return leftPinned ? -1 : 1;
      if (leftPinned && rightPinned) {
        const pinnedDelta = threadPinnedTime(right.thread) - threadPinnedTime(left.thread);
        if (pinnedDelta !== 0) return pinnedDelta;
        return left.index - right.index;
      }
      const leftHasMsg = hasThreadMessages(left.thread);
      const rightHasMsg = hasThreadMessages(right.thread);
      if (leftHasMsg !== rightHasMsg) return leftHasMsg ? -1 : 1;
      if (leftHasMsg && rightHasMsg) {
        const unreadDelta = (isThreadUnread(right.thread) ? 1 : 0) - (isThreadUnread(left.thread) ? 1 : 0);
        if (unreadDelta !== 0) return unreadDelta;
      }
      const delta = threadActivityTime(right.thread) - threadActivityTime(left.thread);
      return delta || left.index - right.index;
    })
    .map(({ thread }) => thread);
}
