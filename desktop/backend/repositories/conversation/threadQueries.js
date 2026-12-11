const { isInvalidContactName, cleanContactName, cleanMessageText, isSystemOrMetadataText } = require('../../utils/textFilter');
const { isKnownPageSystemNotice } = require('../../utils/pageSystemNotice');
const { isBlacklistedThreadId } = require('../../utils/threadGuard');
const { normalizePreviewText } = require('../../utils/unreadGuard');
const { shared } = require('./bubbleFamilyGuard');
const { getDefaultDb } = shared;

function cleanRequestBannerPrefix(text, contactName = '') {
  let cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  const strippedBanner = cleaned.replace(/^(?:(?:\d+\s+)?(?:new\s+)?message\s+requests?|tin\s+nhắn\s+(?:đang\s+)?chờ(?:\s+mới)?|yêu\s+cầu\s+tin\s+nhắn(?:\s+mới)?)\s*[·•:\-]?\s*/iu, '').trim();
  if (strippedBanner !== cleaned) {
    cleaned = strippedBanner;
    const cleanName = String(contactName || '').replace(/\s+/g, ' ').trim();
    if (cleanName && cleaned.startsWith(cleanName) && cleaned.length > cleanName.length) {
      cleaned = cleaned.slice(cleanName.length).replace(/^[\s·•:\-]+/, '').trim();
    }
  }
  return cleaned;
}

function isNonRequestFriendOrCallNotice(text, contactName = '') {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  const n = String(contactName || '').replace(/\s+/g, ' ').trim();
  if (/^(?:Meta Business Support|Meta AI|Meta Business Agent|Facebook|Messenger)$/i.test(n)) return true;
  if (!raw) return false;
  let t = cleanRequestBannerPrefix(raw, n) || raw;
  if (n && t.startsWith(n) && t.length > n.length) {
    const afterName = t.slice(n.length).trim();
    if (/^(?:Bạn|Tôi|You)\s*:/iu.test(afterName)) return true;
  }
  return /^(?:you(?:'re| are) now friends with|các bạn hiện là bạn bè|bạn và .+ đã trở thành bạn bè|.+ đã kết nối trên messenger|.+ connected on messenger)/iu.test(t)
    || /(?:missed a (?:video |audio |voice )?call|missed call|bỏ lỡ cuộc gọi|cuộc gọi nhỡ|cuộc gọi (?:thoại|video|đi|đến)|called you|đã gọi cho bạn|audio call|video call|video chat)/iu.test(t)
    || /(?:^|[^\p{L}])(?:Bạn|Tôi|You)\s*:/iu.test(t)
    || /(?:^|[^\p{L}])(?:Bạn đã (?:gửi|chia sẻ|thu hồi|trả lời|gọi)|You (?:sent|shared|unsent|replied|called))/iu.test(t)
    || /(?:to your message|về tin nhắn của bạn|tin nhắn của bạn|replied to you|đã trả lời bạn)/iu.test(t)
    || /^(?:Draft|Bản nháp)\s*:/iu.test(t)
    || /^this is the official chat with meta\b/iu.test(t);
}

function isEmptyUnavailablePreview(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t || /^chưa có tin nhắn$/iu.test(t)) return true;
  return /^(?:message unavailable|tin nhắn không khả dụng|this message is unavailable|end-to-end encrypted|được mã hóa đầu cuối)/iu.test(t);
}

function sanitizeInboxThreadUrl(rawUrl, fallbackId = '') {
  if (!rawUrl || typeof rawUrl !== 'string') return rawUrl || null;
  if (/\/messages\/(?:(?:e2ee\/)?(?:requests|spam)|(?:requests|spam)\/e2ee)(?:\/|\?)/i.test(rawUrl)) {
    const cleanId = String(fallbackId || '').includes(':') ? String(fallbackId).split(':').pop() : String(fallbackId || '');
    return cleanId ? `https://www.facebook.com/messages/t/${encodeURIComponent(cleanId)}/` : rawUrl.replace(/\/messages\/(?:e2ee\/)?(?:requests(?:\/spam)?|spam)\/(?:e2ee\/)?t\//i, '/messages/t/');
  }
  return rawUrl;
}

function createThreadQueryMethods(ConversationRepository) {
  return {
    upsertThread(threadData, database = getDefaultDb()) {
    const { id, account_id, thread_url, contact_name, last_message, is_unread, source_id, inbox_folder } = threadData;
    const external_thread_id = String(threadData.external_thread_id || threadData.thread_id || id);
    const bareExternalId = external_thread_id.includes(':') ? external_thread_id.split(':').pop() : external_thread_id;
    let preferredId = String(id || external_thread_id);
    if (isBlacklistedThreadId(preferredId) || isBlacklistedThreadId(external_thread_id)) {
      return null;
    }
    const cleanIncomingName = isInvalidContactName(contact_name)
      ? cleanContactName(contact_name, null, last_message)
      : cleanContactName(contact_name, null, last_message);
    const normalizedInboxFolder = ['INBOX', 'MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(String(inbox_folder || '').trim())
      ? String(inbox_folder).trim()
      : null;
    const inboxFolderVerified = threadData.inbox_folder_verified === true ? 1 : 0;

    const isPageSource = Boolean(source_id && String(source_id).startsWith('src_page_'));
    const pageId = isPageSource ? String(source_id).slice('src_page_'.length) : (threadData.page_id ? String(threadData.page_id) : null);
    if (pageId && !preferredId.startsWith('page:')) {
      // Bare-first policy: page threads keep the bare id (the extension DOM can
      // only speak bare ids). Mint a namespaced id ONLY when the bare
      // conversation is already bound to a DIFFERENT src_* owner - another page
      // or the personal inbox - i.e. a real cross-conversation collision.
      const boundElsewhere = account_id ? database.prepare(`
        SELECT id FROM threads
        WHERE account_id = ? AND (id = ? OR COALESCE(external_thread_id, id) = ?)
          AND source_id IS NOT NULL AND source_id != ?
        LIMIT 1
      `).get(account_id, preferredId, bareExternalId, source_id || '') : null;
      if (boundElsewhere) {
        preferredId = `page:${pageId}:${bareExternalId}`;
      }
      // else: keep the bare id - an existing unbound row is adopted downstream
      // (the UPDATE path binds source_id onto it) instead of minting a
      // namespaced duplicate.
    }

    let existing = null;
    if (source_id && external_thread_id) {
      existing = database.prepare(`
        SELECT id, contact_name, source_id, account_id FROM threads
        WHERE source_id = ? AND (COALESCE(external_thread_id, id) = ? OR id = ? OR COALESCE(external_thread_id, id) = ?)
      `).get(source_id, external_thread_id, preferredId, bareExternalId);
    }
    if (!existing && account_id && external_thread_id && !source_id) {
      existing = database.prepare(`
        SELECT id, contact_name, source_id, account_id FROM threads
        WHERE account_id = ? AND source_id IS NULL AND (COALESCE(external_thread_id, id) = ? OR id = ?)
      `).get(account_id, external_thread_id, preferredId);
    }
    if (!existing) {
      const idCollision = database.prepare('SELECT id, contact_name, account_id, source_id FROM threads WHERE id = ?').get(preferredId);
      if (idCollision && source_id && idCollision.source_id && String(idCollision.source_id) !== String(source_id)) {
        preferredId = `page:${pageId || 'col'}:${Date.now()}_${bareExternalId}`;
        existing = null;
      } else if (idCollision && account_id && String(idCollision.account_id) !== String(account_id)) {
        // Facebook participant/thread ids are global and can appear under
        // several connected accounts. Never reuse another account's CRM row.
        preferredId = preferredId.startsWith(`${account_id}:`)
          ? preferredId
          : `${account_id}:${external_thread_id}`;
        existing = database.prepare(
          'SELECT id, contact_name, account_id FROM threads WHERE id = ? AND account_id = ?'
        ).get(preferredId, account_id);
      } else {
        existing = idCollision;
      }
    }

    const hasExplicitRequestUrl = /\/messages\/(?:(?:e2ee\/)?(?:requests|spam)|(?:requests|spam)\/e2ee)(?:\/|\?)/i.test(String(thread_url || ''));
    const isCommentLeadInit = threadData.is_comment_lead === true;
    const effectiveLastMessage = hasExplicitRequestUrl
      ? (cleanRequestBannerPrefix(last_message, cleanIncomingName || contact_name) || last_message)
      : last_message;
    const isFriendOrCall = isNonRequestFriendOrCallNotice(effectiveLastMessage, cleanIncomingName || contact_name);
    const isUnavailable = isEmptyUnavailablePreview(effectiveLastMessage);
    const lookupThreadId = existing ? existing.id : preferredId;
    const hasStoredOutgoing = Boolean(
      lookupThreadId
      && database.prepare('SELECT 1 FROM messages WHERE thread_id = ? AND is_outgoing = 1 LIMIT 1').get(lookupThreadId)
    );
    let safeInboxFolder = (isPageSource || pageId) ? 'INBOX' : normalizedInboxFolder;
    let effectiveThreadUrl = thread_url || null;
    if (['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(safeInboxFolder)) {
      if (isFriendOrCall || hasStoredOutgoing || isPageSource || pageId) {
        safeInboxFolder = 'INBOX';
        effectiveThreadUrl = sanitizeInboxThreadUrl(effectiveThreadUrl, bareExternalId);
      } else if (hasExplicitRequestUrl && isUnavailable) {
        // Vỏ rỗng trên /messages/requests không có tin nhắn thật -> bỏ qua hoàn toàn để không rác tab Tin nhắn chờ
        if (!existing) return null;
        safeInboxFolder = null;
      } else if (!hasExplicitRequestUrl) {
        // Chỉ duy nhất luồng CommentLeads chủ động khởi tạo mới (is_comment_lead=true, chưa có hội thoại)
        // mới được giữ ở MESSAGE_REQUEST_POSSIBLE với URL /messages/t/<uid>; mọi luồng sync khác KHÔNG có
        // URL /requests/ hoặc /spam/ tuyệt đối không bao giờ được đẩy vào Tin nhắn chờ.
        if (!isCommentLeadInit || isUnavailable || existing) {
          safeInboxFolder = existing ? null : 'INBOX';
          effectiveThreadUrl = sanitizeInboxThreadUrl(effectiveThreadUrl, bareExternalId);
        }
      }
    } else if (safeInboxFolder === 'INBOX' || !safeInboxFolder) {
      if (hasStoredOutgoing || isFriendOrCall || isPageSource || pageId) {
        safeInboxFolder = 'INBOX';
      }
      effectiveThreadUrl = sanitizeInboxThreadUrl(effectiveThreadUrl, bareExternalId);
    }

    if (existing) {
      const existingRow = database.prepare('SELECT inbox_folder, thread_url FROM threads WHERE id = ?').get(existing.id);
      const existingFolder = existingRow?.inbox_folder || 'INBOX';
      const existingUrl = String(existingRow?.thread_url || '');
      const existingHasNormalInboxUrl = /\/messages\/(?:e2ee\/)?t\//i.test(existingUrl)
        && !/\/messages\/(?:(?:e2ee\/)?(?:requests|spam)|(?:requests|spam)\/e2ee)(?:\/|\?)/i.test(existingUrl);
      // Hội thoại đã nằm ở INBOX KHÔNG BAO GIỜ bị đẩy ngược sang Tin nhắn chờ.
      const allowMoveToRequest = false;

      const existingIsInvalid = isInvalidContactName(existing.contact_name);
      let targetName = existing.contact_name;
      if (cleanIncomingName && cleanIncomingName !== 'Khách hàng') {
        targetName = cleanIncomingName;
      } else if (existingIsInvalid || !existing.contact_name) {
        targetName = cleanIncomingName || 'Khách hàng';
      }

      database.prepare(`
        UPDATE threads
        SET external_thread_id = COALESCE(external_thread_id, ?),
            source_id = COALESCE(?, source_id),
            contact_name = ?,
            thread_url = COALESCE(?, thread_url),
            last_message = COALESCE(?, last_message),
            is_unread = COALESCE(?, is_unread),
            unread_manual = CASE WHEN ? = 0 AND COALESCE(unread_manual, 0) = 1 THEN 0 ELSE unread_manual END,
            inbox_folder = CASE
              WHEN COALESCE(inbox_folder, 'INBOX') = 'INBOX'
                AND ? IN ('MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE')
                AND ? = 0
              THEN 'INBOX'
              ELSE COALESCE(?, inbox_folder)
            END
        WHERE id = ?
      `).run(
          external_thread_id, 
          source_id || null, 
          targetName,
           (existingHasNormalInboxUrl && ['MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE'].includes(normalizedInboxFolder))
             ? existingUrl
             : (safeInboxFolder === 'INBOX' ? sanitizeInboxThreadUrl(effectiveThreadUrl || existingUrl, bareExternalId) : effectiveThreadUrl), 
          effectiveLastMessage, 
          is_unread === undefined ? null : (is_unread ? 1 : 0),
          is_unread === undefined ? null : (is_unread ? 1 : 0),
          safeInboxFolder,
          allowMoveToRequest ? 1 : 0,
          safeInboxFolder,
          existing.id
      );
      if (targetName && targetName !== 'Khách hàng') {
        try {
          database.prepare(`
            UPDATE contacts
            SET name = ?
            WHERE thread_id = ?
              AND (
                name IS NULL
                OR TRIM(name) = ''
                OR LOWER(TRIM(name)) IN ('khách hàng', 'customer', 'người dùng facebook', 'facebook user')
                OR name LIKE 'Khách hàng (%'
              )
          `).run(targetName, existing.id);
        } catch (_) {}
      }
      return this.getThread(existing.id, database);
    }

    if (Number.isFinite(Number(threadData.last_activity_ms)) && Number(threadData.last_activity_ms) > 0) {
      const actSql = new Date(Math.floor(Number(threadData.last_activity_ms) / 1000) * 1000).toISOString().slice(0, 19).replace('T', ' ');
      database.prepare(`
        INSERT INTO threads (id, external_thread_id, account_id, source_id, thread_url, contact_name, last_message, is_unread, inbox_folder, last_activity)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(preferredId, external_thread_id, account_id, source_id || null, effectiveThreadUrl, cleanIncomingName || 'Khách hàng', effectiveLastMessage, is_unread === undefined ? 1 : (is_unread ? 1 : 0), safeInboxFolder || 'INBOX', actSql);
    } else {
      database.prepare(`
        INSERT INTO threads (id, external_thread_id, account_id, source_id, thread_url, contact_name, last_message, is_unread, inbox_folder)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(preferredId, external_thread_id, account_id, source_id || null, effectiveThreadUrl, cleanIncomingName || 'Khách hàng', effectiveLastMessage, is_unread === undefined ? 1 : (is_unread ? 1 : 0), safeInboxFolder || 'INBOX');
    }
    if (cleanIncomingName && cleanIncomingName !== 'Khách hàng') {
      try {
        database.prepare(`
          UPDATE contacts
          SET name = ?
          WHERE thread_id = ?
            AND (
              name IS NULL
              OR TRIM(name) = ''
              OR LOWER(TRIM(name)) IN ('khách hàng', 'customer', 'người dùng facebook', 'facebook user')
              OR name LIKE 'Khách hàng (%'
            )
        `).run(cleanIncomingName, preferredId);
      } catch (_) {}
    }
    return this.getThread(preferredId, database);
  },

    promoteThreadToInbox(threadId, database = getDefaultDb(), io = null) {
    if (!threadId) return false;
    try {
      const raw = String(threadId).trim();
      const row = database.prepare(`
        SELECT id, external_thread_id, account_id, inbox_folder, thread_url
        FROM threads
        WHERE id = ? OR external_thread_id = ? OR id LIKE '%:' || ?
        ORDER BY CASE WHEN id = ? THEN 0 ELSE 1 END
        LIMIT 1
      `).get(raw, raw, raw, raw);
      if (!row || !['MESSAGE_REQUEST_POSSIBLE', 'MESSAGE_REQUEST_SPAM'].includes(String(row.inbox_folder || ''))) {
        return false;
      }
      const bareId = String(row.external_thread_id || row.id || '').split(':').pop();
      const cleanUrl = sanitizeInboxThreadUrl(row.thread_url, bareId)
        || (bareId ? `https://www.facebook.com/messages/t/${encodeURIComponent(bareId)}/` : null);
      database.prepare("UPDATE threads SET inbox_folder = 'INBOX', thread_url = COALESCE(?, thread_url) WHERE id = ?")
        .run(cleanUrl, row.id);
      if (io && typeof io.emit === 'function') {
        io.emit('THREAD_INBOX_FOLDER_CHANGED', { thread_id: String(row.id), inbox_folder: 'INBOX' });
        io.emit('MESSAGE_REQUEST_REMOVED', { thread_id: String(row.id) });
        io.emit('THREAD_LIST_UPDATED', { thread_id: String(row.id), account_id: row.account_id || null });
      }
      return true;
    } catch (_) {
      return false;
    }
  },

    getThread(id, database = getDefaultDb()) {
    return database.prepare('SELECT * FROM threads WHERE id = ?').get(id);
  },

    getThreadSource(threadId, database = getDefaultDb()) {
    const row = database.prepare(`
      SELECT s.source_type AS sourceType, s.external_id AS pageId
      FROM threads t
      LEFT JOIN inbox_sources s ON s.id = t.source_id
      WHERE t.id = ?
    `).get(threadId);
    if (!row || !row.sourceType) return { sourceType: null, pageId: null };
    return row;
  },

    touchThread(threadId, lastMessage, database = getDefaultDb()) {
    const cleanMessage = (typeof lastMessage === 'string' && lastMessage.trim()) ? lastMessage.trim() : null;
    database.prepare('UPDATE threads SET last_message = COALESCE(?, last_message), last_activity = CURRENT_TIMESTAMP WHERE id = ?').run(cleanMessage, threadId);
  },

    attachRealActivity(rows, database = getDefaultDb()) {
    if (!Array.isArray(rows) || !rows.length) return rows;
    const ids = [...new Set(rows.map((row) => String(row?.id || '')).filter(Boolean))];
    if (!ids.length) return rows;
    const capMs = Date.now() + 60000;
    const maxByThread = new Map(database.prepare(`
      SELECT thread_id, MAX(timestamp_ms) AS max_ts
      FROM messages
      WHERE timestamp_ms > 0 AND timestamp_ms <= ${capMs} AND thread_id IN (${ids.map(() => '?').join(',')})
      GROUP BY thread_id
    `).all(...ids).map((r) => [String(r.thread_id), Number(r.max_ts)]));
    for (const row of rows) {
      const maxTs = maxByThread.get(String(row?.id || '')) || 0;
      const rawAct = String(row?.last_activity || '').trim();
      let storedActMs = 0;
      if (rawAct) {
        const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(rawAct)
          ? `${rawAct.replace(' ', 'T')}Z`
          : rawAct;
        const parsed = Date.parse(iso);
        if (Number.isFinite(parsed) && parsed > 0 && parsed <= capMs) storedActMs = parsed;
      }
      const bestTs = (Number(row?.is_unread || 0) === 0 && Number(row?.unread_manual || 0) !== 1 && maxTs > 0 && storedActMs - maxTs > 300000)
        ? maxTs
        : Math.max(maxTs, storedActMs);
      if (!bestTs) continue;
      row.last_msg_ts = bestTs;
      row.last_activity = new Date(bestTs).toISOString();
    }
    return rows;
  },

    touchThreadFromHistory(threadId, lastMessage, observedTimestampMs, database = getDefaultDb()) {
    const timestampMs = Number(observedTimestampMs || 0);
    if (!Number.isFinite(timestampMs) || timestampMs <= 0) return false;
    const cleanMessage = (typeof lastMessage === 'string' && lastMessage.trim()) ? lastMessage.trim() : null;
    const thread = database.prepare('SELECT last_activity FROM threads WHERE id = ?').get(threadId);
    if (!thread) return false;
    const currentTimestampMs = Date.parse(thread.last_activity || '') || 0;
    if (currentTimestampMs >= timestampMs) return false;
    database.prepare('UPDATE threads SET last_message = COALESCE(?, last_message), last_activity = ? WHERE id = ?')
      .run(cleanMessage, new Date(timestampMs).toISOString(), threadId);
    return true;
  },

    alignThreadActivity(threadId, lastMessage, observedTimestampMs, database = getDefaultDb()) {
    const rawMs = Number(observedTimestampMs || 0);
    if (!Number.isFinite(rawMs) || rawMs <= 0) return false;
    const cleanMessage = (typeof lastMessage === 'string' && lastMessage.trim()) ? lastMessage.trim() : null;
    // last_activity lưu precision GIÂY (định dạng CURRENT_TIMESTAMP) — làm tròn
    // ts quan sát về giây để so sánh khớp, tránh re-write lặp mỗi chu kỳ poll.
    const timestampMs = Math.floor(rawMs / 1000) * 1000;
    const thread = database.prepare('SELECT last_activity, last_message FROM threads WHERE id = ?').get(threadId);
    if (!thread) return false;
    const currentText = String(thread.last_activity || '');
    let currentTimestampMs = 0;
    if (currentText) {
      // 'YYYY-MM-DD HH:MM:SS' của SQLite CURRENT_TIMESTAMP là UTC; Date.parse
      // thiếu 'Z' sẽ hiểu nhầm thành giờ máy (UTC+7) lệch 7 tiếng.
      currentTimestampMs = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(currentText)
        ? (Date.parse(currentText + 'Z') || 0)
        : (Date.parse(currentText) || 0);
    }
    const timeNeedsUpdate = timestampMs > currentTimestampMs || currentTimestampMs - timestampMs > 5 * 60 * 1000;
    const previewNeedsUpdate = Boolean(cleanMessage && timestampMs >= currentTimestampMs && String(thread.last_message || '') !== cleanMessage);
    if (timeNeedsUpdate || previewNeedsUpdate) {
      const nextActivity = timeNeedsUpdate
        ? new Date(timestampMs).toISOString().slice(0, 19).replace('T', ' ')
        : thread.last_activity;
      database.prepare('UPDATE threads SET last_message = COALESCE(?, last_message), last_activity = ? WHERE id = ?')
        .run(cleanMessage, nextActivity, threadId);
      return true;
    }
    return false;
  },

    setContactAvatarIfMissing(threadId, contactName, avatarUrl, database = getDefaultDb()) {
    if (!avatarUrl) return { updated: false };
    const existing = database.prepare('SELECT avatar_url FROM contacts WHERE thread_id = ?').get(threadId);
    if (existing && existing.avatar_url) return { updated: false };
    database.prepare(`
      INSERT INTO contacts (thread_id, name, avatar_url)
      VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
        avatar_url = COALESCE(contacts.avatar_url, excluded.avatar_url)
    `).run(threadId, contactName || 'Khách hàng', avatarUrl);
    return { updated: true };
  },

    getMessageTimestamps(threadId, database = getDefaultDb()) {
    return database.prepare(`
      SELECT fb_message_id, timestamp_ms FROM messages
      WHERE thread_id = ? AND fb_message_id IS NOT NULL AND fb_message_id NOT LIKE 'history_%'
      ORDER BY timestamp_ms ASC, created_at ASC, id ASC
    `).all(threadId);
  },

    getMessages(threadId, limit = 50, offset = 0, database = getDefaultDb()) {
    return database.prepare(`
      SELECT * FROM messages
      WHERE thread_id = ?
      ORDER BY COALESCE(sequence_order, id) DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(threadId, limit, offset).reverse();
  },

    getGroupMemberNameSet(threadId, database = getDefaultDb()) {
    if (!threadId) return null;
    try {
      const rows = database.prepare('SELECT name FROM group_members WHERE thread_id = ?').all(String(threadId));
      if (!rows || !rows.length) return null;
      const names = new Set();
      for (const row of rows) {
        const name = String(row.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (name) names.add(name);
      }
      return names.size ? names : null;
    } catch (_) {
      return null;
    }
  },

    stripGroupEditMarker(content) {
    return String(content || '')
      .replace(/\s+/g, ' ').trim()
      .replace(/\s*[·•]\s*(?:đã chỉnh sửa|edited)\s*$/i, '')
      .replace(/\s*[·•]\s*$/, '')
      .trim();
  },

    isGroupSenderNameLabelRow({
    content, memberName, isOutgoing, mediaType, mediaUrl,
    clientMessageId, sentByAgent, memberNames
  }) {
    if (!memberNames || !memberNames.size) return false;
    if (mediaUrl || (mediaType && mediaType !== 'text')) return false;
    if (clientMessageId || sentByAgent) return false;
    if (!isOutgoing && String(memberName || '').trim() !== '') return false;
    const base = ConversationRepository.stripGroupEditMarker(content);
    if (!base) return false;
    const baseLower = base.toLowerCase();
    if (!isOutgoing) return memberNames.has(baseLower);
    // Chiều ĐI: nhãn tên chính mình (tên account có thể nằm trong danh sách
    // thành viên) hoặc "Tôi"/"Bạn" — tin mình gõ tay trùng tên thành viên khác
    // vẫn qua; không có client_message_id ở đây vì đã bị loại ở trên.
    return memberNames.has(baseLower) || ['tôi', 'bạn', 'you', 'me'].includes(baseLower);
  },

    findBubbleFamilyBaseRow(threadId, familyId, database = getDefaultDb()) {
    if (!threadId || !familyId || String(familyId).length < 12) return null;
    return database.prepare(`
      SELECT id, fb_message_id FROM messages
      WHERE thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE '%.' || ?)
      LIMIT 1
    `).get(threadId, familyId, familyId) || null;
  }
  };
}

module.exports = { createThreadQueryMethods };
