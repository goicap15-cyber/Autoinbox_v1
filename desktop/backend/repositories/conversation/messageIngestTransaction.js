const crypto = require('crypto');
const {
  cleanMessageText,
  isSystemOrMetadataText,
  stripBizSentByAttribution,
  isBizSentByAttributionOnly,
  isBizFeedbackOnly,
  isCallCardChromeText,
  isStrongCallCardChromeText,
  isCallSenderHeaderName,
  normalizeCallRowContent,
} = require('../../utils/textFilter');
const { isKnownPageSystemNotice } = require('../../utils/pageSystemNotice');
const { isBlacklistedThreadId } = require('../../utils/threadGuard');
const { shared } = require('./bubbleFamilyGuard');
const {
  getDefaultDb,
  shouldCommitDirectionFlip,
  geometryFlipAllowed,
  rememberGeometryFlip,
} = shared;

function createMessageIngestMethods(ConversationRepository) {
  return {
    saveMessagesTransaction(threadId, messages = [], database = getDefaultDb()) {
    if (isBlacklistedThreadId(threadId)) return { insertedIds: [], updatedIds: [], skippedCount: 0 };
    const hasIsEditedCol = database.prepare('PRAGMA table_info(messages)').all().some((c) => c.name === 'is_edited');
    const insertMsg = database.prepare(`
      INSERT INTO messages (thread_id, fb_message_id, sender_id, sender_name, content, media_type, media_url, timestamp_ms, timestamp_source, is_outgoing, sender_role, sequence_order, direction_status, created_at, reply_to_text${hasIsEditedCol ? ', is_edited' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${hasIsEditedCol ? ', ?' : ''})
      ON CONFLICT(thread_id, fb_message_id) DO UPDATE SET
        sender_id = CASE WHEN excluded.direction_status = 'confirmed' THEN excluded.sender_id ELSE messages.sender_id END,
        sender_name = CASE
          WHEN excluded.direction_status = 'confirmed' AND excluded.is_outgoing = 1 THEN NULL
          WHEN messages.sender_name IS NOT NULL AND TRIM(messages.sender_name) <> ''
               AND (excluded.sender_name IS NULL OR LENGTH(TRIM(excluded.sender_name)) < LENGTH(TRIM(messages.sender_name)))
            THEN messages.sender_name
          ELSE COALESCE(NULLIF(TRIM(excluded.sender_name), ''), messages.sender_name)
        END,
        content = CASE WHEN excluded.content IS NOT NULL AND excluded.content <> '' THEN excluded.content ELSE messages.content END,
        media_type = CASE WHEN excluded.media_type IS NOT NULL AND excluded.media_type <> 'text' THEN excluded.media_type ELSE messages.media_type END,
        media_url = CASE WHEN messages.attachment_id IS NOT NULL AND messages.media_url IS NOT NULL THEN messages.media_url ELSE COALESCE(excluded.media_url, messages.media_url) END,
        -- Một lần quét lại thiếu thông tin thời gian (ts <= 0) không được xóa
        -- timestamp đã lưu - tin cũ bị "mất thời gian" sẽ bị normalize xếp nhầm ngày.
        -- Quét lại cũng không được đẩy timestamp đã lưu tiến lên: DOM/sidebar
        -- quét tin cũ vẫn mount dán giờ quan sát (Date.now()) làm bubble cũ
        -- rơi xuống dưới tin mới hơn. Chỉ điền giờ cho hàng chưa có giờ, hoặc
        -- nhận giờ thật đến SỚM hơn (tự lành row trước đây bị dán giờ quét).
        -- created_at giữ nguyên giá trị lúc insert (đồng hồ đối chiếu echo).
        timestamp_ms = CASE
          WHEN messages.media_type = 'call' AND excluded.timestamp_ms > 0
            AND excluded.timestamp_source IN ('facebook_payload', 'facebook_timestamp') THEN excluded.timestamp_ms
          WHEN messages.timestamp_ms IS NULL OR messages.timestamp_ms <= 0
            THEN CASE WHEN excluded.timestamp_ms > 0 THEN excluded.timestamp_ms ELSE messages.timestamp_ms END
          WHEN excluded.timestamp_ms > 0 AND excluded.timestamp_ms < messages.timestamp_ms THEN excluded.timestamp_ms
          ELSE messages.timestamp_ms END,
        timestamp_source = CASE
          WHEN messages.media_type = 'call' AND excluded.timestamp_ms > 0
            AND excluded.timestamp_source IN ('facebook_payload', 'facebook_timestamp') THEN excluded.timestamp_source
          WHEN messages.timestamp_ms IS NULL OR messages.timestamp_ms <= 0
            THEN CASE WHEN excluded.timestamp_ms > 0 THEN excluded.timestamp_source ELSE messages.timestamp_source END
          WHEN excluded.timestamp_ms > 0 AND excluded.timestamp_ms < messages.timestamp_ms THEN excluded.timestamp_source
          ELSE messages.timestamp_source END,
        is_outgoing = CASE WHEN excluded.direction_status = 'confirmed' THEN excluded.is_outgoing ELSE messages.is_outgoing END,
        sender_role = CASE WHEN excluded.direction_status = 'confirmed' THEN excluded.sender_role ELSE messages.sender_role END,
        -- Once a bubble is stored its visible position is immutable. A later
        -- partial DOM/history scan may have a different local index and must
        -- not move that existing text.
        sequence_order = messages.sequence_order,
        direction_status = CASE WHEN excluded.direction_status = 'confirmed' THEN 'confirmed' ELSE messages.direction_status END,
        -- H5 (2026-11-09): quote reply chỉ ĐIỀN khi row chưa có - quét lại
        -- không được ghi đè quote đã lưu.
        reply_to_text = COALESCE(NULLIF(TRIM(COALESCE(messages.reply_to_text, '')), ''), excluded.reply_to_text)${hasIsEditedCol ? ',\n        is_edited = MAX(COALESCE(messages.is_edited, 0), COALESCE(excluded.is_edited, 0))' : ''}
    `);
    const transaction = database.transaction((msgs) => {
      const result = { insertedIds: [], updatedIds: [], skippedCount: 0, absorbedPreviewCount: 0 };
      // Base mid.$X và các bản render lại mid.$X__bubble_N có thể vào CÙNG một
      // batch: guard bubble phía dưới chỉ soi DB nên không thấy base chưa được
      // lưu -> cả ba row đều insert (reproduce 2026-11-03: Dkkskkss/Kaskkss/
      // Hhhgggh mỗi tin ×3). Soi trước cả batch để bubble hoãn/làm đại diện.
      const batchBaseIds = new Set();
      const batchCallStamps = [];
      for (const m of msgs) {
        const id = String(m.fb_message_id || m.messageId || m.client_message_id || '');
        if (/^mid\.\$/.test(id) && !/__bubble_\d+$/.test(id)) batchBaseIds.add(id);
        // F2: family/giờ các row call trong cùng batch - lá chrome thẻ call có
        // thể đến TRƯỚC base, lookup DB lúc đó chưa thấy.
        if ((m.media_type || '') === 'call') {
          const callFamily = String(id).replace(/__bubble_\d+$/, '');
          if (callFamily) batchCallStamps.push({ familyId: callFamily, ts: Number(m.timestamp_ms || m.timestamp || 0) });
        }
      }
      const pendingBubbleMerges = new Map();
      // H1: bộ tên thành viên nhóm của thread — rỗng/1-1 thì gate tên tắt.
      const groupMemberNames = ConversationRepository.getGroupMemberNameSet(threadId, database);
      let ownAccountNameNorm = '';
      try {
        const threadAccountRow = database.prepare(`
          SELECT a.id AS account_id, a.name AS account_name
          FROM threads t
          JOIN accounts a ON a.id = t.account_id
          WHERE t.id = ?
          LIMIT 1
        `).get(threadId);
        ownAccountNameNorm = String(threadAccountRow?.account_name || '').trim().toLocaleLowerCase('vi-VN');
      } catch (_) {}
      // Nội dung tin thật chiều VÀO đã được xác nhận trong thread (insert/
      // update) - cuối transaction dùng để hấp thụ preview mồ côi cùng nội
      // dung (Fix A 2026-11-09). Chỉ thu cho stableId KHÔNG phải preview để
      // batch preview (server.js) không tự hấp thụ chính nó.
      const incomingAbsorbContents = [];
      for (const msg of msgs) {
        const rawSenderHeaderCandidate = String(msg.member_name || msg.sender_name || '').trim();
        const senderIsCallHeader = isCallSenderHeaderName(rawSenderHeaderCandidate);
        let isOutgoing = msg.is_outgoing === true || msg.is_outgoing === 1 ? 1 : 0;
        const msgDirectionEvidence = String(msg.direction_evidence || '').toLowerCase();
        if (isOutgoing === 0
          && ownAccountNameNorm
          && msgDirectionEvidence !== 'avatar'
          && msgDirectionEvidence !== 'geometry'
          && rawSenderHeaderCandidate.toLocaleLowerCase('vi-VN') === ownAccountNameNorm) {
          isOutgoing = 1;
        }
        if (senderIsCallHeader && /(?:missed|nhỡ|bỏ\s*lỡ)/iu.test(rawSenderHeaderCandidate)) {
          isOutgoing = 0;
        }
        const directionStatus = msg.direction_status === 'pending' || msg.directionStatus === 'pending'
          ? 'pending'
          : 'confirmed';
        const senderId = msg.sender_id || msg.sender || (isOutgoing ? String(msg.account_id || 'SYSTEM') : 'CONTACT');
        // Tên thành viên thật trong hội thoại NHÓM - extension chỉ điền
        // member_name khi giải được từ aria-label tin (không bao giờ là tên nhóm hay tiêu đề card cuộc gọi).
        const memberName = (!isOutgoing && msg.member_name && !isCallSenderHeaderName(msg.member_name))
          ? String(msg.member_name).trim() || null
          : null;
        // H5 (2026-11-09): quote reply do background.js history sync extract
        // (msg.reply_quote_text) - batch từng bỏ qua trường này nên tin rep
        // lần đầu bắt bằng quét lại mất "Trả lời tin nhắn của X".
        const replyQuoteText = String(msg.reply_quote_text || msg.reply_to_text || '').replace(/\s+/g, ' ').trim().slice(0, 500) || null;
        const senderRole = isOutgoing ? 'operator' : 'customer';
        const observedSequence = Number.isFinite(Number(msg.sequence_order ?? msg.dom_order))
          ? Number(msg.sequence_order ?? msg.dom_order)
          : null;
        let stableId = msg.fb_message_id || msg.messageId || msg.client_message_id || ConversationRepository.fingerprint(threadId, msg);
        const rawObservedTs = Number(msg.timestamp_ms || msg.timestamp || 0);
        const snowflakeTs = ConversationRepository.extractSnowflakeTimestampMs(stableId);
        let observedTimestampMs = (Number.isFinite(rawObservedTs) && rawObservedTs > 0 && rawObservedTs <= Date.now() + 60000) ? rawObservedTs : 0;
        let observedTimestampSource = msg.timestamp_source || 'sync';
        if (snowflakeTs > 0 && (observedTimestampMs <= 0 || ['realtime_fallback', 'facebook_label', 'dom_clock_order', 'dom_order', 'unknown', 'sync'].includes(observedTimestampSource))) {
          observedTimestampMs = snowflakeTs;
          observedTimestampSource = 'facebook_payload';
        }
        let content = msg.content ?? msg.text ?? msg.cleaned ?? null;
        let mediaType = msg.media_type || (msg.media_url ? 'image' : 'text');
        const mediaUrl = msg.media_url || null;
        if (senderIsCallHeader && !mediaUrl && (mediaType === 'text' || !mediaType)) {
          mediaType = 'call';
          const durMatch = String(content || '').match(/^\s*(\d{1,3})\s*(giây|phút|giờ|secs?|seconds?|mins?|minutes?|hrs?|hours?)\s*$/iu);
          const baseCallLabel = normalizeCallRowContent(rawSenderHeaderCandidate);
          if (durMatch && !/(?:nhỡ|bỏ\s*lỡ)/iu.test(baseCallLabel)) {
            const u = durMatch[2].toLowerCase();
            const vnUnit = /^s/.test(u) || u === 'giây' ? 'giây' : (/^m/.test(u) || u === 'phút' ? 'phút' : 'giờ');
            content = `${baseCallLabel} • ${durMatch[1]} ${vnUnit}`;
          } else {
            content = baseCallLabel;
          }
        } else if (mediaType === 'call') {
          content = normalizeCallRowContent(content);
        }
        if (mediaType === 'video' && content) {
          if (/^\s*\d{1,2}(?::\d{2}){1,2}\s*\/\s*\d{1,2}(?::\d{2}){1,2}\s*$/i.test(content) ||
              /^\s*\d{1,2}:\d{2}\s*$/i.test(content) ||
              content.trim().toLowerCase() === 'video') {
            content = null;
          }
        }
        const rawLiteralContent = String(content || '').trim();
        const isVerifiedLiteralStatus = Boolean(
          msg.is_verified_literal
          && /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i.test(rawLiteralContent)
        );
        let cleanedContent = isVerifiedLiteralStatus ? rawLiteralContent : cleanMessageText(content);
        if ((mediaUrl || (mediaType && mediaType !== 'text')) && cleanedContent) {
          const capLow = cleanedContent.trim().toLocaleLowerCase('vi-VN');
          const badCaps = [memberName, msg.sender_name, msg.contact_name, 'tôi', 'bạn', 'you', 'bệnh viện']
            .map((v) => String(v || '').trim().toLocaleLowerCase('vi-VN'))
            .filter(Boolean);
          if (badCaps.includes(capLow)) cleanedContent = '';
        }
        const rawUnrestoredRe = /^(?:Enter,\s*|Nhập,\s*)?(?:Messages?\s+(?:not\s+restored|are\s+missing|is\s+missing|unavailable|cannot\s+be\s+displayed)|This\s+message\s+(?:was\s+not\s+restored|is\s+unavailable)|Couldn['’]t\s+restore\s+messages?|Unable\s+to\s+restore\s+messages?|Missing\s+messages?|Missing\s+chat\s+history|Some\s+messages\s+are\s+missing|Không\s+khôi\s+phục\s+được\s+tin\s+nhắn|Thiếu\s+tin\s+nhắn|Thiếu\s+lịch\s+sử\s+chat.*)\.?$/iu;
        if (!mediaUrl && !msg.attachment_id && mediaType !== 'call' && rawUnrestoredRe.test(String(msg.content || '').trim())) {
          result.skippedCount += 1;
          continue;
        }
        if (!mediaUrl && (mediaType === 'text' || !mediaType) && (!cleanedContent || (!isVerifiedLiteralStatus && isSystemOrMetadataText(cleanedContent)) || cleanedContent === 'Đang tải...')) {
          result.skippedCount += 1;
          continue;
        }
        content = cleanedContent;
        // Chặn triệt để nút Like giả ('👍') sinh ra từ sub-row avatar/timestamp của cùng
        // một [data-message-id] có tin nhắn chữ thật (vd base='Alo', __bubble_2='👍').
        // Một message ID gốc của Facebook KHÔNG BAO GIỜ vừa là câu chữ vừa là nhãn dán 👍.
        const bubbleFamilyBaseId = String(stableId || '').replace(/__bubble_\d+$/, '');
        const isBubbleLeafId = /__bubble_\d+$/.test(String(stableId || ''));
        // Chặn nhân bản __bubble_1..N cho tin thuần ảnh/video không có caption chữ
        // khi row gốc (base hoặc base_media) đã tồn tại trong cùng hội thoại hoặc cùng batch.
        if (isBubbleLeafId && bubbleFamilyBaseId.length >= 10 && !content && ['image', 'video'].includes(String(mediaType || '').toLowerCase())) {
          const batchHasBaseMedia = batchBaseIds.has(bubbleFamilyBaseId) || batchBaseIds.has(`${bubbleFamilyBaseId}_media`)
            || messages.some((other) => {
              const oid = String(other?.fb_message_id || other?.messageId || '');
              return (oid === bubbleFamilyBaseId || oid === `${bubbleFamilyBaseId}_media`) && oid !== stableId;
            });
          const dbHasBaseMedia = !batchHasBaseMedia && Boolean(
            database.prepare(`
              SELECT 1 FROM messages
              WHERE thread_id = ?
                AND (fb_message_id = ? OR fb_message_id = ? || '_media')
                AND media_type = ?
              LIMIT 1
            `).get(threadId, bubbleFamilyBaseId, bubbleFamilyBaseId, mediaType)
          );
          if (batchHasBaseMedia || dbHasBaseMedia) {
            result.skippedCount += 1;
            continue;
          }
        }
        if (bubbleFamilyBaseId && bubbleFamilyBaseId.length >= 10) {
          if (content === '👍' && isBubbleLeafId) {
            const batchHasNonThumbSibling = messages.some((other) => {
              const otherId = String(other?.fb_message_id || other?.messageId || '');
              if (!otherId || otherId === stableId) return false;
              if (otherId.replace(/__bubble_\d+$/, '') !== bubbleFamilyBaseId) return false;
              const otherRaw = cleanMessageText(String(other?.content || '').trim());
              return Boolean(otherRaw && otherRaw !== '👍');
            });
            const dbHasNonThumbSibling = !batchHasNonThumbSibling && Boolean(
              database.prepare(`
                SELECT 1 FROM messages
                WHERE thread_id = ?
                  AND (fb_message_id = ? OR fb_message_id LIKE ? || '__bubble_%')
                  AND content IS NOT NULL AND TRIM(content) != '' AND TRIM(content) != '👍'
                LIMIT 1
              `).get(threadId, bubbleFamilyBaseId, bubbleFamilyBaseId)
            );
            if (batchHasNonThumbSibling || dbHasNonThumbSibling) {
              result.skippedCount += 1;
              continue;
            }
          } else if (content && content !== '👍') {
            database.prepare(`
              DELETE FROM messages
              WHERE thread_id = ?
                AND fb_message_id LIKE ? || '__bubble_%'
                AND TRIM(content) = '👍'
            `).run(threadId, bubbleFamilyBaseId);
          }
        }
        // H1 (2026-11-09): nhãn tên thành viên nhóm bị parser nhặt thành tin
        // (content trùng tên, member_name rỗng) — chặn đối xứng cổng realtime.
        if (!mediaUrl && (mediaType === 'text' || !mediaType)
          && ConversationRepository.isGroupSenderNameLabelRow({
            content,
            memberName,
            isOutgoing: isOutgoing === 1,
            mediaType,
            mediaUrl,
            clientMessageId: msg.client_message_id || null,
            sentByAgent: msg.sent_by_agent || null,
            memberNames: groupMemberNames
          })) {
          result.skippedCount += 1;
          continue;
        }
        // F2 (2026-11-09): row call - nội dung là nhãn card FB ('Call back',
        // '9 secs', '2:22 PM'), không bao giờ là tin người dùng gõ -> chuẩn
        // hóa thành nhãn CRM đọc được ngay từ cổng vào.
        if (mediaType === 'call') {
          content = normalizeCallRowContent(content);
        } else if (!mediaUrl && (mediaType === 'text' || !mediaType) && isCallCardChromeText(content)) {
          // Lá chrome thẻ cuộc gọi ("Call back"/duration/tiêu đề card) do
          // observer DOM nhặt nhầm: chỉ bỏ qua khi CÓ bằng chứng call row -
          // cùng family mid (base đã lưu trong DB hoặc cùng batch) HOẶC call
          // row lân cận ±10 phút trong thread. 'Gọi lại' trần không có family
          // thì sống (khách thật có thể gõ sau cuộc gọi nhỡ).
          const callFamilyId = String(stableId).replace(/__bubble_\d+$/, '');
          const callBaseRow = callFamilyId.length >= 12
            ? database.prepare(`
                SELECT id, content, is_outgoing FROM messages
                WHERE thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE '%.' || ?)
                  AND media_type = 'call'
                ORDER BY id DESC LIMIT 1
              `).get(threadId, callFamilyId, callFamilyId) || null
            : null;
          const sameBatchCall = batchCallStamps.find((c) => c.familyId === callFamilyId) || null;
          let nearbyCallRow = null;
          if (!callBaseRow && !sameBatchCall && observedTimestampMs > 0) {
            nearbyCallRow = database.prepare(`
              SELECT id, content, is_outgoing FROM messages
              WHERE thread_id = ? AND media_type = 'call' AND timestamp_ms > 0
                AND ABS(timestamp_ms - ?) <= 600000
              LIMIT 1
            `).get(threadId, observedTimestampMs) || null;
          }
          const nearbyBatchCall = (!callBaseRow && !sameBatchCall && !nearbyCallRow)
            ? batchCallStamps.find((c) => c.ts > 0 && observedTimestampMs > 0
                && Math.abs(c.ts - observedTimestampMs) <= 600000) || null
            : null;
          const leafIsStrongChrome = isStrongCallCardChromeText(content);
          if (callBaseRow || sameBatchCall || ((nearbyCallRow || nearbyBatchCall) && leafIsStrongChrome)) {
            if (callBaseRow) {
              const mappedCallContent = normalizeCallRowContent(callBaseRow.content);
              if (mappedCallContent && mappedCallContent !== String(callBaseRow.content || '')) {
                database.prepare('UPDATE messages SET content = ? WHERE id = ?').run(mappedCallContent, callBaseRow.id);
              }
            }
            result.skippedCount += 1;
            continue;
          }
        }
        // History crawlers can label an operator bubble as CONTACT/current_user.
        // The existing outgoing row is authoritative; reject that incoming
        // history observation before it reaches INSERT/UPSERT. CHỈ áp cho row
        // TỔNG HỢP (dom_/history_/__bubble_): row mang mid thật được khớp theo
        // fb_message_id + hysteresis spec 019 ở dưới. Check text cũ vô thời hạn
        // đã nuốt tin thật của khách trùng text (hoa/thường) với tin operator
        // trong 100 tin gần nhất (reproduce 2026-10-07: "Alo" của khách biến
        // mất khỏi history vì operator từng gửi "alo").
        const historySource = String(msg.source || msg.timestamp_source || '').toLowerCase();
        const observedId = String(msg.fb_message_id || msg.messageId || '');
        const isHistoryObservation = historySource.includes('history') || historySource.includes('dom_')
          || historySource === 'facebook_label'
          || /(?:__bubble_\d+|^dom_|^history_)/i.test(observedId);
        const isSyntheticObservation = /^dom_|^history_/.test(observedId) || /__bubble_\d+/.test(observedId);
        // MIỄN TRỪ emoji-thuần: khach/operator nhắn lặp 👍 là bình thường,
        // drop theo text đã nuốt like của khách vì operator từng gửi 👍
        // (reproduce 2026-10-07 14:06).
        const isPureEmojiContent = /^(?=[\s\S]*\p{Extended_Pictographic})[\p{Extended_Pictographic}\uFE0F\u200D\s]+$/u.test(String(content || ''));
        if (!isOutgoing && isHistoryObservation && isSyntheticObservation && mediaType === 'text'
          && !isPureEmojiContent
          && ConversationRepository.hasMatchingOutgoingText(threadId, content, database)) {
          result.skippedCount += 1;
          continue;
        }
        const observedCreatedAt = msg.created_at || (observedTimestampMs > 0 ? new Date(observedTimestampMs).toISOString() : new Date().toISOString());
        // Mid rút gọn hai chiều: DOM thỉnh thoảng chỉ trả PHẦN SỐ của mid
        // (7513...925) thay vì dạng đầy đủ 100066...@msgr.7513...925 -> CÙNG
        // một tin bị lưu 2 row như 2 mid khác nhau (reproduce 2026-10-07
        // 15:14-15:16: like/'ảo vậy' của operator nhân đôi, 1 bản sai chiều).
        if (/^[0-9]{10,25}$/.test(stableId)) {
          const prefixedTwin = database.prepare(
            "SELECT fb_message_id FROM messages WHERE thread_id = ? AND fb_message_id LIKE '%.' || ? LIMIT 1"
          ).get(threadId, stableId);
          if (prefixedTwin?.fb_message_id) stableId = prefixedTwin.fb_message_id;
        } else {
          const digitsSuffix = String(stableId).match(/\.([0-9]{10,25})$/);
          if (digitsSuffix) {
            const bareTwin = database.prepare(
              'SELECT id FROM messages WHERE thread_id = ? AND fb_message_id = ? LIMIT 1'
            ).get(threadId, digitsSuffix[1]);
            if (bareTwin) {
              database.prepare('UPDATE messages SET fb_message_id = ? WHERE id = ?').run(stableId, bareTwin.id);
            }
          }
        }
        // Pending outgoing bị tổng hợp id mid.X__bubble_N với anchor CŨ (quét
        // lại gắn nhầm article cũ cách xa): bản thật tự vào DB bằng mid riêng
        // vài giây sau, nên bỏ bản tổng hợp - nếu không sẽ thành row ma trùng
        // lặp mà heal 2c không với tới (ts lệch quá cửa sổ 2s, reproduce
        // 2026-10-08 18:33: alo tái dùng mid 10/06).
        if (isOutgoing && /__bubble_\d+$/.test(String(stableId))
          && mediaType === 'text' && !mediaUrl
          && !isPureEmojiContent) {
          const outgoingBubbleFamilyId = String(stableId).replace(/__bubble_\d+$/, '');
          const outgoingBubbleBase = outgoingBubbleFamilyId.length >= 12
            ? database.prepare(`
                SELECT content, timestamp_ms FROM messages
                WHERE thread_id = ? AND (fb_message_id = ? OR fb_message_id LIKE '%.' || ?)
                ORDER BY id DESC LIMIT 1
              `).get(threadId, outgoingBubbleFamilyId, outgoingBubbleFamilyId)
            : null;
          if (outgoingBubbleBase
            && String(outgoingBubbleBase.content || '').trim() === String(content || '').trim()
            && Math.abs(observedTimestampMs - Number(outgoingBubbleBase.timestamp_ms || 0)) > 60000) {
            result.skippedCount += 1;
            continue;
          }
        }
        // mid.$X__bubble_N là id FB-native: FB tự gắn suffix khi render LẠI
        // đúng tin mid.$X - nếu row gốc đã có trong thread thì observation này
        // không được thành row thứ hai; text thật từ bản render sau hợp nhất
        // vào row gốc (reproduce 2026-10-05→07: 16 tin nhóm bị tách đôi, row
        // gốc dán nhầm tên người gửi còn text thật nằm dưới id __bubble_N).
        // Cắt hậu tố ::threadId trước khi so họ mid để nick thứ 2 cùng nhóm
        // (vd Minh Trang Bình & Ngọc Khánh) không bị nhân bản x2/x3.
        const unscopedStableIdForFamily = String(stableId || '').replace(/::[^:]+(?::[^:]+)?$/, '');
        if (/^(?:mid\.\$|\d+@msgr\.\d+)/.test(unscopedStableIdForFamily)) {
          const bubbleFamilyId = unscopedStableIdForFamily.replace(/__bubble_\d+$/, '');
          const incomingText = String(content || '').trim();
          const isIncomingLinkCardFile = /\.(?:mp4|mov|avi|mkv|png|jpe?g|pdf|docx?|xlsx?|zip|rar)$/i.test(incomingText);
          const isNativeMidFamily = /^mid\.\$/.test(bubbleFamilyId);
          if (bubbleFamilyId.length >= 12 && incomingText && (!isPureEmojiContent || isNativeMidFamily) && mediaType === 'text' && !mediaUrl) {
            const likeEscFam = bubbleFamilyId.replace(/[_%]/g, (c) => `\\${c}`);
            const familyRows = database.prepare(`
              SELECT id, fb_message_id, content, media_url, sender_name FROM messages
              WHERE thread_id = ?
                AND (
                  fb_message_id = ?
                  OR fb_message_id LIKE ? ESCAPE '\\'
                  OR fb_message_id LIKE ? ESCAPE '\\'
                )
              ORDER BY id ASC
            `).all(threadId, bubbleFamilyId, `${likeEscFam}::%`, `${likeEscFam}__bubble_%`);
            let handledByFamily = false;
            for (const famRow of familyRows) {
              const famText = String(famRow.content || '').trim();
              if (!famText) continue;
              if (famText === incomingText) {
                stableId = famRow.fb_message_id;
                handledByFamily = true;
                break;
              }
              if (isPureEmojiContent) continue;
              const isFamLinkCardFile = /\.(?:mp4|mov|avi|mkv|png|jpe?g|pdf|docx?|xlsx?|zip|rar)$/i.test(famText);
              if ((famText.length > incomingText.length && famText.includes(incomingText) && incomingText.length >= 6)
                || (isIncomingLinkCardFile && /(?:https?:\/\/|drive\.google\.com|docs\.google\.com)/i.test(famText))) {
                result.skippedCount += 1;
                handledByFamily = 'skip';
                break;
              }
              if ((incomingText.length > famText.length && incomingText.includes(famText) && famText.length >= 6)
                || (isFamLinkCardFile && /(?:https?:\/\/|drive\.google\.com|docs\.google\.com)/i.test(incomingText))) {
                database.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, famRow.id);
                stableId = famRow.fb_message_id;
                handledByFamily = true;
                break;
              }
            }
            if (handledByFamily === 'skip') continue;
          }
        }
        // Media occurrences are not duplicate text leaves: keep their IDs and
        // payloads even when a native text/base row is present in this batch.
        const unscopedStableId = String(stableId || '').replace(/::[^:]+(?::[^:]+)?$/, '');
        if (/^mid\.\$/.test(unscopedStableId) && /__bubble_\d+$/.test(unscopedStableId)
          && mediaType === 'text' && !mediaUrl) {
          const bubbleFamilyId = unscopedStableId.replace(/__bubble_\d+$/, '');
          const scopedBubbleFamilyId = `${bubbleFamilyId}::${threadId}`;
          const bubbleFamilyBase = bubbleFamilyId.length >= 12
            ? database.prepare(`
                SELECT id, content, media_url, sender_name, reply_to_text FROM messages
                WHERE thread_id = ? AND fb_message_id IN (?, ?)
                LIMIT 1
              `).get(threadId, bubbleFamilyId, scopedBubbleFamilyId)
            : null;
          if (bubbleFamilyBase) {
            const baseText = String(bubbleFamilyBase.content || '').trim();
            const incomingText = String(content || '').trim();
            const baseSender = String(bubbleFamilyBase.sender_name || memberName || '').trim();
            const isBaseEmptyOrSenderHeader = !baseText
              || (baseSender && baseText.toLowerCase() === baseSender.toLowerCase());
            if (baseText === incomingText || isBaseEmptyOrSenderHeader) {
              if (incomingText && baseText !== incomingText) {
                database.prepare('UPDATE messages SET content = ? WHERE id = ?').run(content, bubbleFamilyBase.id);
              }
              if (mediaUrl && !bubbleFamilyBase.media_url) {
                database.prepare('UPDATE messages SET media_url = ? WHERE id = ?').run(mediaUrl, bubbleFamilyBase.id);
              }
              // H5 (2026-11-09): quote của lá phải chảy vào base trước khi lá bị
              // skip (cả 2 nhánh skip: trùng content lẫn base shell), nếu không
              // mất "Trả lời tin nhắn của X" (reproduce "chuển luôn nhe s"
              // thread ORDER MEDIA).
              if (replyQuoteText && !String(bubbleFamilyBase.reply_to_text || '').trim()) {
                database.prepare('UPDATE messages SET reply_to_text = ? WHERE id = ?').run(replyQuoteText, bubbleFamilyBase.id);
              }
              if (memberName) {
                database.prepare("UPDATE messages SET sender_name = COALESCE(NULLIF(TRIM(sender_name), ''), ?) WHERE id = ? AND is_outgoing = 0")
                  .run(memberName, bubbleFamilyBase.id);
              }
              result.skippedCount += 1;
              continue;
            }
            // Nếu bubbleFamilyBase đã chứa nội dung tin nhắn thật KHÁC với
            // incomingText, đây là bong bóng thứ N thật trong cùng article
            // mid.$X -> giữ nguyên stableId (mid.$X__bubble_N) để không mất tin
            // (upstream v1.0.26). Lá tự mang quote qua INSERT; downstream cấp
            // slot __bubble_N trống hoặc trỏ về row trùng text trong family.
          } else if (bubbleFamilyId.length >= 12 && pendingBubbleMerges.has(bubbleFamilyId)) {
            const stash = pendingBubbleMerges.get(bubbleFamilyId);
            if (!stash.content && content) stash.content = content;
            if (!stash.mediaUrl && mediaUrl) stash.mediaUrl = mediaUrl;
            if (!stash.memberName && memberName) stash.memberName = memberName;
            if (!stash.replyQuoteText && replyQuoteText) stash.replyQuoteText = replyQuoteText;
            result.skippedCount += 1;
            continue;
          } else if (bubbleFamilyId.length >= 12 && batchBaseIds.has(bubbleFamilyId)) {
            // Base cùng batch nhưng chưa xử lý xong: hoãn bubble lại, giải
            // quyết sau vòng lặp khi base đã nằm trong DB (hoặc đã bị guard bỏ).
            pendingBubbleMerges.set(bubbleFamilyId, {
              content, mediaUrl, mediaType,
              senderId, memberName,
              isOutgoing,
              directionStatus,
              replyQuoteText,
              timestampMs: observedTimestampMs,
              timestampSource: observedTimestampSource,
              createdAt: observedCreatedAt
            });
            continue;
          } else if (bubbleFamilyId.length >= 12) {
            // Không có base đâu cả (DB lẫn batch): bubble đầu tiên làm đại
            // diện dưới id base, đồng thời đánh dấu vào batchBaseIds để các
            // bubble tiếp theo trong cùng article giữ nguyên __bubble_2, __bubble_3.
            stableId = bubbleFamilyId;
            batchBaseIds.add(bubbleFamilyId);
          }
        }
        // Otid thuần số + out=0: đối xứng guard WS — otid do client MÌNH sinh
        // khi gửi; khách đến luôn mang <uid>@msgr.N / mid.$. Mid rút gọn của
        // khách đã được ghép về dạng đầy đủ ở trên nên không dính guard này
        // (reproduce 2026-10-09: "sdsdsd" nhắn tay hiện bản sao bên trái khách).
        if (!isOutgoing && /^[0-9]{15,19}(?:__bubble_\d+)?$/.test(String(stableId))
          && mediaType === 'text' && !mediaUrl && !isPureEmojiContent) {
          result.skippedCount += 1;
          continue;
        }
        let existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, stableId);
        if (existing && mediaType === 'text' && !mediaUrl && content) {
            // Cùng threadId + cùng stableId nhưng nội dung text KHÁC nhau hoàn toàn
            // (do nhiều bong bóng liên tiếp trong 1 article dùng chung data-message-id):
            // tách sang slot __bubble_N để không ghi đè mất bong bóng trước đó.
            const existingText = String(existing.content || '').trim();
            const newText = String(content || '').trim();
            const existingSender = String(existing.sender_name || memberName || '').trim();
            const isExistingSenderHeader = existingSender && existingText.toLowerCase() === existingSender.toLowerCase();
            const isEditedUpdate = msg.is_edited === true || Number(msg.is_edited) === 1;
            if (existingText && newText && existingText !== newText && !isExistingSenderHeader && !isEditedUpdate
              && !/^sidebar_preview_|^pending_/.test(String(stableId))) {
              const baseFamilyId = String(stableId).replace(/__bubble_\d+$/, '');
              const likeEsc = baseFamilyId.replace(/[_%]/g, (c) => `\\${c}`);
              const sameTextInFamily = database.prepare(`
                SELECT fb_message_id FROM messages
                WHERE thread_id = ?
                  AND (fb_message_id = ? OR fb_message_id LIKE ? ESCAPE '\\')
                  AND TRIM(COALESCE(content, '')) = ?
                LIMIT 1
              `).get(threadId, baseFamilyId, `${likeEsc}__bubble_%`, newText);
              if (sameTextInFamily) {
                stableId = sameTextInFamily.fb_message_id;
                existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, stableId);
              } else {
                for (let bIdx = 1; bIdx <= 50; bIdx += 1) {
                  const candidateBubbleId = `${baseFamilyId}__bubble_${bIdx}`;
                  const slotTaken = database.prepare('SELECT 1 FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, candidateBubbleId);
                  if (!slotTaken) {
                    stableId = candidateBubbleId;
                    existing = null;
                    break;
                  }
                }
              }
            }
          }
        let promotedSidebarPreview = false;
        // If the incoming message has an official fb_message_id but the DB only
        // knows a pending_client_* placeholder, upgrade the pending row in-place
        // so all downstream UPSERT logic finds the right existing record and does
        // NOT insert a second row.
        if (!existing && msg.fb_message_id && msg.client_message_id
          && String(msg.client_message_id).startsWith('pending_')) {
          try {
            const upgradeInfo = database.prepare(
              'SELECT fb_message_id FROM messages WHERE thread_id = ? AND fb_message_id = ? AND is_outgoing = 1 LIMIT 1'
            ).get(threadId, String(msg.client_message_id));
            if (upgradeInfo) {
              database.prepare(
                'UPDATE messages SET fb_message_id = ?, delivery_status = COALESCE(NULLIF(delivery_status, \'pending\'), \'sent\') WHERE thread_id = ? AND fb_message_id = ?'
              ).run(String(msg.fb_message_id), threadId, String(msg.client_message_id));
              stableId = String(msg.fb_message_id);
              existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE fb_message_id = ?').get(stableId);
            }
          } catch (_) { /* non-fatal: fall through to normal insert path */ }
        }
        if (!existing && isOutgoing && msg.fb_message_id) {
          try {
            const cleanedFbId = String(msg.fb_message_id)
              .replace(/::[^:]+$/, '')
              .replace(/_media$/, '')
              .replace(/__bubble_\d+$/, '')
              .trim();
            const bareSfMatch = cleanedFbId.match(/^(?:\d+@(?:msgr|g\.us)\.)?(\d{15,21})$/);
            const bareSf = bareSfMatch ? bareSfMatch[1] : null;
            if (bareSf) {
              const sfCandidate = database.prepare(`
                SELECT id, fb_message_id FROM messages
                WHERE thread_id = ? AND is_outgoing = 1
                  AND (fb_message_id = ? OR fb_message_id LIKE '%@msgr.' || ?)
                ORDER BY id DESC LIMIT 1
              `).get(threadId, bareSf, bareSf);
              if (sfCandidate) {
                if (String(msg.fb_message_id).includes('@msgr.') && !String(sfCandidate.fb_message_id).includes('@msgr.')) {
                  database.prepare('UPDATE OR IGNORE messages SET fb_message_id = ? WHERE id = ?')
                    .run(String(msg.fb_message_id), sfCandidate.id);
                  stableId = String(msg.fb_message_id);
                } else {
                  stableId = String(sfCandidate.fb_message_id);
                }
                existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, stableId);
              }
            }
            const isCanonicalIncomingId = String(msg.fb_message_id).startsWith('mid.')
              || String(msg.fb_message_id).includes('@msgr.')
              || /^\d{15,21}$/.test(String(msg.fb_message_id));
            if (!existing && isCanonicalIncomingId && !/__bubble_\d+$/.test(String(msg.fb_message_id))) {
              if (mediaType === 'text' && !mediaUrl && content) {
                const normalizeOutgoingReconcileText = (value) => String(value || '')
                  .replace(/(?:^|\s)(?::-\)|:-\(|:\)|:\(|:-D|:D|<3|;-\)|;\)|:-P|:P|:-p|:p|:-\/|:\||:\/|:-O|:O|:o|:-\*|:\*|:'\(|:'-\(|\^_\^|\^\^|=\)+|=\(+|:v|:3|T_T|-_-)(?=\s|$)/gi, ' ')
                  .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
                  .replace(/\s+/g, ' ')
                  .trim()
                  .toLowerCase();
                let pendingCandidate = database.prepare(`
                  SELECT id, fb_message_id, client_message_id, content, timestamp_ms FROM messages
                  WHERE thread_id = ? AND is_outgoing = 1
                    AND attachment_id IS NULL
                    AND (media_type IS NULL OR media_type = 'text')
                    AND (
                      fb_message_id LIKE 'pending_%'
                      OR delivery_status = 'pending'
                      OR (fb_message_id GLOB '[0-9]*' AND fb_message_id NOT LIKE '%@msgr.%')
                    )
                    AND COALESCE(content, '') = COALESCE(?, '')
                    AND (? <= 0 OR COALESCE(timestamp_ms, 0) <= 0 OR ABS(timestamp_ms - ?) <= 120000)
                  ORDER BY id DESC LIMIT 1
                `).get(threadId, content, observedTimestampMs, observedTimestampMs);
                if (!pendingCandidate) {
                  const normIncoming = normalizeOutgoingReconcileText(content);
                  const recentPendingRows = database.prepare(`
                    SELECT id, fb_message_id, client_message_id, content, timestamp_ms FROM messages
                    WHERE thread_id = ? AND is_outgoing = 1
                      AND attachment_id IS NULL
                      AND (media_type IS NULL OR media_type = 'text')
                      AND (
                        fb_message_id LIKE 'pending_%'
                        OR delivery_status = 'pending'
                        OR timestamp_source = 'client_submit'
                      )
                      AND (? <= 0 OR COALESCE(timestamp_ms, 0) <= 0 OR ABS(timestamp_ms - ?) <= 120000)
                    ORDER BY id DESC LIMIT 5
                  `).all(threadId, observedTimestampMs, observedTimestampMs);
                  pendingCandidate = recentPendingRows.find((cand) => {
                    const candText = String(cand.content || '').trim();
                    if (!candText) return false;
                    const normCand = normalizeOutgoingReconcileText(candText);
                    if (normIncoming && normCand && normCand === normIncoming) return true;
                    const tsDiff = (observedTimestampMs > 0 && Number(cand.timestamp_ms) > 0)
                      ? Math.abs(Number(cand.timestamp_ms) - observedTimestampMs)
                      : 999999;
                    if (tsDiff <= 15000 && normIncoming.length >= 6 && normCand.length >= 6) {
                      return normCand.startsWith(normIncoming) || normIncoming.startsWith(normCand);
                    }
                    return false;
                  }) || null;
                }
                if (pendingCandidate) {
                  database.prepare(
                    'UPDATE OR IGNORE messages SET fb_message_id = ?, delivery_status = COALESCE(NULLIF(delivery_status, \'pending\'), \'sent\') WHERE id = ?'
                  ).run(String(msg.fb_message_id), pendingCandidate.id);
                  stableId = String(msg.fb_message_id);
                  existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, stableId);
                  if (existing && pendingCandidate.content && String(pendingCandidate.content).trim().length > String(content || '').trim().length
                    && normalizeOutgoingReconcileText(pendingCandidate.content) === normalizeOutgoingReconcileText(content)) {
                    // Keep the user's richer text (including ASCII emoticon / emoji) instead of letting emoji-stripped DOM text overwrite it
                    content = String(pendingCandidate.content).trim();
                  }
                } else {
                  // Facebook separates an outgoing [Image/Video + Caption] send into a text bubble
                  // plus a media bubble. If a CRM-sent outgoing media row already carries this exact
                  // caption within ±60s, skip inserting the redundant text companion bubble.
                  const captionCompanionMedia = database.prepare(`
                    SELECT id FROM messages
                    WHERE thread_id = ? AND is_outgoing = 1
                      AND (attachment_id IS NOT NULL OR (media_type IS NOT NULL AND media_type != 'text'))
                      AND COALESCE(content, '') = COALESCE(?, '')
                      AND (
                        (? > 0 AND timestamp_ms > 0 AND ABS(timestamp_ms - ?) <= 180000)
                        OR datetime(created_at) >= datetime('now', '-180 seconds')
                      )
                    ORDER BY id DESC LIMIT 1
                  `).get(threadId, content, observedTimestampMs, observedTimestampMs);
                  if (captionCompanionMedia) {
                    result.skippedCount += 1;
                    continue;
                  }
                }
              } else if (mediaType !== 'text' || mediaUrl) {
                const targetMediaType = mediaType !== 'text' ? String(mediaType).toLowerCase() : 'image';
                const mediaCandidate = database.prepare(`
                  SELECT id, fb_message_id, client_message_id, created_at, timestamp_ms, media_type FROM messages
                  WHERE thread_id = ? AND is_outgoing = 1
                    AND (attachment_id IS NOT NULL OR client_message_id IS NOT NULL)
                    AND (
                      fb_message_id LIKE 'pending_%'
                      OR delivery_status = 'pending'
                      OR fb_message_id LIKE '%__bubble_%'
                      OR (fb_message_id GLOB '[0-9]*' AND fb_message_id NOT LIKE '%@msgr.%')
                    )
                    AND (attachment_id IS NOT NULL OR (media_type IS NOT NULL AND media_type != 'text'))
                    AND (media_type IS NULL OR media_type = 'text' OR LOWER(media_type) = ?)
                    AND datetime(created_at) >= datetime('now', '-180 seconds')
                  ORDER BY id ASC LIMIT 1
                `).get(threadId, targetMediaType);
                if (mediaCandidate) {
                  try {
                    const OutboundConfirmationService = require('../../services/OutboundConfirmationService');
                    OutboundConfirmationService.confirmObservation({
                      threadId,
                      fbMessageId: String(msg.fb_message_id),
                      isOutgoing: true,
                      mediaType: mediaType !== 'text' ? mediaType : 'image',
                      content: content || '',
                      observedAt: observedTimestampMs || Date.now(),
                      confirmationSource: 'history_sync'
                    }, { database });
                  } catch (_) {}
                  database.prepare(
                    'UPDATE OR IGNORE messages SET fb_message_id = ?, delivery_status = COALESCE(NULLIF(delivery_status, \'pending\'), \'sent\'), delivery_error = NULL WHERE id = ?'
                  ).run(String(msg.fb_message_id), mediaCandidate.id);
                  stableId = String(msg.fb_message_id);
                  existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE fb_message_id = ?').get(stableId);
                }
              }
            }
          } catch (_) { /* non-fatal */ }
        }
        if (!existing && msg.fb_message_id) {
          const promoted = ConversationRepository.promoteSidebarPreview({
            threadId, fbMessageId: msg.fb_message_id, content, isOutgoing
          }, database);
          if (promoted) {
            stableId = promoted.fbMessageId;
            promotedSidebarPreview = true;
            existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE fb_message_id = ?').get(stableId);
          }
        }
        if (!existing && msg.fb_message_id) {
          const crossSource = ConversationRepository.findEquivalentCrossSourceMessage({
            threadId, fbMessageId: msg.fb_message_id, content, mediaUrl,
            isOutgoing, timestampMs: observedTimestampMs
          }, database);
          if (crossSource) {
            stableId = crossSource.fb_message_id;
            existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE fb_message_id = ?').get(stableId);
          }
        }
        if (!existing && msg.fb_message_id) {
          const equivalentBubble = ConversationRepository.findEquivalentBubbleMessage({
            threadId,
            fbMessageId: msg.fb_message_id,
            content,
            isOutgoing,
            timestampMs: observedTimestampMs
          }, database);
          if (equivalentBubble) {
            stableId = equivalentBubble.fb_message_id;
            existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE fb_message_id = ?').get(stableId);
          }
        }
        if (mediaType !== 'text' && content && /^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)$/i.test(String(content).trim())) {
          content = '';
        }
        if (!existing && msg.fb_message_id && String(msg.fb_message_id).endsWith('_media')) {
          const parentFbId = String(msg.fb_message_id).slice(0, -'_media'.length);
          const parentRow = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, parentFbId);
          if (parentRow) {
            stableId = parentFbId;
            existing = parentRow;
          }
        }
        if (!existing && msg.fb_message_id && !String(msg.fb_message_id).endsWith('_media') && mediaType !== 'text') {
          const mediaChildId = `${String(msg.fb_message_id)}_media`;
          const mediaChildRow = database.prepare('SELECT id, content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, mediaChildId);
          if (mediaChildRow) {
            // Upgrade the optimistic/companion `_media` row (which holds the campaign caption!) to the canonical fb_message_id
            database.prepare('UPDATE OR IGNORE messages SET fb_message_id = ? WHERE id = ?').run(String(msg.fb_message_id), mediaChildRow.id);
            stableId = String(msg.fb_message_id);
            existing = mediaChildRow;
            if (!content && mediaChildRow.content) {
              content = mediaChildRow.content;
            }
          }
        }
        // Facebook sometimes omits data-message-id during a partial/reloaded DOM
        // render. The extension then generates an occurrence-based dom_* / preview_* / history_* id,
        // whose suffix can change when fewer older rows are mounted or when a Chrome reconnects
        // later with a DOM scan clock. Reuse/upgrade an existing row instead of duplicating x2/x3.
        const isSyntheticTempId = /^(?:dom_|preview_|history_)/i.test(String(stableId));
        const unscopedCanonicalCheck = String(stableId || '').replace(/::[^:]+(?::[^:]+)?$/, '');
        const isCanonicalRealId = /^(?:mid\.\$|\d+@(?:msgr|g\.us)\.\d+)/.test(unscopedCanonicalCheck)
          && !/__bubble_\d+$/.test(unscopedCanonicalCheck);
        if (!existing && isSyntheticTempId && observedTimestampMs > 0) {
          const candidates = database.prepare(`
            SELECT fb_message_id, content, media_type, media_url, timestamp_ms, timestamp_source, created_at,
                   is_outgoing, sender_role, sequence_order, direction_status, sender_name
            FROM messages
            WHERE thread_id = ? AND content = ? AND is_outgoing = ?
              AND timestamp_ms > 0 AND ABS(timestamp_ms - ?) <= 90000
            ORDER BY ABS(timestamp_ms - ?) ASC
            LIMIT 2
          `).all(threadId, content, isOutgoing, observedTimestampMs, observedTimestampMs);
          if (candidates.length === 1) {
            stableId = candidates[0].fb_message_id;
            existing = candidates[0];
          }
        }
        if (!existing && isSyntheticTempId && content && mediaType === 'text' && !mediaUrl) {
          const trimmedTarget = String(content).trim();
          const recentLimit = isPureEmojiContent ? 12 : 40;
          const isDomScanClock = ['dom_order', 'dom_clock_order', 'sync', 'realtime_fallback', 'facebook_label', 'unknown'].includes(observedTimestampSource);
          const recentRows = database.prepare(`
            SELECT fb_message_id, content, media_type, media_url, timestamp_ms, timestamp_source, created_at,
                   is_outgoing, sender_role, sequence_order, direction_status, sender_name
            FROM messages
            WHERE thread_id = ?
              AND is_outgoing = ?
              AND COALESCE(media_type, 'text') = 'text'
              AND (media_url IS NULL OR TRIM(media_url) = '')
            ORDER BY COALESCE(sequence_order, id) DESC, id DESC
            LIMIT ?
          `).all(threadId, isOutgoing, recentLimit);
          const matchingRecent = recentRows.filter((row) => String(row.content || '').trim() === trimmedTarget);
          if (matchingRecent.length > 0) {
            const canonicalMatch = matchingRecent.find((row) => {
              const u = String(row.fb_message_id || '').replace(/::[^:]+(?::[^:]+)?$/, '');
              return /^(?:mid\.\$|\d+@(?:msgr|g\.us)\.\d+)/.test(u);
            });
            const fallbackMatch = canonicalMatch || matchingRecent.find((row) => {
              if (isDomScanClock) return true;
              const rowTs = Number(row.timestamp_ms || 0);
              return rowTs <= 0 || observedTimestampMs <= 0 || Math.abs(rowTs - observedTimestampMs) <= 600000;
            });
            if (fallbackMatch) {
              stableId = fallbackMatch.fb_message_id;
              existing = fallbackMatch;
            }
          }
        }
        if (!existing && isCanonicalRealId && content && mediaType === 'text' && !mediaUrl) {
          const trimmedTarget = String(content).trim();
          const recentLimit = isPureEmojiContent ? 12 : 40;
          const recentSynthetic = database.prepare(`
            SELECT id, fb_message_id, content, timestamp_ms
            FROM messages
            WHERE thread_id = ?
              AND is_outgoing = ?
              AND COALESCE(media_type, 'text') = 'text'
              AND (media_url IS NULL OR TRIM(media_url) = '')
              AND (
                fb_message_id LIKE 'dom_%'
                OR fb_message_id LIKE 'preview_%'
                OR fb_message_id LIKE 'history_%'
              )
            ORDER BY COALESCE(sequence_order, id) DESC, id DESC
            LIMIT ?
          `).all(threadId, isOutgoing, recentLimit);
          const synthMatch = recentSynthetic.find((row) => String(row.content || '').trim() === trimmedTarget);
          if (synthMatch) {
            try {
              const upgradeRes = database.prepare('UPDATE OR IGNORE messages SET fb_message_id = ? WHERE id = ?')
                .run(stableId, synthMatch.id);
              if (upgradeRes && upgradeRes.changes > 0) {
                existing = database.prepare('SELECT content, media_type, media_url, timestamp_ms, timestamp_source, created_at, is_outgoing, sender_role, sequence_order, direction_status, sender_name FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, stableId);
              }
            } catch (_) {}
          }
        }
        let timestampMs = observedTimestampMs;
        let timestampSource = observedTimestampSource;
        let createdAt = observedCreatedAt;
        if (existing) {
          // Hard guard (soi gương reconcileExistingMessage): quan sát quét
          // (dom/history/label) không được lật chiều tin ĐÃ confirmed outgoing
          // - chỉ nguồn payload/WS mới được. Bulk upsert cũ ghi đè is_outgoing
          // qua CASE excluded nên một lần scan đọc sai là tin mình gửi thành
          // tin khách (reproduce 2026-11-03: 4 tin 14:05 bị lật out=0 kèm
          // ts giờ-quét 07:11).
          const guardRow = database.prepare('SELECT sender_id, sender_name, client_message_id FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(threadId, stableId);
          const isGeometryLeftCorrection = msg.direction_evidence === 'geometry'
            && isOutgoing === 0
            && !guardRow?.client_message_id;
          const crawlTriesToFlipOutgoing = isHistoryObservation
            && Number(existing.is_outgoing) === 1
            && isOutgoing === 0
            && existing.direction_status === 'confirmed'
            && directionStatus === 'confirmed'
            && !isGeometryLeftCorrection;
          // History quét lại với nhãn hydrate lỗi thời ("do Bạn gửi") không
          // được lật ngược row INCOMING đã có tên người gửi thật (hoặc đã
          // được heal gán sender_id='CONTACT') thành OUTGOING qua UPSERT -
          // chiều ngược của guard hasMatchingOutgoingText phía trên
          // (reproduce 2026-11-03: heal xong bị crawler đọc sớm lật lại).
          const isGeometryRightCorrection = msg.direction_evidence === 'geometry' && isOutgoing === 1;
          const isOwnAccountNameCorrection = Boolean(
            ownAccountNameNorm
            && isOutgoing === 1
            && guardRow?.sender_name
            && String(guardRow.sender_name).trim().toLocaleLowerCase('vi-VN') === ownAccountNameNorm
          );
          const namedIncomingFlipBlocked = isHistoryObservation
            && isOutgoing === 1
            && Number(existing.is_outgoing) === 0
            && !isGeometryRightCorrection
            && !isOwnAccountNameCorrection
            && (
              (guardRow && guardRow.sender_name && !/^(?:bạn|you)$/i.test(String(guardRow.sender_name).trim()))
              || String((guardRow && guardRow.sender_id) || '') === 'CONTACT'
            );
          let upsertIsOutgoing = isOutgoing;
          let upsertSenderRole = senderRole;
          let upsertDirectionStatus = directionStatus;
          let upsertSenderId = senderId;
          let upsertMemberName = memberName;
          const existingIsCallRow = String(existing.media_type || '').toLowerCase() === 'call';
          if (existingIsCallRow || crawlTriesToFlipOutgoing || namedIncomingFlipBlocked) {
            // Keep identity aligned with the protected direction. The confirmed
            // UPSERT also writes sender_id/sender_name, not just is_outgoing.
            upsertIsOutgoing = Number(existing.is_outgoing);
            upsertSenderRole = existing.sender_role;
            upsertDirectionStatus = existing.direction_status;
            upsertSenderId = guardRow?.sender_id || (upsertIsOutgoing ? String(msg.account_id || 'SYSTEM') : 'CONTACT');
            upsertMemberName = existing.sender_name || null;
          }
          if (existingIsCallRow) {
            content = normalizeCallRowContent(existing.content);
          } else if (crawlTriesToFlipOutgoing) {
            console.log(`[ConversationRepo] 🛡️ Blocked bulk crawl flip of confirmed outgoing row: ${stableId} (source=${historySource || observedTimestampSource})`);
            upsertIsOutgoing = 1;
            upsertSenderRole = 'operator';
          } else if (namedIncomingFlipBlocked) {
            upsertIsOutgoing = 0;
            upsertSenderRole = 'customer';
            upsertDirectionStatus = 'confirmed';
          }
          const oldRank = ConversationRepository.getTimestampRank(existing.timestamp_source);
          const newRank = ConversationRepository.getTimestampRank(observedTimestampSource);
          // History sync adds a deterministic millisecond DOM offset to
          // Facebook's minute-only label. Older rows may already have the
          // same `facebook_label` provenance but not that offset, so requiring
          // a strictly better source would leave their incorrect order frozen
          // forever. Only let the canonical history pass correct an
          // equal-rank timestamp; realtime/fallback replays must not move it.
          const isCanonicalHistoryCorrection = msg.source === 'dom_history_sync'
            && observedTimestampSource === existing.timestamp_source
            && observedTimestampMs !== Number(existing.timestamp_ms || 0);
          // Giờ-quét không được đè giờ thật của tin cũ: rescan không parse
          // được giờ label sẽ dán "bây giờ" (Date.now()) khiến tin cũ rơi
          // xuống cuối thread (reproduce 2026-11-03: 12 row ts cách nhau 1ms
          // 07:11:08.51x). Ngoại lệ rank 6 (facebook_payload) - giờ từ server
          // FB là giờ thật.
          const scanStampLooksBogus = observedTimestampMs > 0
            && newRank < 6
            && Number(existing.timestamp_ms || 0) > 0
            && Date.now() - observedTimestampMs < 120000
            && Date.now() - Number(existing.timestamp_ms) >= 600000;
          // Row cuộc gọi: card DOM không có giờ đáng tin - quét lại có thể dập
          // giờ-quét/nhãn giải nhầm ngày lên row đã lưu. Chỉ rank >= 6 (payload
          // server FB) được sửa giờ (reproduce 2026-11-09).
          const shouldUpgradeTimestamp = observedTimestampMs > 0
            && !scanStampLooksBogus
            && (!existingIsCallRow || newRank >= 6)
            && (newRank > oldRank || isCanonicalHistoryCorrection);
          if (!shouldUpgradeTimestamp) {
            timestampMs = existing.timestamp_ms || 0;
            timestampSource = existing.timestamp_source || 'unknown';
            createdAt = existing.created_at;
          }
          const directionChanged = upsertDirectionStatus === 'confirmed'
            && (existing.direction_status !== 'confirmed' || existing.is_outgoing !== upsertIsOutgoing);
          const timestampChanged = shouldUpgradeTimestamp && (
            timestampMs !== (existing.timestamp_ms || 0) || timestampSource !== existing.timestamp_source
          );
          const sequenceChanged = false;
          const roleChanged = existing.sender_role !== upsertSenderRole;
          // Backfill tên thành viên cho row cũ: history quét lại giải được
          // member_name (row cũ chưa từng có) phải tính là thay đổi, nếu không
          // nhánh no-change nuốt luôn.
          const senderNameChanged = upsertIsOutgoing === 1
            ? Boolean(existing.sender_name)
            : Boolean(upsertMemberName) && existing.sender_name !== upsertMemberName;
          const senderIdChanged = upsertDirectionStatus === 'confirmed' && guardRow?.sender_id !== upsertSenderId;
          const mediaChanged = (mediaUrl && existing.media_url !== mediaUrl) || (mediaType !== 'text' && existing.media_type !== mediaType);
          const changed = existing.content !== content || mediaChanged || timestampChanged || directionChanged || sequenceChanged || roleChanged || senderNameChanged || senderIdChanged;
          if (!changed) {
            // v1.0.26 (upstream): quote reply đến sau phải được điền cả khi row
            // không đổi gì khác - nhánh no-change không chạy INSERT/UPSERT nên
            // ON CONFLICT fill không có cơ hội chạy.
            if (replyQuoteText) {
              try {
                database.prepare("UPDATE messages SET reply_to_text = COALESCE(NULLIF(TRIM(COALESCE(reply_to_text, '')), ''), ?) WHERE thread_id = ? AND fb_message_id = ? AND (reply_to_text IS NULL OR TRIM(reply_to_text) = '')").run(replyQuoteText, threadId, stableId);
              } catch (_) {}
            }
            if (hasIsEditedCol && (msg.is_edited === true || Number(msg.is_edited) === 1)) {
              try {
                database.prepare('UPDATE messages SET is_edited = 1 WHERE thread_id = ? AND fb_message_id = ? AND COALESCE(is_edited, 0) = 0').run(threadId, stableId);
              } catch (_) {}
            }
            if (promotedSidebarPreview) result.updatedIds.push(stableId);
            else result.skippedCount += 1;
            if (!upsertIsOutgoing && content && !/^sidebar_preview_/.test(stableId)) incomingAbsorbContents.push(content);
            continue;
          }
          const msgIsEdited = (msg.is_edited === true || Number(msg.is_edited) === 1) ? 1 : 0;
          if (hasIsEditedCol) {
            insertMsg.run(threadId, stableId, upsertSenderId, upsertMemberName, content, mediaType, mediaUrl, timestampMs, timestampSource, upsertIsOutgoing, upsertSenderRole, observedSequence, upsertDirectionStatus, createdAt, replyQuoteText, msgIsEdited);
          } else {
            insertMsg.run(threadId, stableId, upsertSenderId, upsertMemberName, content, mediaType, mediaUrl, timestampMs, timestampSource, upsertIsOutgoing, upsertSenderRole, observedSequence, upsertDirectionStatus, createdAt, replyQuoteText);
          }
          result.updatedIds.push(stableId);
          if (!upsertIsOutgoing && content && !/^sidebar_preview_/.test(stableId)) incomingAbsorbContents.push(content);
          continue;
        }
        const msgIsEdited = (msg.is_edited === true || Number(msg.is_edited) === 1) ? 1 : 0;
        if (hasIsEditedCol) {
          insertMsg.run(threadId, stableId, senderId, memberName, content, mediaType, mediaUrl, timestampMs, timestampSource, isOutgoing, senderRole, observedSequence, directionStatus, createdAt, replyQuoteText, msgIsEdited);
        } else {
          insertMsg.run(threadId, stableId, senderId, memberName, content, mediaType, mediaUrl, timestampMs, timestampSource, isOutgoing, senderRole, observedSequence, directionStatus, createdAt, replyQuoteText);
        }
        result.insertedIds.push(stableId);
        if (!isOutgoing && content && !/^sidebar_preview_/.test(stableId)) incomingAbsorbContents.push(content);
        // Batch có thể mang row ma lật chiều ĐỨNG TRƯỚC base (guard 513 cần
        // base đã tồn tại) - base vừa insert thì dọn sibling __bubble_N.
        try {
          ConversationRepository.collapseFlippedBubbleSiblings(threadId, stableId, content, database);
        } catch (_) { /* sweep là lành hóa, không chặn persist */ }
      }
      // Giải quyết bubble đã hoãn: base giờ đã đi qua vòng lặp.
      for (const [familyId, stash] of pendingBubbleMerges) {
        const baseRow = database.prepare(
          'SELECT id, content, media_url, media_type, sender_name, reply_to_text FROM messages WHERE thread_id = ? AND fb_message_id = ? LIMIT 1'
        ).get(threadId, familyId);
        if (baseRow) {
          const baseText = String(baseRow.content || '').trim();
          const stashText = String(stash.content || '').trim();
          const baseSenderHdr = String(baseRow.sender_name || '').trim();
          const isShellBaseRow = !baseText
            || (baseSenderHdr && baseText.toLowerCase() === baseSenderHdr.toLowerCase());
          // upstream v1.0.26: base đã có nội dung thật KHÁC stash -> stash là
          // bong bóng thứ N thật, KHÔNG được đè mất content base - cấp slot
          // __bubble_N riêng (đồng bộ ngữ nghĩa family guard ở trên).
          if (stashText && baseText && !isShellBaseRow && baseText !== stashText) {
            let slotId = null;
            for (let bIdx = 1; bIdx <= 50; bIdx += 1) {
              const candidateBubbleId = `${familyId}__bubble_${bIdx}`;
              if (!database.prepare('SELECT 1 FROM messages WHERE fb_message_id = ?').get(candidateBubbleId)) {
                slotId = candidateBubbleId;
                break;
              }
            }
            const ownBubbleId = slotId || `${familyId}__bubble_x${Date.now() % 100000}`;
            insertMsg.run(threadId, ownBubbleId, stash.senderId, stash.memberName, stash.content, stash.mediaType || 'text', stash.mediaUrl,
              stash.timestampMs, stash.timestampSource, stash.isOutgoing,
              stash.isOutgoing ? 'operator' : 'customer', null, stash.directionStatus, stash.createdAt, stash.replyQuoteText || null);
            result.insertedIds.push(ownBubbleId);
            if (!stash.isOutgoing && stash.content) incomingAbsorbContents.push(stash.content);
          } else {
          // F2: base call row không được bơm chrome lá ('Call back') đè nhãn
          // đã chuẩn hóa - nội dung call row chỉ qua normalizeCallRowContent.
          if (stash.content && baseRow.media_type !== 'call' && String(baseRow.content || '').trim() !== String(stash.content).trim()) {
            database.prepare('UPDATE messages SET content = ? WHERE id = ?').run(stash.content, baseRow.id);
          }
          if (stash.mediaUrl && !baseRow.media_url) {
            database.prepare('UPDATE messages SET media_url = ? WHERE id = ?').run(stash.mediaUrl, baseRow.id);
          }
          // H5 (2026-11-09): quote của lá hoãn cũng phải chảy vào base đã lưu.
          if (stash.replyQuoteText && !String(baseRow.reply_to_text || '').trim()) {
            database.prepare('UPDATE messages SET reply_to_text = ? WHERE id = ?').run(stash.replyQuoteText, baseRow.id);
          }
          if (stash.memberName && !stash.isOutgoing) {
            database.prepare("UPDATE messages SET sender_name = COALESCE(NULLIF(TRIM(sender_name), ''), ?) WHERE id = ? AND is_outgoing = 0")
              .run(stash.memberName, baseRow.id);
          }
          }
        } else {
          // Base bị guard bỏ hoặc không tồn tại: bubble đại diện lên đời base.
          // 15 tham số đúng thứ tự INSERT - trước đây thiếu sender_name làm
          // content rơi vào cột sender_name, media_type vào content và thiếu
          // created_at -> SQLite ném lỗi cả batch khi nhánh này chạy.
          insertMsg.run(threadId, familyId, stash.senderId, stash.memberName, stash.content, stash.mediaType || 'text', stash.mediaUrl,
            stash.timestampMs, stash.timestampSource, stash.isOutgoing,
            stash.isOutgoing ? 'operator' : 'customer', null, stash.directionStatus, stash.createdAt, stash.replyQuoteText || null);
          result.insertedIds.push(familyId);
          if (!stash.isOutgoing && stash.content) incomingAbsorbContents.push(stash.content);
        }
      }
      // Fix A: row thật chiều VÀO đã nằm trong thread -> preview cùng nội dung
      // (chuẩn hóa) là bản chiếu mồ côi, dọn trong cùng transaction.
      if (incomingAbsorbContents.length) {
        result.absorbedPreviewCount = ConversationRepository.absorbMatchedSidebarPreviews(threadId, incomingAbsorbContents, database);
      }
      return result;
    });
    const res = transaction(messages);
    const hasUnsequencedIngest = database.prepare(
      'SELECT 1 FROM messages WHERE thread_id = ? AND sequence_order IS NULL LIMIT 1'
    ).get(threadId);
    if (hasUnsequencedIngest) {
      ConversationRepository.normalizeMessageSequence(threadId, database);
    }
    return res;
  }
  };
}

module.exports = { createMessageIngestMethods };
