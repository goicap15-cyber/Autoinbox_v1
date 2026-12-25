const crypto = require('crypto');
const {
  cleanMessageText,
  isSystemOrMetadataText,
  stripBizSentByAttribution,
  isBizSentByAttributionOnly,
  isBizFeedbackOnly,
  isCallCardChromeText,
  isStrongCallCardChromeText,
  normalizeCallRowContent,
} = require('../../utils/textFilter');
const { isKnownPageSystemNotice } = require('../../utils/pageSystemNotice');
const { isBlacklistedThreadId } = require('../../utils/threadGuard');
const { shared } = require('./bubbleFamilyGuard');
const {
  getDefaultDb,
  directionFlipCandidates,
  scanIdCache,
  threadGenerations,
  cleanExpiredScanIds,
  shouldCommitDirectionFlip,
  geometryFlipAllowed,
  rememberGeometryFlip,
} = shared;

function createMessageSequenceAndReconcileMethods(ConversationRepository) {
  return {
    // A virtualized Messenger window can deliver earlier native messages last.
    // Only move contiguous, independently dated personal messages. Never infer
    // position from scan time, pending sends or a quoted message's text.
    repairLatePersonalMessages(threadId, rows, database = getDefaultDb()) {
      // Callers read the complete conversation in rank, then insertion order.
      // Preserve that order for ties even if the two sender clocks differ.
      const tied = rows.some((row, i) => i > 0 && Number.isFinite(row.sequence_order)
        && row.sequence_order === rows[i - 1].sequence_order);
      const moves = [];
      let start = 0;
      let newest = 0;
      let inverted = false;
      const times = [];
      for (let i = 0; i <= rows.length; i++) {
        const row = rows[i];
        const id = String(row?.fb_message_id || '').split('::')[0];
        const nativeTime = row?.timestamp_source === 'facebook_payload'
          && !row.client_message_id && !row.attachment_id && id.startsWith('mid.$')
          && Number.isFinite(row.sequence_order)
          ? ConversationRepository.extractSnowflakeTimestampMs(id) : 0;
        if (nativeTime && Math.abs(nativeTime - row.timestamp_ms) < 2000) {
          times[i] = nativeTime;
          if (newest - nativeTime > 300000) inverted = true;
          newest = Math.max(newest, nativeTime);
          continue;
        }
        if (inverted) {
          // Stable sort keeps poll options and sibling bubbles with equal times in DOM order.
          const order = Array.from({ length: i - start }, (_, offset) => start + offset);
          order.sort((a, b) => times[a] - times[b]);
          for (let k = 0; k < order.length; k++) {
            const slot = start + k;
            if (order[k] !== slot) moves.push({ slot, row: rows[order[k]], rank: rows[slot].sequence_order });
          }
        }
        start = i + 1;
        newest = 0;
        inverted = false;
      }
      if (tied) {
        const ordered = rows.slice();
        for (const { slot, row } of moves) ordered[slot] = row;
        moves.length = 0;
        ordered.forEach((row, slot) => {
          if (row !== rows[slot] || row.sequence_order !== slot + 1) moves.push({ slot, row, rank: slot + 1 });
        });
      }
      if (!moves.length) return 0;
      const update = database.prepare('UPDATE messages SET sequence_order = ? WHERE thread_id = ? AND id = ?');
      database.transaction(() => {
        for (const { row, rank } of moves) update.run(rank, threadId, row.id);
      })();
      for (const { slot, row, rank } of moves) {
        row.sequence_order = rank;
        rows[slot] = row;
      }
      return moves.length;
    },

    normalizeMessageSequence(threadId, database = getDefaultDb()) {
    const rows = database.prepare(`
      SELECT id, fb_message_id, client_message_id, attachment_id, timestamp_ms, timestamp_source, created_at, sequence_order
      FROM messages
      WHERE thread_id = ?
    `).all(threadId);

    if (rows.length === 0) return 0;

    function parseRowCreatedMs(row) {
      if (!row?.created_at) return 0;
      const s = String(row.created_at).trim();
      if (s.endsWith('Z') || s.includes('T')) return Date.parse(s) || 0;
      return Date.parse(s.replace(' ', 'T') + 'Z') || 0;
    }

    // Backfill timestamp_ms từ E2EE Snowflake ID nếu tin nhắn bị thiếu timestamp_ms (= 0)
    // hoặc bị đóng dấu nhầm bằng giờ quét lại (lệch > 2 giây so với giờ gốc trên server FB).
    // Ngoại lệ: row do CRM tạo (client_message_id / attachment_id) bị gắn nhầm anchor cũ __bubble_N
    // không bao giờ được lùi timestamp_ms về ngày hôm qua theo anchor cũ.
    const updateTsStmt = database.prepare("UPDATE messages SET timestamp_ms = ?, timestamp_source = 'facebook_payload' WHERE id = ?");
    for (const row of rows) {
      const createdMs = parseRowCreatedMs(row);
      const isCrmRowWithBubbleAnchor = Boolean(row.client_message_id || row.attachment_id)
        && /__bubble_\d+$/.test(String(row.fb_message_id || ''));
      const sfTs = ConversationRepository.extractSnowflakeTimestampMs(row.fb_message_id);
      if (isCrmRowWithBubbleAnchor && createdMs > 0 && sfTs > 0 && sfTs < createdMs - 30000) {
        if (Math.abs(Number(row.timestamp_ms || 0) - createdMs) > 2000) {
          row.timestamp_ms = createdMs;
          try { updateTsStmt.run(createdMs, row.id); } catch (_) {}
        }
        continue;
      }
      if (sfTs > 0) {
        const curTs = Number(row.timestamp_ms || 0);
        if (curTs <= 0 || Math.abs(curTs - sfTs) > 2000) {
          row.timestamp_ms = sfTs;
          try { updateTsStmt.run(sfTs, row.id); } catch (_) {}
        }
      }
    }

    if (rows.length < 2) return rows.length;

    function parseSafeUtcTimestamp(row) {
      const createdMs = parseRowCreatedMs(row);
      const isCrmRowWithBubbleAnchor = Boolean(row?.client_message_id || row?.attachment_id)
        && /__bubble_\d+$/.test(String(row?.fb_message_id || ''));
      const sfTs = ConversationRepository.extractSnowflakeTimestampMs(row?.fb_message_id);
      if (sfTs > 0 && !(isCrmRowWithBubbleAnchor && createdMs > 0 && sfTs < createdMs - 30000)) {
        return sfTs;
      }
      const ms = Number(row?.timestamp_ms || 0);
      if (Number.isFinite(ms) && ms > 0) return ms;
      if (Boolean(row?.client_message_id || row?.attachment_id || String(row?.fb_message_id || '').startsWith('sidebar_preview_'))) {
        return createdMs;
      }
      return 0;
    }

    const EXACT_TS_SOURCES = new Set([
      'facebook_payload',
      'facebook_timestamp',
      'client_submit',
      'webhook',
      'graph_api',
    ]);

    function hasExactMsTimestamp(row, sf) {
      if (sf !== null) return true;
      if (EXACT_TS_SOURCES.has(String(row?.timestamp_source || '').toLowerCase())) return true;
      if (row?.client_message_id || row?.attachment_id) return true;
      return false;
    }

    const ranks = rows.map(row => row.sequence_order).filter(Number.isFinite);
    const duplicateRanks = new Set(ranks).size !== ranks.length;
    rows.sort((a, b) => {
      const sfA = ConversationRepository.extractSnowflakeBigInt(a?.fb_message_id);
      const sfB = ConversationRepository.extractSnowflakeBigInt(b?.fb_message_id);
      if (sfA !== null && sfB !== null) {
        if (sfA !== sfB) return sfA < sfB ? -1 : 1;
        const occA = ConversationRepository.bubbleOccurrenceId(a?.fb_message_id);
        const occB = ConversationRepository.bubbleOccurrenceId(b?.fb_message_id);
        if (occA !== occB) return occA - occB;
      }

      const tsA = parseSafeUtcTimestamp(a);
      const tsB = parseSafeUtcTimestamp(b);
      if ((tsA > 0) !== (tsB > 0)) {
        return tsA > 0 ? -1 : 1;
      }
      if (tsA > 0 && tsB > 0) {
        const orderA = Number(a.sequence_order || 0);
        const orderB = Number(b.sequence_order || 0);
        const withinFiveMinWindow = orderA > 0 && orderB > 0 && Math.abs(tsA - tsB) <= 300000
          && (!duplicateRanks || Math.floor(tsA / 60000) === Math.floor(tsB / 60000));
        if (!withinFiveMinWindow) {
          const exactA = hasExactMsTimestamp(a, sfA);
          const exactB = hasExactMsTimestamp(b, sfB);
          if (exactA && exactB && tsA !== tsB) {
            return tsA - tsB;
          }
          const minuteA = Math.floor(tsA / 60000);
          const minuteB = Math.floor(tsB / 60000);
          if (minuteA !== minuteB) {
            return minuteA - minuteB;
          }
        }
      }

      const orderA = a.sequence_order !== null && a.sequence_order !== undefined ? Number(a.sequence_order) : a.id;
      const orderB = b.sequence_order !== null && b.sequence_order !== undefined ? Number(b.sequence_order) : b.id;
      if (orderA !== orderB) return orderA - orderB;

      return a.id - b.id;
    });

    const update = database.prepare('UPDATE messages SET sequence_order = ? WHERE id = ?');
    const normalize = database.transaction((orderedRows) => {
      orderedRows.forEach((row, index) => update.run(index + 1, row.id));
    });
    normalize(rows);
    return rows.length;
  },

    reconcileObservedDomSequence(threadId, observedMessages = [], database = getDefaultDb()) {
    const rows = database.prepare(`
      SELECT id, fb_message_id, COALESCE(sequence_order, id) AS sequence_order
      FROM messages
      WHERE thread_id = ?
      ORDER BY COALESCE(sequence_order, id) ASC, id ASC
    `).all(threadId);
    if (rows.length < 2 || !Array.isArray(observedMessages) || observedMessages.length < 2) return 0;

    const byFacebookId = new Map(rows
      .filter((row) => row.fb_message_id)
      .map((row) => [String(row.fb_message_id), row]));
    const seenRowIds = new Set();
    const observedRows = [];
    for (const message of observedMessages) {
      const observedId = String(message?.fb_message_id || '');
      if (!observedId) continue;
      let row = byFacebookId.get(observedId);
      // Media companions can be collapsed into their native parent before
      // this pass. Resolve that durable row while retaining the media's DOM
      // position in the observed sequence.
      if (!row && observedId.endsWith('_media')) {
        row = byFacebookId.get(observedId.slice(0, -'_media'.length));
      }
      if (!row || seenRowIds.has(row.id)) continue;
      seenRowIds.add(row.id);
      observedRows.push(row);
    }
    if (observedRows.length < 2) return 0;

    const observedRowIds = new Set(observedRows.map((row) => row.id));
    const slots = [];
    rows.forEach((row, index) => {
      if (observedRowIds.has(row.id)) slots.push(index);
    });
    if (slots.length !== observedRows.length) return 0;

    const alreadyOrdered = slots.every((slot, index) => rows[slot].id === observedRows[index].id);
    if (alreadyOrdered) return 0;

    const reconciled = [...rows];
    slots.forEach((slot, index) => { reconciled[slot] = observedRows[index]; });
    const update = database.prepare('UPDATE messages SET sequence_order = ? WHERE id = ?');
    const apply = database.transaction((orderedRows) => {
      orderedRows.forEach((row, index) => update.run(index + 1, row.id));
    });
    apply(reconciled);
    return observedRows.length;
  },

    reconcileExistingMessage(stableMessageId, { source, isOutgoing, directionStatus, direction_status, directionConfidence, direction_confidence, directionEvidence = null, tsMs, tsSource, createdAt, content = null, senderName = null } = {}, database = getDefaultDb()) {
    const existingMsg = database.prepare('SELECT timestamp_ms, timestamp_source, is_outgoing, direction_status, sender_name, sender_id, client_message_id, sent_by_agent, delivery_status, media_type FROM messages WHERE fb_message_id = ?').get(stableMessageId);
    if (!existingMsg) return { updated: false, reason: 'not_found' };

    // Card cuộc gọi không mang bằng chứng chiều/giờ đáng tin trong DOM: quan
    // sát quét lại đọc từ node thoái hóa (content "👍", không nhãn giờ) vừa lật
    // chiều cuộc gọi đi thành của khách vừa dập giờ-quét lên row (reproduce
    // 2026-11-09: 2 row call thread 1411372724455599 dính ts 15:09 giờ-quét +
    // lật out 1->0). Giờ chỉ nhận rank >= 6 (facebook_payload - server FB),
    // chiều không bao giờ sửa.
    const isCallRow = String(existingMsg.media_type || '').toLowerCase() === 'call';

    const shouldUpdateTimestamp = Boolean(
      tsMs && tsMs > 0
      && (!isCallRow || ConversationRepository.getTimestampRank(tsSource) >= 6)
      && ConversationRepository.shouldUpgradeTimestamp(
        existingMsg.timestamp_source,
        tsSource,
        existingMsg.timestamp_ms,
        tsMs
      )
    );
    const explicitStatus = directionStatus || direction_status;
    const explicitConfidence = directionConfidence || direction_confidence;
    const isDirectionKnown = isOutgoing === true || isOutgoing === false || isOutgoing === 1 || isOutgoing === 0;
    const isPendingObservation = explicitStatus === 'pending'
      || !isDirectionKnown
      || explicitConfidence === 'unknown';
    const normalizedOutgoing = isOutgoing === true || isOutgoing === 1 ? 1 : 0;

    // Unknown geometry must never complete or alter a direction decision. It
    // also clears any prior flip candidate so two separated noisy readings
    // cannot combine around an unknown observation.
    if (isPendingObservation) {
      directionFlipCandidates.delete(stableMessageId);
      if (!shouldUpdateTimestamp) return { updated: false, reason: 'no_change' };
      database.prepare(`
        UPDATE messages
        SET timestamp_ms = ?, timestamp_source = ?, created_at = ?
        WHERE fb_message_id = ?
      `).run(tsMs, tsSource, createdAt, stableMessageId);
      return {
        updated: true,
        timestampUpdated: true,
        directionUpdated: false,
        previousTimestampSource: existingMsg.timestamp_source,
        previousIsOutgoing: existingMsg.is_outgoing,
        previousDirectionStatus: existingMsg.direction_status
      };
    }

    // Row cuộc gọi bị khóa reconcile: mọi nhánh sửa chiều phía dưới (geometry
    // quyết đoán, 2-strike, lật theo tên) đều bị bỏ qua.
    if (isCallRow) {
      const wouldFlipDirection = isDirectionKnown
        && Number(existingMsg.is_outgoing) !== normalizedOutgoing;
      if (!shouldUpdateTimestamp && !wouldFlipDirection) return { updated: false, reason: 'call_row_locked' };
      if (shouldUpdateTimestamp) {
        database.prepare('UPDATE messages SET timestamp_ms = ?, timestamp_source = ?, created_at = ? WHERE fb_message_id = ?')
          .run(tsMs, tsSource, createdAt, stableMessageId);
      }
      console.log(`[ConversationRepo] 🛡️ Bỏ qua sửa row cuộc gọi theo DOM (chiều/giờ card không đáng tin): ${stableMessageId}`);
      return {
        updated: shouldUpdateTimestamp,
        timestampUpdated: shouldUpdateTimestamp,
        directionUpdated: false,
        previousTimestampSource: existingMsg.timestamp_source,
        previousIsOutgoing: existingMsg.is_outgoing,
        previousDirectionStatus: existingMsg.direction_status
      };
    }

    const isPageObservation = source === 'page_dom_observer';
    // Personal Messenger crawler (dom_observer) and history sync (dom_history_sync)
    // can also produce noisy direction readings on restart. Apply the same 2-strike
    // hysteresis so a single bad crawl scan never corrupts a stored direction.
    const isCrawlObservation = isPageObservation || source === 'dom_observer' || source === 'dom_history_sync';
    const existingIsPending = existingMsg.direction_status === 'pending';
    const shouldPromotePending = isPageObservation && existingIsPending;

    // Row không dấu vết tin gửi từ CRM (không client_message_id, không
    // sent_by_agent, không pending): quan sát geometry quyết đoán (bong bóng
    // rõ một bên, direction_evidence='geometry') được sửa chiều NGAY, cả hai
    // hướng. Nhãn tên bị 2 acc trùng tên làm mơ hồ — geometry là bằng chứng
    // duy nhất tin được; không có lối này lần đọc sai trước bị khóa vĩnh viễn
    // vì mọi reading đúng bị guard dưới chặn (reproduce 2026-11-03 12:09).
    const existingRowHasNoCrmTrace = (existingMsg.client_message_id === null || existingMsg.client_message_id === '')
      && Number(existingMsg.sent_by_agent || 0) === 0
      && (existingMsg.delivery_status === null
        || !['pending', 'sending'].includes(String(existingMsg.delivery_status)));
    const isDecisiveGeometryObservation = isCrawlObservation
      && (directionEvidence === 'geometry' || (normalizedOutgoing === 0 && (directionEvidence === 'avatar' || directionEvidence === 'label_name')))
      && existingRowHasNoCrmTrace
      && Number(existingMsg.is_outgoing) !== normalizedOutgoing;

    // Hard guard: if the stored row is already confirmed outgoing (is_outgoing=1),
    // a crawl/history source alone must never flip it to incoming. Only an
    // explicit, authoritative source (e.g. facebook_payload, network confirmation)
    // may override a confirmed outgoing row.
    const crawlTriesToFlipOutgoing = isCrawlObservation
      && !isDecisiveGeometryObservation
      && Number(existingMsg.is_outgoing) === 1
      && normalizedOutgoing === 0
      && existingMsg.direction_status === 'confirmed';
    if (crawlTriesToFlipOutgoing) {
      // NGOẠI LỆ đối xứng với guard "named incoming" bên dưới: observation
      // mang TÊN người gửi giải được từ nhãn Messenger ("Message sent 12:10
      // PM by <Tên>:") là bằng chứng hướng đáng tin — được lật row outgoing
      // đã ghi sai do đoán hình học (reproduce 2026-11-03 12:10: tin khách
      // lật thành outgoing vì regex label EN không khớp, geometry cửa sổ ẩn
      // đoán sai, mọi reading đúng sau đó bị guard này chặn vĩnh viễn).
      const hasNamedSenderEvidence = Boolean(senderName)
        && !/^(?:bạn|you|khách hàng|customer)$/i.test(String(senderName).trim());
      if (hasNamedSenderEvidence) {
        database.prepare("UPDATE messages SET is_outgoing = 0, sender_name = ?, sender_role = 'customer' WHERE fb_message_id = ?").run(String(senderName).trim(), stableMessageId);
        console.log(`[ConversationRepo] 🔁 Lật chiều theo nhãn có tên: ${stableMessageId} -> incoming (${senderName})`);
        return { updated: true, reason: 'label_evidence_flip' };
      }
      // Record as a candidate but do NOT commit under any circumstance.
      // This prevents a consistently-wrong geometry reading on a wide video
      // from ever flipping our own sent media to incoming.
      console.log(`[ConversationRepo] 🛡️ Blocked crawl flip of confirmed outgoing row: ${stableMessageId} (source=${source})`);
      directionFlipCandidates.delete(stableMessageId);
      if (!shouldUpdateTimestamp) return { updated: false, reason: 'crawl_blocked_outgoing_flip' };
    }

    // Chiều ngược: quét lại với nhãn hydrate lỗi thời ("do Bạn gửi") không
    // được lật row INCOMING đã có tên người gửi thật thành OUTGOING.
    const crawlFlipsNamedIncoming = isCrawlObservation
      && Number(existingMsg.is_outgoing) === 0
      && normalizedOutgoing === 1
      && (existingMsg.sender_name
        && !/^(?:bạn|you|khách hàng|customer|người dùng facebook|facebook user)$/i.test(String(existingMsg.sender_name).trim()));
    if (crawlFlipsNamedIncoming) {
      console.log(`[ConversationRepo] 🛡️ Blocked crawl flip of named incoming row: ${stableMessageId} (source=${source})`);
      directionFlipCandidates.delete(stableMessageId);
      if (!shouldUpdateTimestamp) return { updated: false, reason: 'crawl_blocked_named_incoming_flip' };
    }

    // Lật geometry ngược chiều trong cooldown = artifact hydrate, chặn SẠCH
    // (không rơi xuống 2-strike crawl — phép đo xấu sẽ gom đủ 2 strike sau
    // cooldown nếu nó là thật; trong cửa sổ thì không được thắng).
    const geometryFlipBlockedByCooldown = isDecisiveGeometryObservation
      && Number(existingMsg.is_outgoing) !== normalizedOutgoing
      && !geometryFlipAllowed(stableMessageId, normalizedOutgoing);
    if (geometryFlipBlockedByCooldown) {
      console.log(`[ConversationRepo] ⏳ Chặn lật geometry ngược chiều trong cooldown: ${stableMessageId} -> ${normalizedOutgoing === 1 ? 'outgoing' : 'incoming'}`);
    }

    const shouldUpdateDirection = isCrawlObservation && !geometryFlipBlockedByCooldown
      && !crawlTriesToFlipOutgoing && !crawlFlipsNamedIncoming && (
      isDecisiveGeometryObservation
      || shouldPromotePending
      || shouldCommitDirectionFlip(stableMessageId, existingMsg.is_outgoing, normalizedOutgoing)
    );

    if (!shouldUpdateTimestamp && !shouldUpdateDirection) {
      return { updated: false, reason: 'no_change' };
    }

    database.prepare(`
      UPDATE messages
      SET timestamp_ms = CASE WHEN ? = 1 THEN ? ELSE timestamp_ms END,
          timestamp_source = CASE WHEN ? = 1 THEN ? ELSE timestamp_source END,
          created_at = CASE WHEN ? = 1 THEN ? ELSE created_at END,
          is_outgoing = CASE WHEN ? = 1 THEN ? ELSE is_outgoing END,
          direction_status = CASE WHEN ? = 1 THEN 'confirmed' ELSE direction_status END,
          content = CASE WHEN (content IS NULL OR content = '') AND (? IS NOT NULL AND ? != '') THEN ? ELSE content END
      WHERE fb_message_id = ?
    `).run(
      shouldUpdateTimestamp ? 1 : 0, tsMs,
      shouldUpdateTimestamp ? 1 : 0, tsSource,
      shouldUpdateTimestamp ? 1 : 0, createdAt,
      shouldUpdateDirection ? 1 : 0, normalizedOutgoing,
      shouldUpdateDirection ? 1 : 0,
      content, content, content,
      stableMessageId
    );

    if (shouldUpdateDirection && isDecisiveGeometryObservation) {
      rememberGeometryFlip(stableMessageId, normalizedOutgoing);
      // Lật chiều kèm vai người gửi: tin khách cần sender CONTACT, tin đi
      // cần sender account — không cập nhật kèm thì UI lệ vai dù is_outgoing đúng.
      database.prepare(`
        UPDATE messages
        SET sender_role = ?,
            sender_id = CASE WHEN ? = 0 THEN 'CONTACT'
                        ELSE COALESCE((SELECT account_id FROM threads
                          WHERE threads.id = messages.thread_id), sender_id) END,
            sender_name = CASE WHEN ? = 0 THEN NULL ELSE sender_name END
        WHERE fb_message_id = ?
      `).run(normalizedOutgoing === 1 ? 'operator' : 'customer', normalizedOutgoing, normalizedOutgoing, stableMessageId);
      console.log(`[ConversationRepo] 🔁 Sửa chiều theo geometry quyết đoán: ${stableMessageId} -> ${normalizedOutgoing === 1 ? 'outgoing' : 'incoming'}`);
    }

    return {
      updated: true,
      timestampUpdated: shouldUpdateTimestamp,
      directionUpdated: shouldUpdateDirection,
      previousTimestampSource: existingMsg.timestamp_source,
      previousIsOutgoing: existingMsg.is_outgoing,
      previousDirectionStatus: existingMsg.direction_status
    };
  },

    getTimestampRank(source) {
    if (!source) return 1;
    const s = String(source).trim().toLowerCase();
    if (s === 'facebook_payload' || s === 'facebook_timestamp') return 6;
    if (s === 'facebook_label' || s === 'facebook_dom') return 5;
    if (s === 'separator_date_clock' || s === 'dom_clock_order') return 4;
    if (s === 'realtime_delta' || s === 'client_submit' || s === 'composer_confirmation' || s === 'realtime_fallback' || s === 'sync') return 3;
    if (s === 'dom_order') return 2;
    return 1;
  },

    shouldUpgradeTimestamp(oldSource, newSource, oldTs = 0, newTs = 0) {
    const oldRank = ConversationRepository.getTimestampRank(oldSource);
    const newRank = ConversationRepository.getTimestampRank(newSource);
    // Stamp giờ-quét: ts mới ≈ "bây giờ" theo máy cào trong khi tin đã có giờ
    // cũ hơn hẳn (>= 10 phút) -> cấm nâng cấp, giữ giờ thật đã lưu. Ngoại lệ
    // rank 6 (facebook_payload/facebook_timestamp) - giờ từ server FB là giờ thật.
    if (newRank < 6 && newTs > 0 && oldTs > 0
      && Date.now() - Number(newTs) < 120000
      && Date.now() - Number(oldTs) >= 600000) return false;
    if (newRank > oldRank) return true;
    if (newRank < oldRank) return false;
    // When ranks are identical:
    // Never allow realtime_fallback or realtime_delta (volatile Date.now()) to drift timestamps on repeated rescans
    const s = String(newSource || '').trim().toLowerCase();
    if (s === 'realtime_fallback' || s === 'realtime_delta') return false;
    // dom_order cũng là stamp Date.now() lúc CÀO - mỗi lần crawler quét lại
    // các tin cũ vẫn mount trong DOM sẽ ghi đè giờ thật/giờ cũ bằng giờ cào
    // mới và sort đẩy tin cũ xuống cuối thread (reproduce 2026-09-24: tin
    // 19/09 biến thành 02:21 24/09). dom_order chỉ được dùng khi existing
    // chưa có giờ (unknown/0), không bao giờ ghi đè.
    if (s === 'dom_order') return false;
    // Allow upgrade if the new timestamp is valid (>0) and significantly different (>= 30s or across days)
    if (newTs > 0 && oldTs > 0 && Math.abs(Number(newTs) - Number(oldTs)) >= 30000) {
      return true;
    }
    return false;
  },

    upgradeMessageTimestamp(threadId, fbMessageId, timestampMs, timestampSource, database = getDefaultDb()) {
    if (!threadId || !fbMessageId || !timestampMs || timestampMs <= 0) return null;
    const existing = database.prepare('SELECT id, timestamp_ms, timestamp_source FROM messages WHERE fb_message_id = ?').get(fbMessageId);
    if (!existing) return null;
    if (!ConversationRepository.shouldUpgradeTimestamp(existing.timestamp_source, timestampSource, existing.timestamp_ms, timestampMs)) {
      return null;
    }
    database.prepare(`
      UPDATE messages 
      SET timestamp_ms = ?, timestamp_source = ?
      WHERE fb_message_id = ?
    `).run(timestampMs, timestampSource, fbMessageId);
    const hasUnsequencedUpgrade = database.prepare(
      'SELECT 1 FROM messages WHERE thread_id = ? AND sequence_order IS NULL LIMIT 1'
    ).get(threadId);
    if (hasUnsequencedUpgrade) {
      ConversationRepository.normalizeMessageSequence(threadId, database);
    }
    return database.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(fbMessageId);
  },

    reconcileBatchWithAnchors(existingRows = [], incomingBatch = [], options = {}) {
    const mode = options.mode || 'page_initial';
    const boundaryEvidence = options.boundary_evidence || null;

    const existingMap = new Map();
    for (const row of existingRows) {
      if (row.fb_message_id) {
        existingMap.set(row.fb_message_id, row);
      }
    }

    if (!existingRows.length) {
      const mergedList = incomingBatch.map((msg, index) => ({
        ...msg,
        sequence_order: index + 1
      }));
      return { status: 'committed', mergedList };
    }

    const existingIndexMap = new Map();
    existingRows.forEach((r, idx) => {
      if (r.fb_message_id) existingIndexMap.set(r.fb_message_id, idx);
    });

    let firstIncomingMatch = -1;
    let firstExistingMatch = -1;
    let lastIncomingMatch = -1;
    let lastExistingMatch = -1;

    for (let i = 0; i < incomingBatch.length; i++) {
      const id = incomingBatch[i].fb_message_id;
      if (id && existingIndexMap.has(id)) {
        if (firstIncomingMatch === -1) {
          firstIncomingMatch = i;
          firstExistingMatch = existingIndexMap.get(id);
        }
        lastIncomingMatch = i;
        lastExistingMatch = existingIndexMap.get(id);
      }
    }

    if (firstIncomingMatch !== -1) {
      // Overlap exists between incoming batch and existing database rows!
      const olderIncoming = incomingBatch.slice(0, firstIncomingMatch);
      const newerIncoming = incomingBatch.slice(lastIncomingMatch + 1);

      const mergedList = [];
      const seenIds = new Set();

      const pushMsg = (m) => {
        if (!m || !m.fb_message_id || seenIds.has(m.fb_message_id)) return;
        seenIds.add(m.fb_message_id);
        mergedList.push(m);
      };

      // Existing rows that are strictly older than the first existing match
      for (let i = 0; i < firstExistingMatch; i++) {
        pushMsg(existingRows[i]);
      }

      // Older incoming items that appeared before the first anchor
      for (const m of olderIncoming) {
        pushMsg(m);
      }

      // Items in the overlapping window: follow the incoming batch's authoritative DOM order!
      const existingOverlapMap = new Map();
      for (let i = firstExistingMatch; i <= lastExistingMatch; i++) {
        if (existingRows[i].fb_message_id) {
          existingOverlapMap.set(existingRows[i].fb_message_id, existingRows[i]);
        }
      }

      for (let i = firstIncomingMatch; i <= lastIncomingMatch; i++) {
        const inc = incomingBatch[i];
        const ex = existingOverlapMap.get(inc.fb_message_id);
        pushMsg(ex ? { ...ex, ...inc } : inc);
      }

      // Also include any existing items in the overlap span that were unmounted/not in incomingBatch (skip stale synthetic likes)
      for (let i = firstExistingMatch; i <= lastExistingMatch; i++) {
        const exRow = existingRows[i];
        if (exRow && exRow.fb_message_id && exRow.fb_message_id.startsWith('page_like_')) {
          continue;
        }
        pushMsg(exRow);
      }

      // Newer incoming items that appeared after the last anchor
      for (const m of newerIncoming) {
        pushMsg(m);
      }

      // Any remaining existing rows after the last match (filter out stale synthetic like messages)
      for (let i = lastExistingMatch + 1; i < existingRows.length; i++) {
        const exRow = existingRows[i];
        if (exRow && exRow.fb_message_id && exRow.fb_message_id.startsWith('page_like_')) {
          continue;
        }
        pushMsg(exRow);
      }

      const isReachedTop = mode === 'page_scroll_older' && olderIncoming.length === 0;

      mergedList.forEach((msg, idx) => {
        msg.sequence_order = idx + 1;
      });

      return {
        status: isReachedTop ? 'reached_top' : 'committed',
        reached_top: isReachedTop,
        mergedList
      };
    }

    if (mode === 'page_scroll_older') {
      if (!boundaryEvidence || !boundaryEvidence.previous_oldest_message_id) {
        return { status: 'retry_required', reason: 'missing_anchor_and_invalid_boundary' };
      }

      const prevOldestId = boundaryEvidence.previous_oldest_message_id;
      const isKnownOldest = existingRows.length > 0 && existingRows[0].fb_message_id === prevOldestId;
      if (!isKnownOldest && !existingMap.has(prevOldestId)) {
        return { status: 'retry_required', reason: 'missing_anchor_and_invalid_boundary' };
      }

      const mergedList = [...incomingBatch, ...existingRows];
      mergedList.forEach((msg, idx) => {
        msg.sequence_order = idx + 1;
      });

      return { status: 'committed', mergedList };
    }

    const mergedMap = new Map();
    for (const row of existingRows) {
      mergedMap.set(row.fb_message_id, { ...row });
    }
    for (const msg of incomingBatch) {
      if (mergedMap.has(msg.fb_message_id)) {
        const prev = mergedMap.get(msg.fb_message_id);
        mergedMap.set(msg.fb_message_id, { ...prev, ...msg });
      } else {
        mergedMap.set(msg.fb_message_id, { ...msg });
      }
    }

    const mergedList = Array.from(mergedMap.values());
    mergedList.sort((a, b) => {
      // Timestamp là tiêu chí chính - bỏ so hash mid.$ (entropy ngẫu nhiên,
      // nguyên nhân đẩy tin hôm nay lên trước tin hôm qua).
      const tsA = Number(a.timestamp_ms || (a.created_at ? new Date(a.created_at).getTime() : 0));
      const tsB = Number(b.timestamp_ms || (b.created_at ? new Date(b.created_at).getTime() : 0));
      if (tsA !== tsB && tsA > 0 && tsB > 0) return tsA - tsB;
      const orderA = Number(a.sequence_order ?? a.dom_order ?? a.id ?? 0);
      const orderB = Number(b.sequence_order ?? b.dom_order ?? b.id ?? 0);
      return orderA - orderB;
    });
    mergedList.forEach((msg, idx) => {
      msg.sequence_order = idx + 1;
    });

    return { status: 'committed', mergedList };
  },

    processPageBatchEnvelope(envelope, database = getDefaultDb()) {
    cleanExpiredScanIds();
    const { thread_id, session_epoch, generation, scan_id, mode, messages = [] } = envelope;

    // 2026-09-29: strip Business Suite attribution ("Người gửi: <agent>") khỏi
    // nội dung batch page - orphan harvester từng gửi row attr-only hoặc bubble
    // dính đuôi attribution (reproduce: Trịnh Mạnh Nguyen #1443). Defense-in-depth
    // phía server: hoạt động kể cả khi extension chưa reload.
    for (const m of messages) {
      if (m && typeof m.content === 'string' && m.content) {
        m.content = stripBizSentByAttribution(m.content);
      }
    }
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (!m) continue;
      const content = typeof m.content === 'string' ? m.content : '';
      const isOrphan = String(m.fb_message_id || '').startsWith('page_orphan_');
      const notOutgoing = !(m.is_outgoing === 1 || m.is_outgoing === true);
      if (isOrphan && isBizSentByAttributionOnly(content)) {
        messages.splice(i, 1);
        continue;
      }
      // 2026-09-29: thông báo handover AI + nút feedback "Phản hồi tốt/tệ" là
      // UI chrome của Business Suite, không phải tin nhắn (reproduce: Dũng
      // Trần #7264). Drop khi đến từ orphan hoặc phía không-outgoing.
      if ((isKnownPageSystemNotice(content) || isBizFeedbackOnly(content)) && (isOrphan || notOutgoing)) {
        messages.splice(i, 1);
        continue;
      }
      // 2026-09-29: orphan trùng nội dung 1 row có mid.$ thật cùng thread -
      // Business Suite thi thoảng render bubble không mang data-message-id rồi
      // crawl sau lấy lại đầy đủ -> cả hai id đều được lưu (reproduce: Dũng
      // Trần #7264 - "Cổng Nhôm Đúc Trống Đồng..." tồn tại 2 row). Giữ row
      // thật, bỏ orphan.
      if (isOrphan && content && database.prepare(
        "SELECT 1 FROM messages WHERE thread_id = ? AND content = ? AND (fb_message_id IS NULL OR fb_message_id NOT LIKE 'page_orphan_%') LIMIT 1"
      ).get(thread_id, content)) {
        messages.splice(i, 1);
      }
    }

    if (isBlacklistedThreadId(thread_id)) {
      return {
        status: 'rejected',
        reason: 'blacklisted_thread_id',
        thread_id,
        session_epoch,
        generation,
        scan_id
      };
    }

    const currentGen = threadGenerations.get(thread_id);
    if (currentGen && currentGen.session_epoch === session_epoch && generation < currentGen.generation) {
      return {
        status: 'rejected',
        reason: 'stale_generation',
        thread_id,
        session_epoch,
        generation,
        scan_id
      };
    }

    if (scanIdCache.has(scan_id)) {
      return {
        status: 'duplicate',
        thread_id,
        session_epoch,
        generation,
        scan_id
      };
    }

    threadGenerations.set(thread_id, { session_epoch, generation });

    // Before reconciliation, purge stale synthetic page_like_ entries from
    // the DB. These are generated when the extension cannot assign a real
    // mid.$ ID to a Like message. Once the extension is updated (or the
    // next sync provides the real ID), these orphans cause duplicates and
    // push Likes to the bottom of the conversation.
    //
    // 2026-09-28: chỉ purge like NẰM TRONG CỬA SỔ của batch incoming
    // (±60s quanh min/max timestamp batch). Like sâu lịch sử (ngoài viewport
    // batch không quét lại tới) trước đây bị xoá vĩnh viễn mỗi lần ingest
    // -> like biến mất khỏi CRM (reproduce: thread lead-quảng cáo mất 👍
    // đầu hội thoại).
    const incomingTsList = messages.map((m) => Number(m.timestamp_ms || 0)).filter((t) => t > 0);
    if (incomingTsList.length > 0) {
      const windowStart = Math.min(...incomingTsList) - 60000;
      const windowEnd = Math.max(...incomingTsList) + 60000;
      database.prepare(`
        DELETE FROM messages
        WHERE thread_id = ? AND fb_message_id LIKE 'page_like_%'
          AND COALESCE(timestamp_ms, 0) >= ? AND COALESCE(timestamp_ms, 0) <= ?
      `).run(thread_id, windowStart, windowEnd);
    } else {
      database.prepare(
        "DELETE FROM messages WHERE thread_id = ? AND fb_message_id LIKE 'page_like_%'"
      ).run(thread_id);
    }

    const existingRows = database.prepare(`
      SELECT * FROM messages WHERE thread_id = ? ORDER BY sequence_order ASC, id ASC
    `).all(thread_id);

    const reconcileRes = ConversationRepository.reconcileBatchWithAnchors(existingRows, messages, envelope);
    if (reconcileRes.status !== 'committed' && reconcileRes.status !== 'reached_top') {
      return {
        status: reconcileRes.status,
        reason: reconcileRes.reason,
        thread_id,
        session_epoch,
        generation,
        scan_id
      };
    }

    // Ensure thread exists in threads table to prevent FOREIGN KEY constraint failed
    const threadExists = database.prepare('SELECT id FROM threads WHERE id = ?').get(thread_id);
    if (!threadExists) {
      ConversationRepository.upsertThread({
        id: thread_id,
        external_thread_id: envelope.external_thread_id || thread_id,
        account_id: envelope.account_id,
        source_id: envelope.source_id || (envelope.page_id ? `src_page_${envelope.page_id}` : null),
        contact_name: envelope.contact_name || 'Khách hàng',
        last_message: messages.length > 0 ? (messages[messages.length - 1].content || 'Chưa có tin nhắn') : 'Chưa có tin nhắn',
        is_unread: 0,
        inbox_folder: 'INBOX'
      }, database);
    }

    const insertOrUpdate = database.prepare(`
      INSERT INTO messages (
        thread_id, fb_message_id, client_message_id, sender_id, content,
        media_type, media_url, timestamp_ms, timestamp_source, is_outgoing,
        sender_role, sequence_order, direction_status, created_at, sent_by_agent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id, fb_message_id) DO UPDATE SET
        content = CASE
          WHEN excluded.content IS NOT NULL AND (
            excluded.content GLOB '[0-9]:[0-9][0-9] / [0-9]:[0-9][0-9]' OR
            excluded.content GLOB '[0-9][0-9]:[0-9][0-9] / [0-9][0-9]:[0-9][0-9]' OR
            excluded.content GLOB '0:[0-9][0-9]' OR
            excluded.content GLOB '*:?? / *:??*'
          ) THEN ''
          WHEN messages.content IS NOT NULL AND (
            messages.content GLOB '[0-9]:[0-9][0-9] / [0-9]:[0-9][0-9]' OR
            messages.content GLOB '[0-9][0-9]:[0-9][0-9] / [0-9][0-9]:[0-9][0-9]' OR
            messages.content GLOB '0:[0-9][0-9]' OR
            messages.content GLOB '*:?? / *:??*'
          ) THEN COALESCE(excluded.content, '')
          WHEN excluded.content IS NOT NULL AND excluded.content <> ''
            THEN excluded.content
          ELSE messages.content
        END,
        media_type = CASE WHEN excluded.media_type IS NOT NULL AND excluded.media_type <> 'text' THEN excluded.media_type ELSE messages.media_type END,
        media_url = CASE WHEN messages.attachment_id IS NOT NULL AND messages.media_url IS NOT NULL THEN messages.media_url ELSE COALESCE(excluded.media_url, messages.media_url) END,
        timestamp_ms = CASE WHEN ? = 1 THEN excluded.timestamp_ms ELSE messages.timestamp_ms END,
        timestamp_source = CASE WHEN ? = 1 THEN excluded.timestamp_source ELSE messages.timestamp_source END,
        is_outgoing = CASE WHEN excluded.direction_status = 'confirmed' THEN excluded.is_outgoing ELSE messages.is_outgoing END,
        sender_role = CASE WHEN excluded.direction_status = 'confirmed' THEN excluded.sender_role ELSE messages.sender_role END,
        -- Giữ chỗ cũ khi timestamp không được phép upgrade: vị trí của tin đã
        -- biết phải bám theo giờ thật của nó, không bám theo giờ cào của batch
        -- (normalizeMessageSequence sẽ sắp lại theo timestamp sau vòng này).
        sequence_order = CASE WHEN ? = 1 THEN excluded.sequence_order ELSE messages.sequence_order END,
        direction_status = CASE WHEN excluded.direction_status = 'confirmed' THEN 'confirmed' ELSE messages.direction_status END,
        -- 2026-09-29: agent gui tin page (attribution "Nguoi gui: <agent>" trong
        -- BS DOM) la metadata hien thi trong CRM, khong phai noi dung tin nhan.
        sent_by_agent = COALESCE(excluded.sent_by_agent, messages.sent_by_agent)
    `);

    const updateTx = database.transaction((mergedList) => {
      for (const msg of mergedList) {
        const isOutgoing = msg.is_outgoing === true || msg.is_outgoing === 1 ? 1 : 0;
        const directionStatus = (msg.is_outgoing === null || msg.direction_status === 'pending') ? 'pending' : 'confirmed';
        const senderRole = isOutgoing ? 'operator' : 'customer';
        const senderId = msg.sender_id || (isOutgoing ? (msg.account_id || 'SYSTEM') : 'CONTACT');
        const tsMs = Number(msg.timestamp_ms || 0);
        const tsSource = msg.timestamp_source || 'unknown';
        const createdAt = msg.created_at || (tsMs > 0 ? new Date(tsMs).toISOString() : new Date().toISOString());

        const existing = database.prepare('SELECT timestamp_source, timestamp_ms FROM messages WHERE fb_message_id = ?').get(msg.fb_message_id);
        const canUpgrade = !existing || ConversationRepository.shouldUpgradeTimestamp(existing.timestamp_source, tsSource, existing.timestamp_ms, tsMs);

        let content = msg.content || null;
        if (msg.media_type === 'video' && content) {
          // Chỉ lọc duration rác ("0:00 / 0:19") - KHÔNG lọc chữ người dùng gõ
          // kiểu "video"/"ảnh" (caption hợp lệ, bị mất trước đây 2026-09-24).
          if (/^\s*\d{1,2}(?::\d{2}){1,2}\s*\/\s*\d{1,2}(?::\d{2}){1,2}\s*$/i.test(content) ||
              /^\s*\d{1,2}:\d{2}\s*$/i.test(content)) {
            content = null;
          }
        }

        insertOrUpdate.run(
          thread_id,
          msg.fb_message_id,
          msg.client_message_id || null,
          senderId,
          content,
          msg.media_type || 'text',
          msg.media_url || null,
          tsMs,
          tsSource,
          isOutgoing,
          senderRole,
          msg.sequence_order,
          directionStatus,
          createdAt,
          msg.sent_by || null,
          canUpgrade ? 1 : 0,
          canUpgrade ? 1 : 0,
          canUpgrade ? 1 : 0
        );
      }
    });

    updateTx(reconcileRes.mergedList);
    // 2026-09-28: thứ tự DOM trong cửa sổ quét là bằng chứng mới nhất về vị trí
    // hiển thị, nhưng reconcileBatchWithAnchors sort theo timestamp trước (DOM
    // chỉ là tiebreak khi ts bằng nhau) nên các timestamp tổng hợp lệch nhau
    // từng ms khiến thứ tự DOM bị bỏ qua và sai lệch đóng băng qua các lần quét
    // (reproduce: thread #1443 - tin 13:24 nhảy lên đầu, cụm 16:19-16:54 xáo
    // trộn giữa các đợt ingest). Chỉ re-slot các row CÓ fb_message_id khớp
    // trong batch này theo đúng thứ tự DOM; row ngoài cửa sổ giữ nguyên slot -
    // tin đã lưu không bao giờ bị kết quả quét sau đẩy khỏi vị trí.
    ConversationRepository.normalizeMessageSequence(thread_id, database);
    ConversationRepository.reconcileObservedDomSequence(thread_id, messages, database);
    scanIdCache.set(scan_id, Date.now());

    const isReachedTop = Boolean(envelope.reached_top || reconcileRes.reached_top || reconcileRes.status === 'reached_top');
    if (isReachedTop) {
      try {
        database.prepare('UPDATE threads SET history_completed = 1 WHERE id = ?').run(thread_id);
      } catch (_) {}
    }

    return {
      status: 'committed',
      reached_top: isReachedTop,
      thread_id,
      session_epoch,
      generation,
      scan_id,
      persisted_count: messages.length
    };
  },

    fingerprint(threadId, message) {
    return 'history_' + crypto.createHash('sha256').update(JSON.stringify([
      threadId,
      message.sender_id || message.sender || '',
      message.content || message.text || message.cleaned || '',
      message.timestamp_ms || message.timestamp || 0,
      message.media_url || '',
      message.created_at || ''
    ])).digest('hex').slice(0, 32);
  }
  };
}

module.exports = { createMessageSequenceAndReconcileMethods };
