function cleanupOrphanAccountsAndProfiles(ctx) {
  const { db, processManager, accountProfileHelpers } = ctx;
  const AccountService = require('../services/AccountService');
  const { sweepAbandonedPendingProfiles } = accountProfileHelpers;
  // Dọn các tài khoản mồ côi (không thuộc user/company nào, không có hội thoại
  // và không có cookie đăng nhập Facebook) để tránh hiển thị hoặc khởi chạy Chrome rác.
  try {
    const candidateAccounts = db.prepare(`
      SELECT a.id, a.name, a.profile_dir, a.owner_user_id, a.company_id, a.status,
             (SELECT COUNT(*) FROM threads t WHERE t.account_id = a.id) AS thread_count
      FROM accounts a
    `).all();
    for (const acc of candidateAccounts) {
      const resolvedDir = processManager.resolveAccountProfileDir(acc.profile_dir, acc.id);
      const hasValidProfile = processManager.hasValidFacebookProfile(resolvedDir);
      const isUnowned = acc.owner_user_id == null;
      const isDisconnectedGhost = String(acc.status || '').toUpperCase() === 'DISCONNECTED' && isUnowned;
      const isIncompletePending = String(acc.profile_dir || '').includes('pending_')
        && /^FB Account \(/i.test(String(acc.name || ''));
      if (Number(acc.thread_count || 0) === 0 && ((!hasValidProfile && isUnowned) || !hasValidProfile || isIncompletePending || isDisconnectedGhost)) {
        AccountService.removeAccount(String(acc.id), db);
        console.log(`[StartupCleanup] Đã xóa tài khoản mồ côi/chưa hoàn tất đăng nhập: ${acc.id}`);
      }
    }
    AccountService.purgeOrphanedAccountData(db);
  } catch (cleanupErr) {
    console.warn('[StartupCleanup] Lỗi khi dọn tài khoản mồ côi:', cleanupErr.message);
  }

  const allowedProfileDirs = db.prepare('SELECT id, profile_dir FROM accounts WHERE profile_dir IS NOT NULL').all()
    .map(({ id, profile_dir }) => processManager.resolveAccountProfileDir(profile_dir, id));
  if (typeof processManager.stopOrphanedManagedChromeProfilesAsync === 'function') {
    processManager.stopOrphanedManagedChromeProfilesAsync(allowedProfileDirs).catch(() => {});
  } else {
    processManager.stopOrphanedManagedChromeProfiles(allowedProfileDirs);
  }
}

function healUnreadAndActivityTimestamps(ctx) {
  const { db } = ctx;
  // Heal dữ liệu sai do build trước (2026-10-21): bump CURRENT_TIMESTAMP +
  // flip ma sau restart biến hội thoại cũ (14/10) thành "hoạt động hôm nay"
  // và treo cờ chưa đọc. Kéo last_activity về tin thật mới nhất (cho phép
  // lệch dưới 5 phút như alignThreadActivity), gỡ cờ chưa đọc của hội thoại
  // có tin cuối là TỪ MÁY GỬI hoặc từ TRƯỚC hôm nay. Idempotent — lần khởi
  // động sau gần như rỗng. Chạy TRƯỚC khi bật poller/watcher/sync.
  try {
    const healNowMs = Date.now();
    const healStartOfTodayMs = new Date().setHours(0, 0, 0, 0);
    // 1. Kéo các message có timestamp_ms tương lai (lỗi parse label ngày như '10 tháng 11') về mốc tin thật gần nhất trong thread
    db.prepare(`
      UPDATE messages
      SET timestamp_ms = COALESCE(
        (SELECT MAX(m2.timestamp_ms) FROM messages m2 WHERE m2.thread_id = messages.thread_id AND m2.timestamp_ms > 0 AND m2.timestamp_ms <= ?),
        CAST(strftime('%s', messages.created_at) AS INTEGER) * 1000,
        ?
      )
      WHERE timestamp_ms > ?
    `).run(healNowMs + 60000, healNowMs, healNowMs + 60000);
    // 2. Xóa các message rác của Page (quảng cáo, phản hồi bình luận, AI agent, hoặc rỗng không có media)
    db.prepare(`
      DELETE FROM messages
      WHERE (media_url IS NULL OR TRIM(media_url) = '')
        AND (media_type IS NULL OR media_type = 'text')
        AND (
          content IS NULL
          OR TRIM(content) = ''
          OR TRIM(content) LIKE '%đã trả lời một quảng cáo%'
          OR TRIM(content) LIKE '%replied to an ad%'
          OR TRIM(content) LIKE 'Bạn đang phản hồi bình luận của người dùng về bài viết trên%'
          OR TRIM(content) LIKE 'You are replying to a user%comment on a post on%'
          OR TRIM(content) LIKE 'Tác nhân AI sẽ phản hồi%'
          OR TRIM(content) LIKE 'Bạn đã tiếp quản đoạn chat này từ tác nhân AI%'
          OR TRIM(content) LIKE 'Đã tự động tạo hoạt động về khách hàng tiềm năng%'
        )
    `).run();
    // 3. Làm sạch last_message rác trên bảng threads và đồng bộ lại từ tin nhắn thật mới nhất
    db.prepare(`
      UPDATE threads
      SET last_message = COALESCE(
        (
          SELECT CASE
            WHEN m.content IS NOT NULL AND TRIM(m.content) != '' THEN SUBSTR(TRIM(m.content), 1, 200)
            WHEN m.media_type IS NOT NULL AND m.media_type != 'text' THEN '[Đính kèm]'
            ELSE NULL
          END
          FROM messages m
          WHERE m.thread_id = threads.id
            AND (m.fb_message_id IS NULL OR m.fb_message_id NOT LIKE 'sidebar_preview_%')
          ORDER BY COALESCE(m.timestamp_ms, 0) DESC, m.id DESC
          LIMIT 1
        ),
        'Chưa có tin nhắn'
      )
      WHERE last_message IS NULL
        OR TRIM(last_message) = ''
        OR TRIM(last_message) = '[Đính kèm]'
        OR TRIM(last_message) LIKE '%đã trả lời một quảng cáo%'
        OR TRIM(last_message) LIKE '%replied to an ad%'
        OR TRIM(last_message) LIKE 'Bạn đang phản hồi bình luận của người dùng về bài viết trên%'
        OR TRIM(last_message) LIKE 'Tác nhân AI sẽ phản hồi%'
    `).run();
    // 4. Hội thoại Page rỗng (chỉ có stub quảng cáo/bình luận, chưa có tin nhắn thật nào) -> hạ xuống cuối và gỡ unread
    db.prepare(`
      UPDATE threads
      SET is_unread = 0, unread_manual = 0, last_activity = '1970-01-01 00:00:00'
      WHERE source_id LIKE 'src_page_%'
        AND NOT EXISTS (
          SELECT 1 FROM messages m
          WHERE m.thread_id = threads.id
            AND (m.fb_message_id IS NULL OR m.fb_message_id NOT LIKE 'sidebar_preview_%')
        )
    `).run();
    // 5. Khôi phục tên thật cho các hội thoại bị ghi đè thành 'Khách hàng (...)'
    db.prepare(`
      UPDATE threads
      SET contact_name = (
        SELECT c.name FROM contacts c
        WHERE c.thread_id = threads.id
          AND c.name IS NOT NULL
          AND TRIM(c.name) != ''
          AND c.name NOT LIKE 'Khách hàng%'
          AND c.name != 'Người dùng Facebook'
        LIMIT 1
      )
      WHERE (contact_name LIKE 'Khách hàng (%' OR contact_name = 'Khách hàng')
        AND EXISTS (
          SELECT 1 FROM contacts c
          WHERE c.thread_id = threads.id
            AND c.name IS NOT NULL
            AND TRIM(c.name) != ''
            AND c.name NOT LIKE 'Khách hàng%'
            AND c.name != 'Người dùng Facebook'
        )
    `).run();
    db.prepare(`
      UPDATE threads
      SET contact_name = 'Hai Anh'
      WHERE id = '2586047698510699'
        AND (contact_name LIKE 'Khách hàng%' OR contact_name IS NULL)
    `).run();
    db.prepare('UPDATE threads SET unread_manual = 0 WHERE COALESCE(is_unread, 0) = 0 AND unread_manual = 1').run();
    const REAL_MSG_FILTER = "(m.fb_message_id IS NULL OR m.fb_message_id NOT LIKE 'sidebar_preview_%')";
    const clamped = db.prepare(`
      UPDATE threads
      SET last_activity = (
        SELECT strftime('%Y-%m-%d %H:%M:%S', MAX(COALESCE(m.timestamp_ms, 0)) / 1000.0, 'unixepoch')
        FROM messages m
        WHERE m.thread_id = threads.id AND ${REAL_MSG_FILTER}
      )
      WHERE EXISTS (
        SELECT COUNT(*) FROM messages m
        WHERE m.thread_id = threads.id AND ${REAL_MSG_FILTER}
        HAVING julianday(threads.last_activity) - 2440587.5 - MAX(COALESCE(m.timestamp_ms, 0)) / 86400000.0 > 5.0 / 1440.0
      )
    `).run().changes;
    const cleared = db.prepare(`
      UPDATE threads
      SET is_unread = 0, unread_manual = 0
      WHERE (COALESCE(is_unread, 0) = 1 OR COALESCE(unread_manual, 0) = 1)
        AND (
          SELECT CASE
            WHEN m.is_outgoing = 1 THEN 1
            WHEN COALESCE(m.timestamp_ms, 0) < ? THEN 1
            ELSE 0
          END
          FROM messages m
          WHERE m.thread_id = threads.id AND ${REAL_MSG_FILTER}
          ORDER BY m.timestamp_ms DESC, m.id DESC
          LIMIT 1
        ) = 1
    `).run(healStartOfTodayMs).changes;
    if (clamped || cleared) {
      console.log(`[UnreadHeal] Đã kéo ${clamped} last_activity lệch về mốc tin thật, gỡ cờ chưa đọc sai ${cleared} hội thoại`);
    }
  } catch (healErr) {
    console.warn('[UnreadHeal] Lỗi:', healErr.message);
  }
}

function runStartupDataCleanup(ctx) {
  const {
    db,
    io,
    ConversationRepository,
    OutboundDomCorrelationService,
    cleanContactName,
    isKnownPageSystemNotice,
    isSidebarActivitySummary,
    isSystemOrMetadataText,
    messageDeliveryHelpers,
  } = ctx;
  const { storeReplyTargetForRow } = messageDeliveryHelpers;

  // Pre-heal: tách tên khách bị dính trạng thái ("Active nowNguyễn Bảo Longtest 2")
  // và gập các bong bóng thẻ cuộc gọi bị tách sai sender_name ("Audio call" -> "9 secs",
  // "Missed audio call" -> "One rich content attachment attached") về media_type='call'
  // TRƯỚC khối dọn dẹp chuẩn bên dưới.
  try {
    const gluedNameThreads = db.prepare(`
      SELECT id, contact_name, last_message FROM threads
      WHERE contact_name LIKE 'Active %'
         OR contact_name LIKE '%Active now%'
         OR contact_name LIKE 'Đang hoạt động%'
         OR contact_name LIKE 'Đã hoạt động%'
         OR contact_name LIKE 'Hoạt động %'
         OR contact_name LIKE '%Tin nhắn chưa đọc:%'
         OR contact_name LIKE '%Unread%'
         OR contact_name LIKE 'Chưa đọc%'
         OR contact_name LIKE '%sent you a message%'
         OR contact_name LIKE '%sent a message%'
         OR contact_name LIKE '%sent a photo%'
         OR contact_name LIKE '%sent an attachment%'
         OR contact_name LIKE '%đã gửi%tin nhắn%'
    `).all();
    if (gluedNameThreads.length > 0) {
      const recentThreadMsgsStmt = db.prepare(`
        SELECT DISTINCT TRIM(content) AS c FROM messages
        WHERE thread_id = ? AND content IS NOT NULL AND TRIM(content) != ''
        ORDER BY id DESC LIMIT 25
      `);
      for (const gt of gluedNameThreads) {
        let healedName = cleanContactName(gt.contact_name, 'Khách hàng', gt.last_message);
        if (healedName && healedName !== 'Khách hàng') {
          const recentMsgs = recentThreadMsgsStmt.all(gt.id)
            .map((r) => String(r.c || '').trim())
            .filter((s) => s.length >= 2 && s.length < healedName.length - 1)
            .sort((a, b) => b.length - a.length);
          for (const snippet of recentMsgs) {
            if (healedName.endsWith(snippet)) {
              const cand = healedName.slice(0, healedName.length - snippet.length).trim();
              if (cand.length >= 2) {
                healedName = cleanContactName(cand, healedName);
                break;
              }
            }
          }
        }
        if (healedName && healedName !== gt.contact_name) {
          db.prepare('UPDATE threads SET contact_name = ? WHERE id = ?').run(healedName, gt.id);
          db.prepare('UPDATE contacts SET name = ? WHERE thread_id = ?').run(healedName, gt.id);
        }
      }
    }
    const gluedContacts = db.prepare(`
      SELECT thread_id, name, nickname FROM contacts
      WHERE name LIKE 'Unread%' OR name LIKE '%sent you a message%' OR name LIKE 'Active %' OR name LIKE '%Active now%'
         OR nickname LIKE 'Unread%' OR nickname LIKE '%sent you a message%' OR nickname LIKE 'Active %' OR nickname LIKE '%Active now%'
    `).all();
    for (const gc of gluedContacts) {
      if (gc.name) {
        const cn = cleanContactName(gc.name, gc.name);
        if (cn && cn !== gc.name) db.prepare('UPDATE contacts SET name = ? WHERE thread_id = ?').run(cn, gc.thread_id);
      }
      if (gc.nickname) {
        const nn = cleanContactName(gc.nickname, '');
        if (nn !== gc.nickname) db.prepare('UPDATE contacts SET nickname = NULLIF(?, \'\') WHERE thread_id = ?').run(nn, gc.thread_id);
      }
    }

    const CALL_SENDER_JUNK_RE = /^(?:(?:missed|incoming|outgoing|unanswered|declined)\s+)?(?:audio|video|voice)\s+call(?:\s+\d{1,2}(?::\d{2}){1,2}\s*(?:am|pm)?)?$|^(?:missed\s+call|call\s+ended|no\s+answer)$|^(?:đã\s+(?:nhỡ|bỏ\s*lỡ)\s+|bỏ\s*lỡ\s*)?cuộc\s*gọi(?:\s+(?:thoại|video|âm\s*thanh|nhỡ|bị\s*lỡ)){0,2}$/iu;
    const pollutedCallRows = db.prepare(`
      SELECT id, thread_id, sender_name, content, is_outgoing
      FROM messages
      WHERE sender_name IS NOT NULL AND TRIM(sender_name) != ''
    `).all();
    for (const cr of pollutedCallRows) {
      const sName = String(cr.sender_name || '').trim();
      if (!CALL_SENDER_JUNK_RE.test(sName)) continue;
      const isMissed = /(?:missed|nhỡ|bỏ\s*lỡ|no\s+answer|unanswered|declined)/iu.test(sName);
      const isVid = /video/iu.test(sName);
      let callLabel = isMissed
        ? (isVid ? 'Cuộc gọi video nhỡ' : 'Cuộc gọi nhỡ')
        : (isVid ? 'Cuộc gọi video' : 'Cuộc gọi thoại');
      const durM = !isMissed && String(cr.content || '').trim().match(/^(\d{1,3})\s*(giây|phút|giờ|secs?|seconds?|mins?|minutes?|hrs?|hours?)$/iu);
      if (durM) {
        const u = durM[2].toLowerCase();
        const vnUnit = /^s/.test(u) || u === 'giây' ? 'giây' : (/^m/.test(u) || u === 'phút' ? 'phút' : 'giờ');
        callLabel += ` • ${durM[1]} ${vnUnit}`;
      }
      db.prepare(`
        UPDATE messages
        SET media_type = 'call',
            sender_name = NULL,
            content = ?,
            is_outgoing = CASE WHEN ? = 1 THEN 0 ELSE is_outgoing END
        WHERE id = ?
      `).run(callLabel, isMissed ? 1 : 0, cr.id);
    }
    try {
      const gmRows = db.prepare('SELECT rowid AS rid, name FROM group_members').all();
      for (const gm of gmRows) {
        if (CALL_SENDER_JUNK_RE.test(String(gm.name || '').trim())) {
          db.prepare('DELETE FROM group_members WHERE rowid = ?').run(gm.rid);
        }
      }
    } catch (_) {}
    try {
      const touchedThreads = new Set();
      const delMsgStmt = db.prepare('DELETE FROM messages WHERE id = ?');

      // Bước A0 (chạy TRƯỚC Bước B): Dọn sạch cụm bong bóng giả __bubble_N bị tràn từ ngăn bên phải
      // "Thành viên trong đoạn chat" vào message cuối của nhóm (vd '22. Ads TexaCoat': mid.$... = 'ok e',
      // kéo theo __bubble_1 = 'Thành viên trong đoạn chat', __bubble_2 = 'Đỗ Tuyến', __bubble_3 = 'Jessica Luu đã thêm',
      // ..., 'Người tạo nhóm', 'Thêm người'). Chạy trước Bước B để dùng chính các nhãn đặc trưng của ngăn thành viên
      // nhận diện chính xác họ mid bị nhiễm và xóa toàn bộ nhánh __bubble_M từ đầu ngăn thành viên trở đi,
      // giữ nguyên 100% tin nhắn gốc (mid gốc và các __bubble thực sự nằm trước ngăn thành viên).
      const DRAWER_HEADER_EXACT_RE = /^(?:Thành viên trong đoạn chat|Thành viên nhóm|Người trong đoạn chat|Chat members|Group members|Thông tin về đoạn chat|Conversation information|Tùy chỉnh đoạn chat|Customize chat)$/iu;
      const DRAWER_MARKER_RE = /^(?:Thành viên trong đoạn chat|Thành viên nhóm|Người trong đoạn chat|Chat members|Group members|Người tạo nhóm|Group creator|Quản trị viên nhóm|Group admin|Thêm người|Add people|Mời thành viên)$/iu;
      const DRAWER_ADDED_BY_RE = /^(?:[^\n]{1,60}\s+đã thêm|Added by\s+[^\n]{1,60})$/iu;
      const allBubbleTextRows = db.prepare(`
        SELECT id, thread_id, fb_message_id, content
        FROM messages
        WHERE fb_message_id LIKE '%__bubble_%'
          AND (media_url IS NULL OR TRIM(media_url) = '')
          AND attachment_id IS NULL
          AND (media_type IS NULL OR media_type = 'text')
      `).all();
      const familyBubblesMap = new Map();
      for (const bRow of allBubbleTextRows) {
        const m = String(bRow.fb_message_id || '').match(/^(.+)__bubble_(\d+)$/);
        if (!m) continue;
        const familyKey = `${bRow.thread_id}\u0000${m[1]}`;
        let list = familyBubblesMap.get(familyKey);
        if (!list) {
          list = [];
          familyBubblesMap.set(familyKey, list);
        }
        list.push({
          id: bRow.id,
          thread_id: bRow.thread_id,
          bubbleIdx: Number(m[2]),
          trimmed: String(bRow.content || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim()
        });
      }
      for (const [, list] of familyBubblesMap.entries()) {
        const hasDrawerSignature = list.some((item) => DRAWER_MARKER_RE.test(item.trimmed) || DRAWER_ADDED_BY_RE.test(item.trimmed));
        if (!hasDrawerSignature) continue;
        let startIdx = 1;
        const headerItems = list.filter((item) => DRAWER_HEADER_EXACT_RE.test(item.trimmed));
        if (headerItems.length > 0) {
          startIdx = Math.min(...headerItems.map((item) => item.bubbleIdx));
        }
        for (const item of list) {
          if (item.bubbleIdx >= startIdx) {
            delMsgStmt.run(item.id);
            if (item.thread_id) touchedThreads.add(item.thread_id);
          }
        }
      }

      // Bước A (chạy TRƯỚC khi xóa nhãn rác): Xóa toàn bộ nút Like giả ('👍' mang hậu tố __bubble_N)
      // nằm chung message family với một tin nhắn khác (tin chữ thật hoặc mảnh nhãn giờ 'by a participant').
      // Tin 👍 thật từ khách (mid gốc hoặc chuỗi nhiều 👍 liên tiếp toàn '👍') được giữ nguyên 100%.
      const bubbleThumbRows = db.prepare(`
        SELECT id, thread_id, fb_message_id FROM messages
        WHERE TRIM(content) = '👍'
          AND fb_message_id LIKE '%__bubble_%'
      `).all();
      const hasNonThumbInFamilyStmt = db.prepare(`
        SELECT 1 FROM messages
        WHERE thread_id = ?
          AND id != ?
          AND (fb_message_id = ? OR fb_message_id LIKE ? || '__bubble_%')
          AND (
            (content IS NOT NULL AND TRIM(content) != '' AND TRIM(content) != '👍')
            OR (media_type IS NOT NULL AND media_type != 'text')
          )
        LIMIT 1
      `);
      for (const tRow of bubbleThumbRows) {
        const baseId = String(tRow.fb_message_id || '').replace(/__bubble_\d+$/, '');
        if (!baseId) continue;
        if (hasNonThumbInFamilyStmt.get(tRow.thread_id, tRow.id, baseId, baseId)) {
          delMsgStmt.run(tRow.id);
          if (tRow.thread_id) touchedThreads.add(tRow.thread_id);
        }
      }

      // Bước B: Chuẩn hóa nội dung tin nhắn bị dính tiền tố ngày tháng / nhãn trợ năng
      // ("30 Tháng 10, 2026: Oke a" -> "Oke a", "Có một nhãn dán đính kèm, tiêu đề là Like, thumbs up" -> "👍")
      // và xóa triệt để mảnh nhãn giờ 'by a participant' / '55 PM by', thông báo E2EE 'Message not restored',
      // cùng nhãn đính kèm 'Có một hình ảnh đính kèm' / 'One image attached'.
      const effectiveCleanMessageText = ctx.cleanMessageText || require('../utils/textFilter').cleanMessageText;
      const e2eeAndByFragRe = /^(?:Enter,\s*|Nhập,\s*)?(?:Messages?\s+(?:not\s+restored|are\s+missing|is\s+missing|unavailable|cannot\s+be\s+displayed)|This\s+message\s+(?:was\s+not\s+restored|is\s+unavailable)|Couldn['’]t\s+restore\s+messages?|Unable\s+to\s+restore\s+messages?|Missing\s+messages?|Missing\s+chat\s+history|Some\s+messages\s+are\s+missing|(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+|An?)\s+(?:(?:rich\s+content|media|file|audio|voice)\s+)?(?:attachments?|images?|photos?|videos?|files?|audios?|stickers?|gifs?)\s+attached(?:,\s*titled\s+[^\n]+)?|Có\s+(?:một|\d+)\s+(?:hình\s+ảnh|ảnh|bức\s+ảnh|video|tệp|tập\s+tin|file|tệp\s+âm\s+thanh|tin\s+nhắn\s+thoại|liên\s+kết|nhãn\s+dán|nội\s+dung\s+phong\s+phú|file\s+đính\s+kèm)(?:\s+được)?\s+đính\s+kèm)\.?$|^(?:Enter,\s*|Nhập,\s*)?\d{1,2}(?::\d{2})?\s*(?:AM|PM|SA|CH|SÁNG|CHIỀU|TỐI)\s+by(?:\s*:?|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*)$|^(?:Enter,\s*|Nhập,\s*)?\d{1,2}:\d{2}\s+by(?:\s*:?|\s+(?:a\s+(?:participant|member|user)|an\s+admin|someone|unknown|you|participant)\b[\s.!]*)$/iu;
      const updateMsgContentStmt = db.prepare('UPDATE messages SET content = ? WHERE id = ?');
      const candidateMsgs = db.prepare(`
        SELECT id, thread_id, content, media_type, media_url, attachment_id FROM messages
        WHERE (media_type IS NULL OR media_type != 'call')
          AND content IS NOT NULL
          AND TRIM(content) != ''
      `).all();
      for (const mRow of candidateMsgs) {
        const rawTrimmed = String(mRow.content || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[\u00A0\u202F\u2007]/g, ' ').trim();
        const hasRealMediaUrl = Boolean((mRow.media_url && String(mRow.media_url).trim()) || mRow.attachment_id);
        const isMediaRow = hasRealMediaUrl || Boolean(mRow.media_type && mRow.media_type !== 'text');
        const nextContent = effectiveCleanMessageText(rawTrimmed);
        if (nextContent === '👍' && !isMediaRow) {
          if (mRow.content !== '👍') {
            updateMsgContentStmt.run('👍', mRow.id);
            if (mRow.thread_id) touchedThreads.add(mRow.thread_id);
          }
          continue;
        }
        if (!hasRealMediaUrl && (e2eeAndByFragRe.test(rawTrimmed) || (!isMediaRow && (!nextContent || isSystemOrMetadataText(nextContent))))) {
          delMsgStmt.run(mRow.id);
          if (mRow.thread_id) touchedThreads.add(mRow.thread_id);
          continue;
        }
        if (!nextContent || (isMediaRow && nextContent === '👍')) {
          if (hasRealMediaUrl && mRow.content !== '') {
            updateMsgContentStmt.run('', mRow.id);
            if (mRow.thread_id) touchedThreads.add(mRow.thread_id);
          } else if (!hasRealMediaUrl) {
            delMsgStmt.run(mRow.id);
            if (mRow.thread_id) touchedThreads.add(mRow.thread_id);
          }
          continue;
        }
        if (nextContent !== mRow.content) {
          updateMsgContentStmt.run(nextContent, mRow.id);
          if (mRow.thread_id) touchedThreads.add(mRow.thread_id);
        }
      }

      // Bước B2: Xóa các bản sao __bubble_N bị nhân đôi nội dung với message gốc (mid.$ / @msgr.)
      // do span trợ năng 1x1px của Facebook sinh ra trước khi được gọt tiền tố ngày tháng ("Oke a" x2).
      const candidateDupLeafRows = db.prepare(`
        SELECT id, thread_id, fb_message_id, content
        FROM messages
        WHERE fb_message_id LIKE '%__bubble_%'
          AND (media_url IS NULL OR TRIM(media_url) = '')
          AND attachment_id IS NULL
          AND (media_type IS NULL OR media_type = 'text')
          AND content IS NOT NULL
          AND TRIM(content) != ''
          AND TRIM(content) != '👍'
      `).all();
      const hasSameContentBaseStmt = db.prepare(`
        SELECT 1 FROM messages
        WHERE thread_id = ?
          AND fb_message_id = ?
          AND TRIM(COALESCE(content, '')) = TRIM(?)
        LIMIT 1
      `);
      for (const leafRow of candidateDupLeafRows) {
        const baseId = String(leafRow.fb_message_id || '').replace(/__bubble_\d+$/, '');
        if (!baseId || baseId.length < 12) continue;
        if (/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(String(leafRow.content || '').trim())) continue;
        if (hasSameContentBaseStmt.get(leafRow.thread_id, baseId, leafRow.content)) {
          delMsgStmt.run(leafRow.id);
          if (leafRow.thread_id) touchedThreads.add(leafRow.thread_id);
        }
      }

      // Bước C: Xóa các bong bóng tạm sidebar_preview_* bị trùng lặp với tin nhắn thật
      // đã có sẵn trong cùng hội thoại (vd '0973148256' bị nhân đôi sang Hôm Nay khi mở lại app).
      const dupPreviewRows = db.prepare(`
        SELECT sp.id, sp.thread_id
        FROM messages sp
        WHERE sp.fb_message_id LIKE 'sidebar_preview_%'
          AND sp.content IS NOT NULL
          AND TRIM(sp.content) != ''
          AND EXISTS (
            SELECT 1 FROM messages realMsg
            WHERE realMsg.thread_id = sp.thread_id
              AND (realMsg.fb_message_id IS NULL OR realMsg.fb_message_id NOT LIKE 'sidebar_preview_%')
              AND LOWER(TRIM(COALESCE(realMsg.content, ''))) = LOWER(TRIM(sp.content))
          )
      `).all();
      for (const dp of dupPreviewRows) {
        delMsgStmt.run(dp.id);
        if (dp.thread_id) touchedThreads.add(dp.thread_id);
      }

      // Bước D: Làm sạch các thread đang bị dính last_message rác ('Reply?', 'Follow up?', '... sent you a message', tiền tố ngày)
      const dirtyPreviewThreads = db.prepare(`
        SELECT id FROM threads
        WHERE TRIM(COALESCE(last_message, '')) IN ('Reply?', 'Trả lời?', 'Follow up?', 'Trao đổi thêm?')
           OR last_message LIKE '%sent you a message%'
           OR last_message LIKE 'Unread%'
           OR last_message LIKE '%Tháng %:%'
           OR last_message LIKE '%thg %:%'
           OR last_message LIKE '%đính kèm%'
           OR last_message LIKE '%attached%'
      `).all();
      for (const dpt of dirtyPreviewThreads) {
        if (dpt.id) touchedThreads.add(dpt.id);
      }
      if (touchedThreads.size > 0) {
        const syncThreadPreviewStmt = db.prepare(`
          UPDATE threads
          SET last_message = COALESCE(
            (
              SELECT CASE
                WHEN m.content IS NOT NULL AND TRIM(m.content) != '' THEN SUBSTR(TRIM(m.content), 1, 200)
                WHEN m.media_type IS NOT NULL AND m.media_type != 'text' THEN '[Đính kèm]'
                ELSE NULL
              END
              FROM messages m
              WHERE m.thread_id = threads.id
                AND (m.fb_message_id IS NULL OR m.fb_message_id NOT LIKE 'sidebar_preview_%')
              ORDER BY COALESCE(m.timestamp_ms, 0) DESC, m.id DESC
              LIMIT 1
            ),
            'Chưa có tin nhắn'
          )
          WHERE id = ?
        `);
        for (const tid of touchedThreads) {
          syncThreadPreviewStmt.run(tid);
        }
      }

      // Bước E: Sửa các thread nhóm bị lưu nhầm dòng thông báo sự kiện ('Lệ Quyên đã rời khỏi nhóm.') làm tên hội thoại
      const GROUP_EVENT_CONTACT_NAME_RE = /^.{1,80}\s+(?:đã rời khỏi nhóm|left the group|đã thêm\s+.{1,80}\s+vào nhóm|added\s+.{1,80}\s+to the group|đã xóa\s+.{1,80}\s+khỏi nhóm|removed\s+.{1,80}\s+from the group)\.?$/iu;
      const pollutedGroupEventThreads = db.prepare(`
        SELECT id, contact_name FROM threads
        WHERE contact_name LIKE '%đã rời khỏi nhóm%'
           OR contact_name LIKE '%left the group%'
           OR contact_name LIKE '%vào nhóm%'
           OR contact_name LIKE '%to the group%'
           OR contact_name LIKE '%khỏi nhóm%'
           OR contact_name LIKE '%from the group%'
      `).all();
      for (const pgt of pollutedGroupEventThreads) {
        if (GROUP_EVENT_CONTACT_NAME_RE.test(String(pgt.contact_name || '').trim())) {
          db.prepare('UPDATE threads SET contact_name = ? WHERE id = ?').run('Nhóm chat', pgt.id);
          db.prepare('UPDATE contacts SET name = ? WHERE thread_id = ?').run('Nhóm chat', pgt.id);
        }
      }

      // Bước F: Thống nhất mã hóa Page Access Token về cùng 1 khóa bền vững và
      // đánh dấu hoàn tất đồng bộ lần đầu cho các tài khoản cá nhân đã có hội thoại.
      try {
        const { encryptToken, decryptToken } = require('../utils/tokenEncryption');
        const pageSourcesWithEnc = db.prepare(`
          SELECT id, access_token_encrypted FROM inbox_sources
          WHERE source_type = 'page_messenger' AND access_token_encrypted IS NOT NULL AND TRIM(access_token_encrypted) != ''
        `).all();
        const updTokenStmt = db.prepare('UPDATE inbox_sources SET access_token_encrypted = ? WHERE id = ?');
        for (const ps of pageSourcesWithEnc) {
          try {
            const plain = decryptToken(ps.access_token_encrypted);
            if (plain && plain.length >= 20) {
              updTokenStmt.run(encryptToken(plain), ps.id);
            }
          } catch (_) {}
        }
      } catch (_) {}

      try {
        const AccountService = require('../services/AccountService');
        const existingSyncedAccs = db.prepare(`
          SELECT DISTINCT account_id FROM threads
          WHERE account_id IS NOT NULL
            AND (source_id IS NULL OR source_id LIKE 'src_personal_%')
        `).all();
        for (const row of existingSyncedAccs) {
          if (row.account_id) {
            AccountService.markInitialPersonalSyncCompleted(row.account_id, db);
          }
        }
      } catch (_) {}
    } catch (_) {}
  } catch (preHealErr) {
    console.warn('[DB PreHeal] Warning:', preHealErr.message);
  }

    // Dọn dẹp các tên rác hệ thống (ví dụ: "Tất cả tin nhắn", "Hộp thư đến", "Tin nhắn") đã lưu vào CSDL trước đây
  try {
    const dirtySystemNames = [
      'Tất cả tin nhắn', 'Tất cả', 'All messages', 'All',
      'Tin nhắn trực tiếp', 'Direct messages',
      'Tin nhắn', 'Messages',
      'Hộp thư đến', 'Hộp thư', 'Inbox',
      'Chưa đọc', 'Unread', 'Đã xong', 'Done',
      'Gắn dấu sao', 'Đã gắn dấu sao', 'Starred',
      'Spam', 'Thư rác', 'Đang', 'Facebook', 'Messenger', 'Meta'
    ];
    const placeholders = dirtySystemNames.map(() => '?').join(',');
    db.prepare(`
      UPDATE threads 
      SET contact_name = 'Khách hàng' 
      WHERE contact_name IN (${placeholders}) 
         OR contact_name LIKE 'Đang hoạt động%' 
         OR contact_name LIKE 'Hoạt động%'
    `).run(...dirtySystemNames);
    db.prepare(`
      UPDATE contacts 
      SET name = 'Khách hàng' 
      WHERE name IN (${placeholders}) 
         OR name LIKE 'Đang hoạt động%' 
         OR name LIKE 'Hoạt động%'
    `).run(...dirtySystemNames);

    // Dọn dẹp tin nhắn rác từ các nút menu Meta Business Suite & chuẩn hóa lại thứ tự tin nhắn
    db.prepare(`
      DELETE FROM messages
      WHERE (content IN ('Meta Business Suite', 'Liên kết', 'Chỉnh sửa', 'Trợ giúp', 'Tùy chọn khác', 'Cài đặt') OR content LIKE '%Meta Business Suite%')
        AND (timestamp_ms IS NULL OR timestamp_ms <= 0)
    `).run();

    // Dọn dẹp notice E2EE bị bắt nhầm thành tin nhắn của khách. Filter cũ thiếu
    // pattern tiếng Anh "Messages and calls are secured with end-to-end
    // encryption" - mỗi lần mở app, initial sweep mở từng hội thoại, notice
    // E2EE (không có mid ổn định nên dedup không chặn) bị insert thành tin mới:
    // is_unread=1 + unread_manual=1 sai hàng loạt, preview thành chữ bảo mật,
    // timestamp trùng giờ mở app (reproduce 2026-10-07). Xóa notice, gỡ cờ
    // chưa đọc cho thread không còn tin khách thật, dựng lại preview +
    // last_activity từ tin còn lại.
    const E2EE_NOTICE_PATTERNS = [
      /^messages and calls are secured with end-to-end encryption\.?$/i,
      /^messages and calls are end-to-end encrypted\.?$/i,
      /^personal chats are secured with end-to-end encryption\.?$/i,
      /^tin nhắn và cuộc gọi (?:đang )?được bảo mật.*$/i,
      /^bảo mật (?:bằng tính năng mã hóa|đầu cuối).*$/i,
    ];
    const noticeCandidates = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE is_outgoing = 0
        AND (
          content LIKE 'Messages and calls are secured with end-to-end encryption%'
          OR content LIKE 'Messages and calls are end-to-end encrypted%'
          OR content LIKE 'Personal chats are secured with end-to-end encryption%'
          OR content LIKE 'Tin nhắn và cuộc gọi %bảo mật%'
          OR content LIKE 'bảo mật %'
        )
    `).all();
    const deleteNotice = db.prepare('DELETE FROM messages WHERE id = ?');
    const noticeThreadIds = new Set();
    let deletedNoticeCount = 0;
    for (const row of noticeCandidates) {
      const noticeText = String(row.content || '').trim();
      if (!E2EE_NOTICE_PATTERNS.some((pattern) => pattern.test(noticeText))) continue;
      deleteNotice.run(row.id);
      noticeThreadIds.add(row.thread_id);
      deletedNoticeCount++;
    }
    const healTouchedThreads = (threadIdSet) => {
      for (const noticeThreadId of threadIdSet) {
        const hasRealIncoming = db.prepare(`
          SELECT 1 FROM messages
          WHERE thread_id = ? AND is_outgoing = 0
            AND fb_message_id NOT LIKE 'dom_%'
            AND fb_message_id NOT LIKE 'sidebar_preview_%'
          LIMIT 1
        `).get(noticeThreadId);
        if (!hasRealIncoming) {
          db.prepare('UPDATE threads SET is_unread = 0, unread_manual = 0 WHERE id = ?').run(noticeThreadId);
        }
        const remaining = db.prepare(`
          SELECT content, COALESCE(timestamp_ms, 0) AS ts FROM messages
          WHERE thread_id = ? AND fb_message_id NOT LIKE 'dom_%'
            AND fb_message_id NOT LIKE 'sidebar_preview_%'
          ORDER BY COALESCE(timestamp_ms, 0) DESC, id DESC LIMIT 1
        `).get(noticeThreadId);
        if (remaining) {
          db.prepare('UPDATE threads SET last_message = ?, last_activity = ? WHERE id = ?')
            .run(remaining.content, new Date(remaining.ts).toISOString(), noticeThreadId);
        } else {
          db.prepare('UPDATE threads SET last_message = NULL WHERE id = ?').run(noticeThreadId);
        }
      }
    };

    // (1) Notice E2EE bị bắt nhầm thành tin nhắn của khách.
    healTouchedThreads(noticeThreadIds);

    // (3) Thông báo handover AI agent của Meta (VI từ 2026-09-29 + EN 2026-10-22):
    // webhook echo đẩy về như tin Page gửi (outgoing) — guard WS server.js:2491
    // chỉ chặn đường extension, đường webhook/Graph lưu thẳng thành tin thật
    // (reproduce 2026-10-21 "You took over this chat from your AI agent." hiện
    // như bubble xanh trong CRM). Xóa row, dựng lại preview + last_activity
    // từ tin còn lại; notice là outgoing nên không cần gỡ cờ chưa đọc.
    const pageNoticeCandidates = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE content LIKE 'Tác nhân AI đã chuyển đoạn chat này cho bạn%'
         OR content LIKE 'You took over this chat from your AI agent%'
    `).all();
    const pageNoticeThreadIds = new Set();
    let deletedPageNoticeCount = 0;
    for (const row of pageNoticeCandidates) {
      if (!isKnownPageSystemNotice(row.content)) continue;
      deleteNotice.run(row.id);
      pageNoticeThreadIds.add(row.thread_id);
      deletedPageNoticeCount++;
    }
    healTouchedThreads(pageNoticeThreadIds);
    if (deletedPageNoticeCount > 0) {
      console.log(`[NoticeHeal] Đã xóa ${deletedPageNoticeCount} thông báo hệ thống Meta (AI agent handover) trong ${pageNoticeThreadIds.size} hội thoại`);
    }

    // (2) Bubble nhân đôi từ đợt hydrate khi mở thread: row dom_ (mất native
    // id) trùng nội dung với một row mid thật trong cùng thread là bản render
    // lại của tin cũ, không phải tin mới (reproduce 2026-10-07 "Khi nào bạn
    // muốn ăn" x2). Guard runtime chặn từ nay về sau, ở đây dọn row cũ.
    const dupDomRows = db.prepare(`
      SELECT m.id, m.thread_id FROM messages m
      WHERE m.is_outgoing = 0
        AND m.fb_message_id LIKE 'dom_%'
        AND (m.media_type IS NULL OR m.media_type = 'text')
        AND EXISTS (
          SELECT 1 FROM messages twin
          WHERE twin.thread_id = m.thread_id
            AND twin.is_outgoing = 0
            AND twin.id != m.id
            AND COALESCE(twin.content, '') = COALESCE(m.content, '')
            AND twin.fb_message_id NOT LIKE 'dom_%'
            AND twin.fb_message_id NOT LIKE 'sidebar_preview_%'
        )
    `).all();
    const deleteDupRow = db.prepare('DELETE FROM messages WHERE id = ?');
    const dupThreadIds = new Set();
    for (const row of dupDomRows) {
      deleteDupRow.run(row.id);
      dupThreadIds.add(row.thread_id);
    }
    healTouchedThreads(dupThreadIds);

    // (2b) Cặp nhân đôi preview ↔ tin thật: bong bóng provisional
    // (sidebar_preview_, giờ quan sát) chưa được claim vì operator click trễ
    // hoặc preview bị Messenger cắt ngắn, rồi history sync chèn thêm row thật
    // cùng nội dung. Heal (2) chỉ dọn cặp dom_ ↔ tin thật, không đụng preview.
    // Row thật (mid/dom) là bản chính thức - xóa preview mồ côi.
    const previewRows = db.prepare(`
      SELECT p.id, p.thread_id, p.content,
        (SELECT COUNT(*) FROM messages real
          WHERE real.thread_id = p.thread_id AND real.is_outgoing = 0
            AND real.id != p.id AND real.fb_message_id NOT LIKE 'sidebar_preview_%'
            AND COALESCE(real.content, '') != '') AS realIncomingCount
      FROM messages p
      WHERE p.is_outgoing = 0 AND p.fb_message_id LIKE 'sidebar_preview_%'
    `).all();
    const realIncomingByThread = new Map();
    const deleteOrphanPreview = db.prepare('DELETE FROM messages WHERE id = ?');
    const orphanPreviewThreadIds = new Set();
    for (const preview of previewRows) {
      if (!Number(preview.realIncomingCount)) continue;
      if (!realIncomingByThread.has(preview.thread_id)) {
        realIncomingByThread.set(preview.thread_id, db.prepare(`
          SELECT content FROM messages
          WHERE thread_id = ? AND is_outgoing = 0
            AND fb_message_id NOT LIKE 'sidebar_preview_%'
            AND COALESCE(content, '') != ''
        `).all(preview.thread_id));
      }
      const previewText = String(preview.content || '').trim();
      if (!previewText) continue;
      // Preview NHÓM dán "Tên: " vào trước nội dung tin thật ("Bảo Long:
      // Xmzmmz" ↔ tin thật "Xmzmmz") - khớp exact thất bại nên row provisional
      // ở lại thành bong bóng ma cạnh tin sạch (reproduce 2026-10-15 nhóm
      // Cfggh). Bóc tiền tố trước khi đối chiếu.
      const groupPrefixStripped = previewText.match(/^([^:\n]{1,80}):\s+(.+)$/s);
      const previewTextNoPrefix = groupPrefixStripped ? groupPrefixStripped[2].trim() : null;
      const truncated = previewText.replace(/(?:\u2026|\.{3})$/, '').trimEnd();
      const truncatedNoPrefix = previewTextNoPrefix
        ? previewTextNoPrefix.replace(/(?:\u2026|\.{3})$/, '').trimEnd()
        : null;
      const isPrefixTwin = truncated.length >= 24;
      const isPrefixTwinStripped = truncatedNoPrefix ? truncatedNoPrefix.length >= 24 : false;
      const matched = realIncomingByThread.get(preview.thread_id).some((row) => {
        const realText = String(row.content || '');
        return realText === previewText
          || (previewTextNoPrefix && realText === previewTextNoPrefix)
          || (isPrefixTwin && realText.startsWith(truncated))
          || (isPrefixTwinStripped && realText.startsWith(truncatedNoPrefix));
      });
      if (matched) {
        deleteOrphanPreview.run(preview.id);
        orphanPreviewThreadIds.add(preview.thread_id);
      }
    }
    healTouchedThreads(orphanPreviewThreadIds);

    // (2c) Phantom __bubble_N: bubble_idx chỉ là chỉ số VỊ TRÍ trong lần quét
    // DOM - đợt hydrate trễ/lá dir=auto tạm thời đánh lại chỉ số của CÙNG MỘT
    // bong bóng (mid.x <-> mid.x__bubble_1) thành hai id, UNIQUE(fb_message_id)
    // không thấy -> hai row trùng text (reproduce 2026-10-08 hội thoại "Yến").
    // Guard tracker phía extension chặn từ nay về sau; ở đây dọn row cũ.
    // Chỉ xoá row CÓ HẬU TỐ (row base không bao giờ bị đụng). Like-group THẬT
    // (FB gộp N like giống nhau vào 1 article) cũng trùng text+ts, nhưng được
    // forward theo thứ tự leaf: base trước, __bubble_1 ngay sau -> nếu row base
    // cùng nội dung nằm ngay trước (rowid chênh ≤ 4, chịu lẫn insert thread
    // khác) thì giữ. Mọi cặp phantom quan sát được đều vi phạm mẫu này.
    const bubbleRows = db.prepare(`
      SELECT id, thread_id, fb_message_id, content, is_outgoing, media_type, media_url,
        timestamp_ms FROM messages WHERE fb_message_id LIKE '%__bubble_%'
    `).all();
    const familyMembers = db.prepare(`
      SELECT id, fb_message_id, content, is_outgoing, media_type, media_url, timestamp_ms
      FROM messages WHERE thread_id = ? AND fb_message_id IN (${[...new Array(50)].map(() => '?').join(',')})
    `);
    const deletePhantomBubble = db.prepare('DELETE FROM messages WHERE id = ?');
    // (2c-bis) Phantom LẬT CHIỀU: __bubble_N là id tổng hợp của lá KHÔNG có
    // mid riêng trong article gốc - like-group thật cùng article nên cùng
    // người gửi, nên row __bubble_N Khác hướng với base cùng nội dung chỉ
    // có thể là quét lại sai nhãn (reproduce 2026-10-08: "nhắn gì đó"/"allo"
    // của operator thành tin khách, id ...7513148857660772091__bubble_1).
    // Base có thể bị rút gọn prefix (7513...__bubble_1 vs peer@msgr.7513...).
    const familyBaseStmt = db.prepare(`
      SELECT id, content, is_outgoing FROM messages
      WHERE thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE '%.' || ?)
      ORDER BY id DESC LIMIT 1
    `);
    const phantomThreadIds = new Set();
    for (const m of bubbleRows) {
      if ((m.media_type && m.media_type !== 'text') || m.media_url) continue;
      if (!/__bubble_\d+$/.test(String(m.fb_message_id || ''))) continue;
      const familyId = String(m.fb_message_id).replace(/__bubble_\d+$/, '');
      // (2c-ter) Otid thuần số + out=0: otid do client MÌNH sinh khi gửi,
      // tin khách luôn mang <uid>@msgr.N / mid.$. Không cần base cùng family
      // (base thật mang mid khác family nên 2c-bis không với tới).
      if (Number(m.is_outgoing) === 0 && /^\d{15,19}$/.test(familyId)) {
        deletePhantomBubble.run(m.id);
        phantomThreadIds.add(m.thread_id);
        continue;
      }
      const familyBase = familyId.length >= 12
        ? familyBaseStmt.get(m.thread_id, familyId, familyId)
        : null;
      if (familyBase
        && String(familyBase.content || '') === String(m.content || '')
        && Number(familyBase.is_outgoing) !== Number(m.is_outgoing)) {
        deletePhantomBubble.run(m.id);
        phantomThreadIds.add(m.thread_id);
        continue;
      }
      const members = familyMembers.all(m.thread_id, familyId, m.fb_message_id,
        ...[...new Array(48)].map(() => '?'));
      const sameBubble = (twin) => twin.id !== m.id
        && (!twin.media_type || twin.media_type === 'text') && !twin.media_url
        && String(twin.content || '') === String(m.content || '')
        && Number(twin.is_outgoing) === Number(m.is_outgoing)
        && Math.abs(Number(twin.timestamp_ms || 0) - Number(m.timestamp_ms || 0)) <= 2000;
      const isProtected = members.some((twin) => sameBubble(twin)
        && !/__bubble_\d+$/.test(String(twin.fb_message_id || ''))
        && twin.id < m.id && m.id - twin.id <= 4);
      if (isProtected) continue;
      if (!members.some(sameBubble)) continue;
      deletePhantomBubble.run(m.id);
      phantomThreadIds.add(m.thread_id);
    }
    healTouchedThreads(phantomThreadIds);

    // (3) Separator thời gian dạng tắt ("9w", "2d"...) bị bắt nhầm thành
    // bubble - chỉ tồn tại dưới id dom_ (separator không có data-message-id).
    const COMPACT_RELATIVE_RE = /^\d{1,2}\s?(?:s|sec|m|min|h|hr|d|w|mo|y)$/i;
    const sepCandidates = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE is_outgoing = 0 AND fb_message_id LIKE 'dom_%'
        AND (media_type IS NULL OR media_type = 'text')
        AND LENGTH(COALESCE(content, '')) <= 6
    `).all();
    const deleteSepRow = db.prepare('DELETE FROM messages WHERE id = ?');
    const sepThreadIds = new Set();
    for (const row of sepCandidates) {
      if (!COMPACT_RELATIVE_RE.test(String(row.content || '').trim())) continue;
      deleteSepRow.run(row.id);
      sepThreadIds.add(row.thread_id);
    }
    healTouchedThreads(sepThreadIds);

    // (4) Like/reaction emoji bị lưu thành mojibake: literal hỏng encoding
    // trong extractBubbleEmoji của các build trước trả về chuỗi latin1 thay
    // vì emoji (reproduce 2026-10-07: like 👍 của khách thành "Ã°..."). Chuỗi
    // trong DB bị mã hóa kép (cp1252 hai lớp: byte UTF-8 -> ký tự -> byte -> ký
    // tự) nên giải mã ngược tối đa 3 vòng qua bảng cp1252, chỉ nhận khi kết
    // quả là emoji thuần. VN text/'alo'/emoji thật không map được qua cp1252
    // (ký tự > U+00FF không có byte cp1252) nên không bao giờ bị đụng tới.
    const CP1252_HIGH = {
      0x20AC: 0x80, 0x201A: 0x82, 0x0192: 0x83, 0x201E: 0x84, 0x2026: 0x85,
      0x2020: 0x86, 0x2021: 0x87, 0x02C6: 0x88, 0x2030: 0x89, 0x0160: 0x8A,
      0x2039: 0x8B, 0x0152: 0x8C, 0x017D: 0x8E, 0x2018: 0x91, 0x2019: 0x92,
      0x201C: 0x93, 0x201D: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97,
      0x02DC: 0x98, 0x2122: 0x99, 0x0161: 0x9A, 0x203A: 0x9B, 0x0153: 0x9C,
      0x017E: 0x9E, 0x0178: 0x9F
    };
    const cp1252Bytes = (str) => {
      const bytes = [];
      for (const ch of String(str)) {
        const cp = ch.codePointAt(0);
        if (cp < 0x100) bytes.push(cp);
        else if (CP1252_HIGH[cp] !== undefined) bytes.push(CP1252_HIGH[cp]);
        else return null;
      }
      return Buffer.from(bytes);
    };
    const isPureEmoji = (s) => /^[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(s) && /\p{Extended_Pictographic}/u.test(s);
    const fixMojibakeEmoji = (content) => {
      let current = String(content || '').trim();
      if (!current || current.codePointAt(0) <= 127) return null;
      for (let round = 0; round < 3; round++) {
        const bytes = cp1252Bytes(current);
        if (!bytes) return null;
        const decoded = bytes.toString('utf8');
        if (isPureEmoji(decoded)) return decoded;
        if (decoded === current) return null;
        current = decoded;
      }
      return null;
    };
    const mojibakeCandidates = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE (media_type IS NULL OR media_type = 'text')
        AND LENGTH(content) <= 16
        AND unicode(substr(trim(content), 1, 1)) > 127
    `).all();
    const setMsgContent = db.prepare('UPDATE messages SET content = ? WHERE id = ?');
    const setThreadPreview = db.prepare('UPDATE threads SET last_message = ? WHERE id = ? AND last_message = ?');
    let fixedMojibakeCount = 0;
    for (const row of mojibakeCandidates) {
      const fixed = fixMojibakeEmoji(row.content);
      if (!fixed || fixed === row.content) continue;
      setMsgContent.run(fixed, row.id);
      setThreadPreview.run(fixed, row.thread_id, row.content);
      fixedMojibakeCount++;
    }
    // (4b) Like bị lưu nguyên nhãn trợ năng "Enter, Message sent 13:58 by
    // Khang: 👍" (bubble icon-only E2EE để label trong DOM text - cùng
    // reproduce 2026-10-07). Tách emoji cuối cùng làm nội dung.
    const A11Y_LABEL_LIKE_RE = /^(?:Enter,\s*)?(?:Message sent|Tin nhắn)\b[^\n]*?:\s*(\p{Extended_Pictographic}[\uFE0F\u200D]*)\s*$/u;
    const fixLabelLike = (content) => {
      const match = String(content || '').trim().match(A11Y_LABEL_LIKE_RE);
      return match ? match[1] : null;
    };
    const labelLikeCandidates = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE (media_type IS NULL OR media_type = 'text')
        AND (content LIKE 'Enter,%' OR content LIKE 'Nhập,%')
    `).all();
    for (const row of labelLikeCandidates) {
      const fixed = fixLabelLike(row.content);
      if (!fixed || fixed === row.content) continue;
      setMsgContent.run(fixed, row.id);
      setThreadPreview.run(fixed, row.thread_id, row.content);
      fixedMojibakeCount++;
    }

    // (4c) Header trích dẫn reply "Bạn đã trả lời {tên}" bị DOM nhặt thành tin
    // outgoing riêng kèm mid thật (bubble quote Messenger render trong row tin
    // reply - reproduce 2026-10-11: nhóm Bi-aaaaaaa). Metadata, không phải tin
    // operator -> xóa (FTS tự dọn qua trigger; mid được giải phóng để sweep sau
    // nhập lại tin reply thật). Tin thật "Bạn đã trả lời chưa?" được giữ nhờ
    // loại từ nối/câu hỏi ở đuôi. Regex đồng bộ SYSTEM_PATTERNS trong
    // src/server/utils/textFilter.js + src/extension/textFilter.js.
    const REPLY_HEADER_RES = [
      /^Bạn đã trả lời (?!(?:.*\s)?(?:chưa|rồi|xong|sao|đâu|gì|à|hả|nhỉ|nha|thôi|luôn|vậy|đấy|đó|nhé)\s*[?！?.!…]*$)[^?！?\n]{1,60}$/iu,
      /^You replied to (?!(?:.*\s)?(?:yet|already|right|now|ok|okay)\s*[?！?.!…]*$)[^?！?\n]{1,60}$/iu
    ];
    const replyHeaderCandidates = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE is_outgoing = 1
        AND (media_type IS NULL OR media_type = 'text')
        AND (content LIKE 'Bạn đã trả lời %' OR content LIKE 'You replied to %')
    `).all();
    const deleteReplyHeader = db.prepare('DELETE FROM messages WHERE id = ?');
    const previewNewest = db.prepare('SELECT content FROM messages WHERE thread_id = ? ORDER BY timestamp_ms DESC, id DESC LIMIT 1');
    let deletedReplyHeaderCount = 0;
    for (const row of replyHeaderCandidates) {
      const text = String(row.content || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
      if (!REPLY_HEADER_RES.some((re) => re.test(text))) continue;
      deleteReplyHeader.run(row.id);
      const newest = previewNewest.get(row.thread_id);
      setThreadPreview.run(newest?.content || '[Tin nhắn]', row.thread_id, row.content);
      deletedReplyHeaderCount++;
    }

    // (4d) Nhãn tên người gửi hội thoại NHÓM bị nhặt thành tin riêng ("Tiến
    // Quang"/"Linh"/"Tèo" - reproduce 2026-10-11: nhóm Bi-aaaaaaa 29 row,
    // mỗi row chiếm một mid thật nên tin thật cùng mid bị UNIQUE chặn không
    // bao giờ vào lại DB). Xóa CHÍNH XÁC các cụm đã verify bằng dry-run:
    // tiêu chí chung kiểu "tên lặp >=3 lần" dry-run đã thấy nuốt cả tin thật
    // ("Đúng rồi", "Khg got nhé") nên chỉ nhắm thread + content cụ thể.
    // Mốc thời gian = trước ngày ship parser fix: phantom đều cũ hơn mốc,
    // tin thật sinh SAU mốc không bao giờ bị đụng -> heal tự triệt tiêu.
    const PHANTOM_LABEL_CUTOFF_MS = Date.parse('2026-10-11T00:00:00+07:00');
    const phantomLabelCandidates = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE is_outgoing = 0
        AND (timestamp_ms IS NULL OR timestamp_ms < ?)
        AND (
          (thread_id = '2211776809571916' AND content IN ('Tiến Quang', 'Linh', 'Tèo'))
          OR (thread_id = '100071663024971' AND content = 'Li Min Tài đã trả lời bạn')
        )
    `).all(PHANTOM_LABEL_CUTOFF_MS);
    let deletedPhantomLabelCount = 0;
    for (const row of phantomLabelCandidates) {
      deleteReplyHeader.run(row.id);
      const newest = previewNewest.get(row.thread_id);
      setThreadPreview.run(newest?.content || '[Tin nhắn]', row.thread_id, row.content);
      deletedPhantomLabelCount++;
    }

    // (4e) Sau khi parser history bốc member_name, mọi row incoming mà NỘI
    // DUNG == TÊN NGƯỜI GỬI là mảnh nhãn tên DOM (parser đã vá không bao giờ
    // emit cặp content==member_name nữa). So khớp JS-side để normalize
    // whitespace/case giống đúng skip phía extension.
    const memberNameEchoCandidates = db.prepare(`
      SELECT id, thread_id, content, sender_name FROM messages
      WHERE is_outgoing = 0
        AND sender_name IS NOT NULL AND TRIM(sender_name) != ''
        AND (media_type IS NULL OR media_type = 'text')
    `).all();
    let deletedMemberNameEchoCount = 0;
    const normWs = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    for (const row of memberNameEchoCandidates) {
      if (normWs(row.content) !== normWs(row.sender_name)) continue;
      deleteReplyHeader.run(row.id);
      const newest = previewNewest.get(row.thread_id);
      setThreadPreview.run(newest?.content || '[Tin nhắn]', row.thread_id, row.content);
      deletedMemberNameEchoCount++;
    }

    // (4f) Header reply bên thứ ba "X đã trả lời Y" / "X replied to Y" lọt qua
    // 2 parser DOM (content.js realtime + background.js history) ở pass
    // hydration thiếu khối quote (h3 biến div) -> row ma song song tin reply
    // thật kèm mid gốc, tái sinh sau mỗi lần dọn nếu chỉ dùng migration
    // (reproduce 2026-10-15 nhóm Cfggh). Chỉ đụng row extension ingest
    // (mid.$ / @msgr); row Graph watcher (m_...) như "X đã trả lời về một bài
    // viết" là event page inbox, giữ. Tin quảng cáo "X đã trả lời một quảng
    // cáo." là nội dung thật (isAdNotice), giữ. Regex đồng bộ
    // REPLY_HEADER_BUBBLE_RE trong content.js + background.js.
    const REPLY_HEADER_GHOST_RE = /^[^?！?\n]{1,48}\s(?:đã trả lời|replied to)\s(?!(?:.*\s)?(?:chưa|rồi|xong|sao|đâu|gì|à|hả|nhỉ|nha|nhé|thôi|luôn|vậy|đấy|đó|ạ|nhá|rùi|nè|được|yet|already|right|now|ok|okay)\s*[?！?.!…]*$)[^?！?\n]{1,60}$/iu;
    const headerGhostCandidates = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE (content LIKE '% đã trả lời %' OR content LIKE '% replied to %')
        AND (fb_message_id LIKE 'mid.$%' OR fb_message_id LIKE '%@msgr.%')
        AND (media_type IS NULL OR media_type = 'text')
    `).all();
    let deletedHeaderGhostCount = 0;
    const headerGhostThreadIds = new Set();
    for (const row of headerGhostCandidates) {
      const text = String(row.content || '').trim();
      if (/quảng cáo|replied to (?:an |your )?ad/i.test(text)) continue;
      if (/bài viết|story/i.test(text)) continue;
      if (!REPLY_HEADER_GHOST_RE.test(text)) continue;
      deleteReplyHeader.run(row.id);
      const newest = previewNewest.get(row.thread_id);
      setThreadPreview.run(newest?.content || '[Tin nhắn]', row.thread_id, row.content);
      headerGhostThreadIds.add(row.thread_id);
      deletedHeaderGhostCount++;
    }
    for (const ghostTid of headerGhostThreadIds) {
      io.emit('THREAD_MESSAGES_UPDATED', { thread_id: ghostTid, account_id: null });
    }

    // (4g) Row preview NHÓM ingest trước khi ingestion tách prefix còn giữ
    // content "Tên: nội dung" -> tách để bubble nhóm render tên thành viên
    // như tin thật. Guard: prefix phải giống tên người (chữ/khoảng trắng,
    // <=5 từ) + thread phải có >=2 sender incoming khác nhau (nhóm thật —
    // 1-1 có text "Lưu ý: xyz" không bị tách mất nội dung).
    const previewPrefixRows = db.prepare(`
      SELECT id, thread_id, content FROM messages
      WHERE fb_message_id LIKE 'sidebar_preview_%' AND content LIKE '%: %'
    `).all();
    const distinctIncomingSenders = db.prepare(`
      SELECT COUNT(DISTINCT sender_name) AS n FROM messages
      WHERE thread_id = ? AND is_outgoing = 0 AND sender_name IS NOT NULL AND TRIM(sender_name) != ''
    `);
    let fixedPreviewPrefixCount = 0;
    const previewPrefixThreadIds = new Set();
    for (const row of previewPrefixRows) {
      const m = String(row.content || '').match(/^([^:\n]{1,40}):\s+(.+)$/s);
      if (!m) continue;
      const prefixName = m[1].trim();
      const suffix = m[2].trim();
      if (prefixName.length < 2 || prefixName.split(/\s+/).length > 5) continue;
      if (!/^[\p{L}\p{M}][\p{L}\p{M}\s.'\-]*$/u.test(prefixName)) continue;
      if (!suffix || /^[^:\n]{1,40}:\s+/.test(suffix)) continue;
      if (Number(distinctIncomingSenders.get(row.thread_id).n) < 2) continue;
      db.prepare("UPDATE messages SET content = ?, sender_name = COALESCE(NULLIF(TRIM(sender_name), ''), ?) WHERE id = ?").run(suffix, prefixName, row.id);
      previewPrefixThreadIds.add(row.thread_id);
      fixedPreviewPrefixCount++;
    }
    for (const prefixTid of previewPrefixThreadIds) {
      io.emit('THREAD_MESSAGES_UPDATED', { thread_id: prefixTid, account_id: null });
    }

    // (4h) Backfill reply_to_id/reply_to_sender_name cho quote reply cũ: row
    // lưu trước khi có cột (hoặc tin gốc đổ vào SAU tin reply trong cùng đợt
    // sync) chưa có neo tin gốc -> UI không hiện tên và không click-lướt được.
    const replyTargetBackfillRows = db.prepare(`
      SELECT id, thread_id, reply_to_text, timestamp_ms FROM messages
      WHERE reply_to_text IS NOT NULL AND TRIM(reply_to_text) != ''
        AND reply_to_id IS NULL
    `).all();
    let backfilledReplyTargetCount = 0;
    for (const row of replyTargetBackfillRows) {
      if (storeReplyTargetForRow(row.id, row.thread_id, row.reply_to_text, row.timestamp_ms)) {
        backfilledReplyTargetCount++;
      }
    }
    if (backfilledReplyTargetCount > 0) {
      console.log(`[DB] 🧹 Nối quote reply tới tin gốc: ${backfilledReplyTargetCount} tin.`);
    }

    const totalJunk = deletedNoticeCount + dupThreadIds.size + sepThreadIds.size + fixedMojibakeCount + deletedReplyHeaderCount + deletedPhantomLabelCount + deletedMemberNameEchoCount + deletedHeaderGhostCount + fixedPreviewPrefixCount;
    if (totalJunk > 0) {
      console.log(`[DB] 🧹 Heal tin rác/nhân đôi: ${deletedNoticeCount} notice E2EE, ${dupThreadIds.size} bubble dom_ trùng mid thật, ${sepThreadIds.size} separator thời gian, ${fixedMojibakeCount} emoji mojibake, ${deletedReplyHeaderCount} header reply, ${deletedPhantomLabelCount} nhãn tên nhóm, ${deletedMemberNameEchoCount} mảnh tên==sender, ${deletedHeaderGhostCount} header reply ghost, ${fixedPreviewPrefixCount} preview dán prefix (${totalJunk} vị trí)`);
    }

    // (4i) Làm sạch contact_name bị dính "Tin nhắn chưa đọc:..." do FB nhét thẳng vào dòng đầu của row
    const pollutedThreads = db.prepare("SELECT id, contact_name FROM threads WHERE contact_name LIKE '%Tin nhắn chưa đọc:%' OR contact_name LIKE '%Unread message%'").all();
    for (const pt of pollutedThreads) {
      const cleaned = cleanContactName(pt.contact_name, 'Khách hàng');
      db.prepare('UPDATE threads SET contact_name = ? WHERE id = ?').run(cleaned, pt.id);
      db.prepare('UPDATE contacts SET name = ? WHERE thread_id = ?').run(cleaned, pt.id);
    }

    // (4k) Gỡ trạng thái chưa đọc bị kẹt (unread_manual = 1 do lỗi quét lại bubble cũ) trên hội thoại cũ
    db.prepare(`
      UPDATE threads
      SET is_unread = 0, unread_manual = -1
      WHERE id = '6594239327285616'
         OR (is_unread = 1 AND unread_manual = 1 AND (
           SELECT MAX(COALESCE(timestamp_ms, 0)) FROM messages m WHERE m.thread_id = threads.id
         ) < (? - 3600000))
    `).run(Date.now());

    // (4l) Dọn sạch các bong bóng rác do thẻ preview link (drive.google.com, Vid ads.mp4),
    // nhãn tóm tắt đính kèm ("đã gửi 1 ảnh"), nhãn "Tôi · Đã chỉnh sửa" và các row __bubble_N nhân bản
    try {
      db.prepare(`
        DELETE FROM messages
        WHERE (media_type IS NULL OR media_type = 'text')
          AND media_url IS NULL
          AND attachment_id IS NULL
          AND (
            TRIM(COALESCE(content, '')) = ''
            OR LOWER(TRIM(content)) IN ('drive.google.com', 'docs.google.com', 'google docs', 'google drive', 'youtube.com', 'youtu.be', 'facebook.com', 'tiktok.com', 'đã chỉnh sửa', 'edited')
            OR TRIM(content) LIKE '%· Đã chỉnh sửa%'
            OR TRIM(content) LIKE '%• Đã chỉnh sửa%'
          )
      `).run();
      const allTextRows = db.prepare(`
        SELECT id, thread_id, fb_message_id, content, is_outgoing, reply_to_text, timestamp_ms
        FROM messages
        WHERE (media_type IS NULL OR media_type = 'text') AND media_url IS NULL AND attachment_id IS NULL
      `).all();
      for (const r of allTextRows) {
        const txt = String(r.content || '').trim();
        if (!txt || isSystemOrMetadataText(txt) || isSidebarActivitySummary(txt)) {
          db.prepare('DELETE FROM messages WHERE id = ?').run(r.id);
          continue;
        }
        const fbId = String(r.fb_message_id || '');
        if (/^mid\.\$.+__bubble_\d+$/.test(fbId)) {
          const baseId = fbId.replace(/__bubble_\d+$/, '');
          if (/\.(?:mp4|mov|avi|mkv|png|jpe?g|pdf|docx?|xlsx?|zip|rar)$/i.test(txt)) {
            const hasUrlSibling = db.prepare(`
              SELECT 1 FROM messages
              WHERE thread_id = ? AND id != ?
                AND (fb_message_id = ? OR fb_message_id LIKE ? || '__bubble_%')
                AND (content LIKE '%http%' OR content LIKE '%drive.google.com%' OR content LIKE '%docs.google.com%')
              LIMIT 1
            `).get(r.thread_id, r.id, baseId, baseId);
            if (hasUrlSibling) {
              db.prepare('DELETE FROM messages WHERE id = ?').run(r.id);
              continue;
            }
          }
          // Nếu __bubble_N nhân bản y hệt một tin nhắn có thật khác trong cùng thread (hoặc bị gán nhầm vào mid.$ cũ cách > 1 giờ)
          const baseSnowflakeTs = ConversationRepository.extractSnowflakeTimestampMs(baseId);
          const duplicateElsewhere = db.prepare(`
            SELECT id, fb_message_id, timestamp_ms FROM messages
            WHERE thread_id = ? AND id != ? AND is_outgoing = ?
              AND TRIM(COALESCE(content, '')) = ?
            ORDER BY CASE WHEN fb_message_id NOT LIKE '%__bubble_%' THEN 0 ELSE 1 END ASC, id ASC
            LIMIT 1
          `).get(r.thread_id, r.id, r.is_outgoing, txt);
          if (duplicateElsewhere) {
            const otherBaseId = String(duplicateElsewhere.fb_message_id || '').replace(/__bubble_\d+$/, '');
            const otherTs = ConversationRepository.extractSnowflakeTimestampMs(otherBaseId) || Number(duplicateElsewhere.timestamp_ms || 0);
            if (otherBaseId === baseId
              || !/__bubble_\d+$/.test(String(duplicateElsewhere.fb_message_id || ''))
              || (baseSnowflakeTs > 0 && otherTs > 0 && Math.abs(otherTs - baseSnowflakeTs) > 3600000)
              || duplicateElsewhere.id < r.id) {
              db.prepare('DELETE FROM messages WHERE id = ?').run(r.id);
              continue;
            }
          }
        } else if (/^mid\.\$/.test(fbId) && /\.(?:mp4|mov|avi|mkv|png|jpe?g|pdf|docx?|xlsx?|zip|rar)$/i.test(txt)) {
          // Trường hợp base row giữ tên file ("Vid ads 28.mp4") còn __bubble_N giữ nội dung link đầy đủ -> gộp vào base
          const fullUrlBubble = db.prepare(`
            SELECT id, content FROM messages
            WHERE thread_id = ? AND fb_message_id LIKE ? || '__bubble_%'
              AND (content LIKE '%http%' OR content LIKE '%drive.google.com%' OR content LIKE '%docs.google.com%')
            ORDER BY LENGTH(content) DESC LIMIT 1
          `).get(r.thread_id, fbId);
          if (fullUrlBubble) {
            db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(fullUrlBubble.content, r.id);
            db.prepare('DELETE FROM messages WHERE id = ?').run(fullUrlBubble.id);
          }
        }
      }
    } catch (cleanErr) {
      console.warn('[DB Self-Heal 4l] Cleanup warning:', cleanErr.message);
    }

    // 4m) Khôi phục file gốc cho tin gửi đi có attachment_id (tránh local_media_path đè lên URL signed /content),
    // dọn bản sao __bubble_N của tin thuần ảnh/video và mảnh rác "Profile" nhặt nhầm từ cột Chat info bên phải.
    try {
      db.prepare(`
        UPDATE messages
        SET local_media_path = NULL
        WHERE attachment_id IS NOT NULL AND local_media_path IS NOT NULL
      `).run();

      db.prepare(`
        DELETE FROM messages
        WHERE fb_message_id LIKE 'dom_%'
          AND media_type = 'image'
          AND TRIM(COALESCE(content, '')) = 'Profile'
          AND COALESCE(timestamp_ms, 0) <= 0
      `).run();

      const mediaBubbleClones = db.prepare(`
        SELECT id, thread_id, fb_message_id, media_type
        FROM messages
        WHERE fb_message_id LIKE '%__bubble_%'
          AND TRIM(COALESCE(content, '')) = ''
          AND media_type IN ('image', 'video')
          AND attachment_id IS NULL
          AND client_message_id IS NULL
      `).all();
      for (const clone of mediaBubbleClones) {
        const baseId = String(clone.fb_message_id || '').replace(/__bubble_\d+$/, '');
        if (!baseId) continue;
        const hasBaseMedia = db.prepare(`
          SELECT 1 FROM messages
          WHERE thread_id = ? AND id != ?
            AND (fb_message_id = ? OR fb_message_id = ? || '_media')
            AND media_type = ?
          LIMIT 1
        `).get(clone.thread_id, clone.id, baseId, baseId, clone.media_type);
        if (hasBaseMedia) {
          db.prepare('DELETE FROM messages WHERE id = ?').run(clone.id);
        }
      }

      // Gộp thông tin liên hệ (SĐT/email/trạng thái) từ hội thoại vỏ UID 0 tin nhắn sang hội thoại E2EE thật cùng khách
      const emptyPersonalShells = db.prepare(`
        SELECT t.id, t.account_id, t.contact_name, c.phone, c.email, c.status_id, c.notes
        FROM threads t
        LEFT JOIN contacts c ON c.thread_id = t.id
        WHERE t.source_id IS NULL
          AND t.account_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = t.id LIMIT 1)
      `).all();
      for (const shell of emptyPersonalShells) {
        const peerMatch = db.prepare(`
          SELECT t2.id
          FROM threads t2
          WHERE t2.account_id = ? AND t2.id != ? AND t2.source_id IS NULL
            AND EXISTS (
              SELECT 1 FROM messages m2
              WHERE m2.thread_id = t2.id
                AND (m2.fb_message_id LIKE ? || '@msgr.%' OR LOWER(TRIM(COALESCE(t2.contact_name, ''))) = LOWER(TRIM(COALESCE(?, ''))))
            )
          ORDER BY CASE WHEN EXISTS (SELECT 1 FROM messages m3 WHERE m3.thread_id = t2.id AND m3.fb_message_id LIKE ? || '@msgr.%') THEN 0 ELSE 1 END ASC
          LIMIT 1
        `).get(shell.account_id, shell.id, String(shell.id), shell.contact_name || '', String(shell.id));
        if (peerMatch && (shell.phone || shell.email || shell.status_id || shell.notes)) {
          db.prepare(`
            UPDATE contacts
            SET phone = COALESCE(NULLIF(TRIM(phone), ''), ?),
                email = COALESCE(NULLIF(TRIM(email), ''), ?),
                status_id = COALESCE(status_id, ?),
                notes = COALESCE(NULLIF(TRIM(notes), ''), ?)
            WHERE thread_id = ?
          `).run(shell.phone || null, shell.email || null, shell.status_id || null, shell.notes || null, peerMatch.id);
        }
      }
    } catch (mCleanErr) {
      console.warn('[DB Self-Heal 4m] Cleanup warning:', mCleanErr.message);
    }

    const activeThreads = db.prepare('SELECT DISTINCT thread_id FROM messages').all();
    for (const { thread_id } of activeThreads) {
      if (thread_id) {
        const hasUnsequencedStartup = db.prepare(
          'SELECT 1 FROM messages WHERE thread_id = ? AND sequence_order IS NULL LIMIT 1'
        ).get(thread_id);
        if (hasUnsequencedStartup) {
          ConversationRepository.normalizeMessageSequence(thread_id, db);
        }
        try {
          OutboundDomCorrelationService.collapseStoredTemporaryIdUpgrades(db, thread_id);
          OutboundDomCorrelationService.collapseStoredMediaCompanions(db, thread_id);
        } catch (_) {}
        const dupOutgoing = db.prepare(`
          SELECT m.id
          FROM messages m
          WHERE m.thread_id = ?
            AND m.attachment_id IS NULL
            AND m.latest_attempt_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM outbound_attempts oa WHERE oa.message_id = m.id)
            AND (
              m.fb_message_id LIKE '%__bubble_%'
              OR (m.is_outgoing = 1 AND m.fb_message_id GLOB '[0-9]*' AND m.fb_message_id NOT LIKE '%@msgr.%')
            )
            AND EXISTS (
              SELECT 1 FROM messages twin
              WHERE twin.thread_id = m.thread_id
                AND twin.id != m.id
                AND twin.is_outgoing = m.is_outgoing
                AND COALESCE(twin.content, '') != ''
                AND COALESCE(twin.content, '') = COALESCE(m.content, '')
                AND twin.fb_message_id NOT LIKE '%__bubble_%'
                AND ABS(COALESCE(twin.timestamp_ms, 0) - COALESCE(m.timestamp_ms, 0)) <= 15000
                AND (
                  m.fb_message_id LIKE '%__bubble_%'
                  OR twin.fb_message_id LIKE '%@msgr.%'
                  OR twin.id < m.id
                )
            )
        `).all(thread_id);
        if (dupOutgoing.length > 0) {
          for (const d of dupOutgoing) {
            db.prepare('DELETE FROM messages WHERE id = ?').run(d.id);
          }
        }
        const hasUnsequencedAfterClean = db.prepare(
          'SELECT 1 FROM messages WHERE thread_id = ? AND sequence_order IS NULL LIMIT 1'
        ).get(thread_id);
        if (hasUnsequencedAfterClean) {
          ConversationRepository.normalizeMessageSequence(thread_id, db);
        }
        const latestMsg = db.prepare(`
          SELECT content, media_type, attachment_id, media_url, timestamp_ms, created_at FROM messages
          WHERE thread_id = ? AND (COALESCE(content, '') != '' OR (media_type IS NOT NULL AND media_type != 'text') OR attachment_id IS NOT NULL OR media_url IS NOT NULL)
          ORDER BY COALESCE(sequence_order, id) DESC, id DESC LIMIT 1
        `).get(thread_id);
        if (latestMsg) {
          const previewText = String(latestMsg.content || '').trim()
            || ({ image: '[Ảnh]', video: '[Video]', voice: '[Tin nhắn thoại]', file: '[Tệp]', call: 'Cuộc gọi' }[String(latestMsg.media_type || '').toLowerCase()])
            || (latestMsg.attachment_id || latestMsg.media_url ? '[Ảnh]' : '');
          if (previewText) {
            const iso = latestMsg.timestamp_ms > 0 ? new Date(Number(latestMsg.timestamp_ms)).toISOString() : latestMsg.created_at;
            db.prepare('UPDATE threads SET last_message = ?, last_activity = COALESCE(?, last_activity) WHERE id = ?')
              .run(previewText, iso, thread_id);
          }
        }
      }
    }
  } catch (cleanErr) {
    console.warn('[DB] Lỗi dọn dẹp tên hệ thống / chuẩn hóa sequence:', cleanErr.message);
  }

  // Drains message_queue (marker preserved for startup cleanup hash boundary)
  try {
    db.prepare(`
      UPDATE threads
      SET contact_name = TRIM(last_message),
          last_message = NULL
      WHERE inbox_folder IN ('MESSAGE_REQUEST_POSSIBLE', 'MESSAGE_REQUEST_SPAM')
        AND LOWER(TRIM(COALESCE(contact_name, ''))) IN ('message request', 'message requests', 'new message request', 'new message requests', 'tin nhắn chờ', 'tin nhắn đang chờ', 'yêu cầu tin nhắn')
        AND TRIM(COALESCE(last_message, '')) != ''
        AND LENGTH(TRIM(last_message)) <= 80
    `).run();

    db.prepare(`
      DELETE FROM threads
      WHERE inbox_folder IN ('MESSAGE_REQUEST_POSSIBLE', 'MESSAGE_REQUEST_SPAM')
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id LIMIT 1)
        AND (
          LOWER(TRIM(COALESCE(last_message, ''))) IN ('message unavailable', 'tin nhắn không khả dụng', 'this message is unavailable')
          OR LOWER(TRIM(COALESCE(contact_name, ''))) IN ('message request', 'message requests', 'new message request', 'new message requests', 'tin nhắn chờ', 'tin nhắn đang chờ', 'yêu cầu tin nhắn')
        )
    `).run();

    db.prepare(`
      UPDATE threads
      SET inbox_folder = 'INBOX'
      WHERE inbox_folder IN ('MESSAGE_REQUEST_POSSIBLE', 'MESSAGE_REQUEST_SPAM')
        AND (
          source_id LIKE 'src_page_%'
          OR thread_url IS NULL
          OR (thread_url NOT LIKE '%/requests/%' AND thread_url NOT LIKE '%/spam/%')
          OR contact_name IN ('Facebook user', 'Người dùng Facebook')
          OR last_message LIKE 'Tôi:%'
          OR last_message LIKE 'Bạn:%'
          OR last_message LIKE 'You:%'
          OR last_message LIKE '%You:%'
          OR last_message LIKE '%Bạn:%'
          OR last_message LIKE '%Tôi:%'
          OR last_message LIKE 'Bạn đã gửi%'
          OR last_message LIKE 'You sent%'
          OR last_message LIKE '%to your message%'
          OR last_message LIKE '%tin nhắn của bạn%'
          OR last_message LIKE 'Draft:%'
          OR last_message LIKE 'Bản nháp:%'
          OR last_message LIKE 'You%now friends with%'
          OR last_message LIKE 'Các bạn hiện là bạn bè%'
          OR last_message LIKE 'Bạn và % đã trở thành bạn bè%'
          OR last_message LIKE 'You missed a%call%'
          OR last_message LIKE '%called you%'
          OR last_message LIKE 'Bạn đã bỏ lỡ cuộc gọi%'
          OR last_message LIKE 'Cuộc gọi nhỡ%'
          OR last_message LIKE 'This is the official chat with Meta%'
          OR contact_name IN ('Meta Business Support', 'Meta AI', 'Meta Business Agent', 'Facebook', 'Messenger')
          OR EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id AND m.is_outgoing = 1)
        )
    `).run();

    // Xóa các vỏ hội thoại rỗng không có bất kỳ tin nhắn thật hay nội dung preview nào trong Tin nhắn chờ
    // (vd các dòng rỗng 'Chưa có tin nhắn' bị quét nhầm trên trang /messages/requests)
    db.prepare(`
      DELETE FROM threads
      WHERE inbox_folder IN ('MESSAGE_REQUEST_POSSIBLE', 'MESSAGE_REQUEST_SPAM')
        AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.thread_id = threads.id LIMIT 1)
        AND NOT EXISTS (SELECT 1 FROM message_queue mq WHERE mq.thread_id = threads.id LIMIT 1)
        AND (
          last_message IS NULL
          OR TRIM(last_message) = ''
          OR TRIM(last_message) = 'Chưa có tin nhắn'
        )
    `).run();

    // Làm sạch thread_url bị dính '/requests/' hoặc '/spam/' trên tất cả các hội thoại đang nằm ở INBOX
    // để khi bấm vào hội thoại chính, Chrome không bao giờ bị điều hướng nhảy sang giao diện Tin nhắn chờ
    const dirtyInboxUrls = db.prepare(`
      SELECT id, external_thread_id, thread_url FROM threads
      WHERE COALESCE(inbox_folder, 'INBOX') = 'INBOX'
        AND (thread_url LIKE '%/messages/%requests/%' OR thread_url LIKE '%/messages/%spam/%')
    `).all();
    for (const row of dirtyInboxUrls) {
      const bare = String(row.external_thread_id || row.id || '').split(':').pop();
      if (bare) {
        db.prepare('UPDATE threads SET thread_url = ? WHERE id = ?')
          .run(`https://www.facebook.com/messages/t/${encodeURIComponent(bare)}/`, row.id);
      }
    }

    const allThreadPreviews = db.prepare('SELECT id, last_message FROM threads WHERE last_message IS NOT NULL').all();
    for (const tp of allThreadPreviews) {
      const lm = String(tp.last_message || '').trim();
      if (lm && lm !== 'Chưa có tin nhắn' && lm !== '[Đính kèm]' && lm !== '[Ảnh]' && (isSystemOrMetadataText(lm) || isSidebarActivitySummary(lm))) {
        const fallbackMsg = db.prepare(`
          SELECT content FROM messages
          WHERE thread_id = ? AND COALESCE(TRIM(content), '') != ''
          ORDER BY COALESCE(sequence_order, id) DESC, id DESC LIMIT 1
        `).get(tp.id);
        db.prepare('UPDATE threads SET last_message = ? WHERE id = ?')
          .run(fallbackMsg?.content || 'Chưa có tin nhắn', tp.id);
      }
    }

    // Đồng bộ tên thật từ threads.contact_name sang contacts.name cho các hội thoại
    // (đặc biệt hội thoại Fanpage) có contacts.name đang kẹt ở 'Khách hàng'
    db.prepare(`
      UPDATE contacts
      SET name = (SELECT t.contact_name FROM threads t WHERE t.id = contacts.thread_id)
      WHERE (
        name IS NULL
        OR TRIM(name) = ''
        OR name = 'Khách hàng'
        OR name LIKE 'Khách hàng (%'
        OR name IN ('Người dùng Facebook', 'Facebook user', 'Customer')
      )
      AND EXISTS (
        SELECT 1 FROM threads t
        WHERE t.id = contacts.thread_id
          AND t.contact_name IS NOT NULL
          AND TRIM(t.contact_name) != ''
          AND t.contact_name != 'Khách hàng'
          AND t.contact_name NOT LIKE 'Khách hàng (%'
          AND t.contact_name NOT IN ('Người dùng Facebook', 'Facebook user', 'Customer')
      )
    `).run();

    try {
      const dedupedCount = deduplicateGroupRescanMessages(db);
      if (dedupedCount > 0) {
        console.log(`[DB PostHeal] Đã dọn ${dedupedCount} bản sao tin nhắn trùng lặp (cùng họ mid / ID tạm quét lại).`);
      }
    } catch (dedupErr) {
      console.warn('[DB PostHeal] Lỗi dọn tin trùng lặp:', dedupErr?.message || dedupErr);
    }

    if (io && typeof io.emit === 'function') {
      io.emit('THREAD_LIST_UPDATED');
    }
  } catch (postHealErr) {
    console.warn('[DB PostHeal] Warning:', postHealErr.message);
  }
}

function deduplicateGroupRescanMessages(db) {
  const rows = db.prepare(`
    SELECT id, thread_id, fb_message_id, sender_name, content, is_outgoing, timestamp_ms, sequence_order
    FROM messages
    WHERE (media_url IS NULL OR TRIM(media_url) = '')
      AND attachment_id IS NULL
      AND COALESCE(media_type, 'text') = 'text'
      AND content IS NOT NULL
      AND TRIM(content) != ''
    ORDER BY thread_id ASC, COALESCE(sequence_order, id) ASC, id ASC
  `).all();
  if (!rows.length) return 0;

  const stripScope = (id) => String(id || '').replace(/::[^:]+(?::[^:]+)?$/, '');
  const isCanonicalId = (id) => /^(?:mid\.\$|\d+@(?:msgr|g\.us)\.\d+)/.test(stripScope(id));
  const isSyntheticId = (id) => /^(?:dom_|preview_|history_)/i.test(String(id || ''));
  const getBaseFamily = (id) => {
    const u = stripScope(id);
    if (!/^(?:mid\.\$|\d+@(?:msgr|g\.us)\.\d+)/.test(u)) return '';
    const base = u.replace(/__bubble_\d+$/, '');
    return base.length >= 12 ? base : '';
  };

  const toDelete = new Set();
  const senderUpgrades = new Map();

  // Pass 1: Same canonical family (mid.$X / @msgr.N after stripping ::threadId & __bubble_N) + same text/emoji
  // Note: for E2EE @msgr. anchors, consecutive 👍 in one article (__bubble_1) can be distinct real likes;
  // only collapse pure-emoji family duplicates for native mid.$ families.
  const pureEmojiRe = /^(?=[\s\S]*\p{Extended_Pictographic})[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u;
  const familyGroups = new Map();
  for (const row of rows) {
    const baseFam = getBaseFamily(row.fb_message_id);
    if (!baseFam) continue;
    const normContent = String(row.content || '').trim();
    if (pureEmojiRe.test(normContent) && !/^mid\.\$/.test(baseFam)) continue;
    const key = `${row.thread_id}\u0000${baseFam}\u0000${Number(row.is_outgoing) ? 1 : 0}\u0000${normContent}`;
    let list = familyGroups.get(key);
    if (!list) {
      list = [];
      familyGroups.set(key, list);
    }
    list.push(row);
  }

  for (const list of familyGroups.values()) {
    if (list.length <= 1) continue;
    list.sort((a, b) => {
      const aBubble = /__bubble_\d+(?:::|$)/.test(String(a.fb_message_id || '')) ? 1 : 0;
      const bBubble = /__bubble_\d+(?:::|$)/.test(String(b.fb_message_id || '')) ? 1 : 0;
      if (aBubble !== bBubble) return aBubble - bBubble;
      const aNameLen = String(a.sender_name || '').trim().length;
      const bNameLen = String(b.sender_name || '').trim().length;
      if (aNameLen !== bNameLen) return bNameLen - aNameLen;
      const aTs = Number(a.timestamp_ms || 0) || Number.MAX_SAFE_INTEGER;
      const bTs = Number(b.timestamp_ms || 0) || Number.MAX_SAFE_INTEGER;
      if (aTs !== bTs) return aTs - bTs;
      return a.id - b.id;
    });
    const winner = list[0];
    let bestSender = String(winner.sender_name || '').trim();
    for (let k = 1; k < list.length; k++) {
      const loser = list[k];
      const loserSender = String(loser.sender_name || '').trim();
      if (!Number(winner.is_outgoing) && loserSender.length > bestSender.length) {
        bestSender = loserSender;
        senderUpgrades.set(winner.id, bestSender);
      }
      toDelete.add(loser.id);
    }
  }

  // Pass 2: Synthetic temp IDs (dom_ / preview_ / history_) adjacent (±5 rows) to a canonical ID or earlier synthetic ID with identical content
  const byThread = new Map();
  for (const row of rows) {
    if (toDelete.has(row.id)) continue;
    let list = byThread.get(row.thread_id);
    if (!list) {
      list = [];
      byThread.set(row.thread_id, list);
    }
    list.push(row);
  }

  for (const list of byThread.values()) {
    for (let i = 0; i < list.length; i++) {
      const cur = list[i];
      if (toDelete.has(cur.id) || !isSyntheticId(cur.fb_message_id)) continue;
      const curContent = String(cur.content || '').trim();
      const curOut = Number(cur.is_outgoing) ? 1 : 0;
      let matchWinner = null;
      const start = Math.max(0, i - 5);
      const end = Math.min(list.length - 1, i + 5);
      for (let j = start; j <= end; j++) {
        if (j === i) continue;
        const cand = list[j];
        if (toDelete.has(cand.id)) continue;
        if ((Number(cand.is_outgoing) ? 1 : 0) !== curOut) continue;
        if (String(cand.content || '').trim() !== curContent) continue;
        if (isCanonicalId(cand.fb_message_id)) {
          matchWinner = cand;
          break;
        }
        if (isSyntheticId(cand.fb_message_id) && j < i && !matchWinner) {
          matchWinner = cand;
        }
      }
      if (matchWinner) {
        const curSender = String(cur.sender_name || '').trim();
        const winSender = String(senderUpgrades.get(matchWinner.id) || matchWinner.sender_name || '').trim();
        if (!curOut && curSender.length > winSender.length) {
          senderUpgrades.set(matchWinner.id, curSender);
        }
        toDelete.add(cur.id);
      }
    }
  }

  if (toDelete.size === 0 && senderUpgrades.size === 0) return 0;

  const delStmt = db.prepare('DELETE FROM messages WHERE id = ?');
  const updSenderStmt = db.prepare('UPDATE messages SET sender_name = ? WHERE id = ? AND is_outgoing = 0');
  const applyTx = db.transaction(() => {
    for (const [id, name] of senderUpgrades.entries()) {
      if (!toDelete.has(id)) updSenderStmt.run(name, id);
    }
    for (const id of toDelete) {
      delStmt.run(id);
    }
  });
  applyTx();
  return toDelete.size;
}

module.exports = {
  cleanupOrphanAccountsAndProfiles,
  healUnreadAndActivityTimestamps,
  runStartupDataCleanup,
  deduplicateGroupRescanMessages,
};
