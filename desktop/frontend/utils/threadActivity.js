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
  const capMs = Date.now() + 60000;
  const rawMsgTs = Number(thread?.last_msg_ts);
  const validMsgTs = (Number.isFinite(rawMsgTs) && rawMsgTs > 0 && rawMsgTs <= capMs) ? rawMsgTs : 0;

  const value = thread?.last_activity || thread?.updated_at || thread?.created_at || 0;
  const numeric = Number(value);
  let validActivityTs = 0;
  if (typeof value !== 'string' && Number.isFinite(numeric) && numeric > 0 && numeric <= capMs) {
    validActivityTs = numeric;
  } else if (value) {
    const parsed = Date.parse(normalizeThreadTimestamp(value));
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= capMs) {
      validActivityTs = parsed;
    }
  }
  return Math.max(validMsgTs, validActivityTs);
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

// Sắp xếp chuẩn 100% như Facebook Messenger:
//   1. Hội thoại được ghim đứng trên cùng (theo thời điểm ghim mới nhất).
//   2. Hội thoại có nội dung tin nhắn thật đứng trên các vỏ hội thoại rỗng chưa có tin.
//   3. Sắp xếp THUẦN THEO THỜI GIAN TIN MỚI NHẤT (mới nhất đứng đầu #1), bất kể đã đọc
//      hay chưa đọc, tin khách gửi đến hay mình vừa trả lời — không ghim kẹt hội thoại
//      chưa đọc của ngày cũ đè lên tin nhắn mới vừa tới.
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
      const leftHasMsg = hasRealThreadMessage(left.thread);
      const rightHasMsg = hasRealThreadMessage(right.thread);
      if (leftHasMsg !== rightHasMsg) return leftHasMsg ? -1 : 1;
      const delta = threadActivityTime(right.thread) - threadActivityTime(left.thread);
      return delta || left.index - right.index;
    })
    .map(({ thread }) => thread);
}
