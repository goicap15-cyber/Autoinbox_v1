const ConversationRepository = require('../../repositories/ConversationRepository');
const PhoneCaptureService = require('../PhoneCaptureService');
const GlobalPhoneAutomationService = require('../GlobalPhoneAutomationService');
const CampaignPhoneCaptureService = require('../CampaignPhoneCaptureService');
const CampaignResponseStatsService = require('../CampaignResponseStatsService');
const CampaignEventService = require('../CampaignEventService');
const CampaignRepository = require('../../repositories/CampaignRepository');
const { extractLeadInfo, captureContactEmailIfEmpty } = require('../../utils/leadExtractor');
const { isKnownPageSystemNotice } = require('../../utils/pageSystemNotice');
const { isSystemOrMetadataText } = require('../../utils/textFilter');
const { getDb } = require('./pageConfigStore');
const { graphGet, isPermanentPageTokenError } = require('./pageGraphClient');
const InboxSourceService = require('../InboxSourceService');

function alignPageThreadFromStoredMessages(threadId, database) {
  const latestStored = database.prepare(`
    SELECT content, media_type, timestamp_ms
    FROM messages
    WHERE thread_id = ?
      AND (fb_message_id IS NULL OR fb_message_id NOT LIKE 'sidebar_preview_%')
    ORDER BY COALESCE(timestamp_ms, 0) DESC, id DESC
    LIMIT 1
  `).get(threadId);
  if (!latestStored) return false;
  const previewText = (latestStored.content && String(latestStored.content).trim())
    ? String(latestStored.content).trim().substring(0, 200)
    : (latestStored.media_type && latestStored.media_type !== 'text' ? '[Đính kèm]' : null);
  return ConversationRepository.alignThreadActivity(
    threadId,
    previewText,
    Number(latestStored.timestamp_ms) || 0,
    database
  );
}

function captureContactLeads({ threadId, accountId, messageId, content, timestampMs, contactName }, io, database = getDb()) {
  const results = { emails: [], createdCaptures: [], capturedThreadId: null };
  if (!messageId || !content) return results;

  const emailCapture = captureContactEmailIfEmpty(database, {
    threadId,
    contactName,
    content
  });
  const { emails } = emailCapture;
  if (emails.length > 0) {
    results.emails = emails;
  }

  const { threadId: capturedThreadId, createdCaptures } = PhoneCaptureService.processIncomingMessage({
    threadId,
    accountId,
    messageId,
    content,
    messageTimestampMs: timestampMs
  }, { database });
  results.capturedThreadId = capturedThreadId;
  results.createdCaptures = createdCaptures || [];

  if (results.createdCaptures.length > 0) {
    try {
      const globalPhoneAutomation = GlobalPhoneAutomationService.applyCaptures(capturedThreadId, results.createdCaptures, database);
      if (globalPhoneAutomation.applied) {
        console.log(`[PageApi] Global automation áp status ${globalPhoneAutomation.settings.status_id} cho ${capturedThreadId}`);
      }
    } catch (err) {
      console.warn('[PageApi] Global phone automation lỗi:', err.message);
    }
  }

  if (io && (emails.length > 0 || results.createdCaptures.length > 0)) {
    io.emit('LEAD_EXTRACTED', {
      thread_id: threadId,
      phones: results.createdCaptures.map((c) => c.normalized_phone),
      emails
    });
    if (results.createdCaptures.length > 0) {
      const phoneView = PhoneCaptureService.getContactPhoneView(capturedThreadId, database);
      io.emit('PHONE_CAPTURED', {
        thread_id: capturedThreadId,
        captures: results.createdCaptures.map((c) => ({
          id: c.id,
          normalized_phone: c.normalized_phone,
          raw_phone: c.raw_phone,
          message_id: c.message_id,
          message_timestamp_ms: c.message_timestamp_ms,
          selection_state: c.selection_state
        })),
        phone: phoneView.phone,
        phone_source: phoneView.phone_source,
        phone_captured_at: phoneView.phone_captured_at,
        phone_category: phoneView.phone_category,
        phone_category_label: phoneView.phone_category_label,
        phone_capture: phoneView.phone_capture,
        phone_candidates: phoneView.phone_candidates
      });
    }
    const targetThreadId = capturedThreadId || threadId;
    const contactPatch = GlobalPhoneAutomationService.getContactStatusPatch(targetThreadId, database);
    io.emit('CONTACT_UPDATED', {
      thread_id: targetThreadId,
      ...(contactPatch || {}),
      ...(emailCapture.changed ? { email: emailCapture.savedEmail } : {})
    });
  }
  return results;
}

function captureLeadInfoFromGraph(threadId, source, messageId, text, tsMs, database, io) {
  let emails = [];
  let emailCapture = { emails: [], savedEmail: null, changed: false };
  let createdCaptures = [];
  try {
    emailCapture = captureContactEmailIfEmpty(database, {
      threadId,
      content: text
    });
    emails = emailCapture.emails;
    ({ createdCaptures } = PhoneCaptureService.processIncomingMessage({
      threadId,
      accountId: source.owner_account_id || null,
      messageId,
      content: text,
      messageTimestampMs: tsMs
    }, { database }));
  } catch (err) {
    console.warn('[PageApi] Bắt sdt/email lỗi:', err.message);
    return;
  }
  if (!emails.length && !createdCaptures.length) return;

  if (io) {
    io.emit('LEAD_EXTRACTED', {
      thread_id: threadId,
      phones: createdCaptures.map((c) => c.normalized_phone),
      emails
    });
    if (emailCapture.changed && !createdCaptures.length) {
      io.emit('CONTACT_UPDATED', {
        thread_id: threadId,
        email: emailCapture.savedEmail
      });
    }
  }

  // Global CRM rule (opt-in) + policy campaign — copy khối xử lý sau-bắt-được
  // của pipeline Messenger cá nhân (server.js) để Page hành xử y hệt.
  try {
    const globalPhoneAutomation = GlobalPhoneAutomationService.applyCaptures(threadId, createdCaptures, database);
    if (globalPhoneAutomation.applied) {
      console.log(`[PageApi] Global automation áp status ${globalPhoneAutomation.settings.status_id} cho ${threadId}`);
    }
  } catch (err) {
    console.warn('[PageApi] Global phone automation lỗi:', err.message);
  }

  if (createdCaptures.length && io) {
    const phoneView = PhoneCaptureService.getContactPhoneView(threadId, database);
    io.emit('PHONE_CAPTURED', {
      thread_id: threadId,
      captures: createdCaptures.map((c) => ({
        id: c.id,
        normalized_phone: c.normalized_phone,
        raw_phone: c.raw_phone,
        message_id: c.message_id,
        message_timestamp_ms: c.message_timestamp_ms,
        selection_state: c.selection_state
      })),
      phone: phoneView.phone,
      phone_source: phoneView.phone_source,
      phone_captured_at: phoneView.phone_captured_at,
      phone_capture: phoneView.phone_capture,
      phone_candidates: phoneView.phone_candidates
    });
    const graphContactPatch = GlobalPhoneAutomationService.getContactStatusPatch(threadId, database);
    io.emit('CONTACT_UPDATED', {
      thread_id: threadId,
      ...(graphContactPatch || {}),
      ...(emailCapture.changed ? { email: emailCapture.savedEmail } : {})
    });

    // Thống kê campaign trả lời (tin có bắt được sdt tính là phản hồi).
    try {
      const capturedMessage = database.prepare('SELECT id FROM messages WHERE fb_message_id = ?').get(messageId);
      if (capturedMessage?.id) {
        const immediateCampaignResponse = CampaignResponseStatsService.recordIncomingResponse({
          messageId: capturedMessage.id,
          threadId,
          accountId: source.owner_account_id || null,
          observedAtMs: tsMs || Date.now()
        }, database);
        if (immediateCampaignResponse) {
          io.emit('CAMPAIGN_RESPONSE_UPDATED', { ...immediateCampaignResponse, thread_id: threadId, phone_captured: true });
        }
      }
    } catch (err) {
      console.warn('[PageApi] Campaign response stats lỗi:', err.message);
    }
  }

  // Campaign phone-capture policy (stop_remaining / thank_then_stop) — bất
  // đồng bộ, không chặn webhook; queue gửi tự route Page qua Graph API.
  if (createdCaptures.length) {
    CampaignPhoneCaptureService.handleCaptures(threadId, createdCaptures, {
      database,
      capabilityOptions: { database, getConnection: () => null }
    }).then((affectedCampaignIds) => {
      if (!io) return;
      for (const campaignId of affectedCampaignIds) {
        CampaignEventService.emit(io, CampaignRepository.getCampaign(campaignId, database));
      }
      if (affectedCampaignIds.length > 0) {
        const postPolicyPatch = GlobalPhoneAutomationService.getContactStatusPatch(threadId, database);
        io.emit('CONTACT_UPDATED', { thread_id: threadId, ...(postPolicyPatch || {}) });
      }
    }).catch((err) => {
      console.error('[PageApi] Campaign policy sau khi bắt sdt lỗi:', err.message);
    });
  }
}

const startOfTodayMs = () => new Date().setHours(0, 0, 0, 0);
const FB_LIKE_STICKER_IDS = new Set(['369239263222822', '369239343222814', '369239383222810']);

function isFacebookLikeSticker(stickerId, stickerUrl) {
  const sid = String(stickerId || '').trim();
  if (sid && FB_LIKE_STICKER_IDS.has(sid)) return true;
  const surl = String(stickerUrl || '').trim();
  return Boolean(surl && /(?:369239263222822|369239343222814|369239383222810)/.test(surl));
}

function insertGraphMessage(threadId, source, msg, database = getDb(), opts = {}) {
  const messageId = msg.id || msg.mid;
  if (!messageId) return null;
  const existing = database.prepare('SELECT id FROM messages WHERE fb_message_id = ?').get(messageId);
  if (existing) return null;

  const pageId = String(source.external_id);
  const fromId = String(msg.from?.id || opts.senderId || 'unknown');
  const isOutgoing = fromId === pageId;
  let text = msg.message || null;
  let mediaType = 'text';
  let mediaUrl = null;
  const att = (msg.attachments?.data || [])[0];
  if (isFacebookLikeSticker(msg.sticker_id, msg.sticker) && (!text || !String(text).trim())) {
    text = '👍';
  } else if (att) {
    const mime = String(att.mime_type || '').toLowerCase();
    const imgUrl = att.image_data?.url || att.image_data?.preview_url || att.image_url || null;
    const vidUrl = att.video_data?.url || att.video_data?.preview_url || att.video_url || null;
    const audUrl = att.audio_data?.url || att.audio_url || null;
    const fileUrl = att.file_url || null;
    if (mime.startsWith('image/') || (!mime && imgUrl)) {
      mediaType = 'image';
      mediaUrl = imgUrl || fileUrl;
    } else if (mime.startsWith('video/') || (!mime && vidUrl)) {
      mediaType = 'video';
      mediaUrl = vidUrl || imgUrl || fileUrl;
    } else if (mime.startsWith('audio/') || (!mime && audUrl)) {
      mediaType = 'voice';
      mediaUrl = audUrl || fileUrl;
    } else if (fileUrl || imgUrl || vidUrl || audUrl) {
      mediaType = imgUrl ? 'image' : (vidUrl ? 'video' : (audUrl ? 'voice' : 'file'));
      mediaUrl = fileUrl || imgUrl || vidUrl || audUrl;
    } else if (!text || !String(text).trim()) {
      const cardTitle = String(att.generic_template?.title || att.name || '').trim();
      text = cardTitle || '[Đính kèm]';
    }
  } else if (msg.sticker && /^https?:\/\//i.test(String(msg.sticker).trim())) {
    mediaType = 'image';
    mediaUrl = String(msg.sticker).trim();
  }
  const rawTs = msg.created_time ? new Date(msg.created_time).getTime() : Date.now();
  const ts = (Number.isFinite(rawTs) && rawTs > 0) ? Math.min(rawTs, Date.now() + 60000) : Date.now();
  const trimmedText = text ? String(text).trim() : '';
  if (!mediaUrl && (!trimmedText || isKnownPageSystemNotice(trimmedText))) return null;
  if (isOutgoing && text) {
    const existingPending = database.prepare("SELECT id, fb_message_id, delivery_status FROM messages WHERE thread_id = ? AND is_outgoing = 1 AND attachment_id IS NULL AND (media_type IS NULL OR media_type = 'text') AND content = ? AND ABS(COALESCE(timestamp_ms, 0) - ?) <= 300000 AND (fb_message_id LIKE 'pending_%' OR fb_message_id LIKE 'dom_%' OR delivery_status != 'sent') ORDER BY (delivery_status = 'pending') DESC, id DESC LIMIT 1").get(threadId, text, ts);
    if (existingPending) {
      const wasUnsent = existingPending.delivery_status !== 'sent';
      database.prepare("UPDATE messages SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL WHERE id = ?").run(messageId, existingPending.id);
      return wasUnsent ? existingPending.id : null;
    }
    // Gửi [Ảnh/Video/File + Text] trên Page bắn 2 lệnh Graph API riêng (mid_ảnh và mid_chữ),
    // trong khi CRM lưu gộp trên 1 bản ghi (attachment_id IS NOT NULL + content = text).
    // Khi webhook/poller kéo mid_chữ về, bỏ qua không tạo thêm bong bóng chữ trùng lặp.
    if (!att && mediaType === 'text' && trimmedText) {
      const companionAttachmentRow = database.prepare(`
        SELECT id FROM messages
        WHERE thread_id = ? AND is_outgoing = 1
          AND (attachment_id IS NOT NULL OR (media_type IS NOT NULL AND media_type != 'text'))
          AND TRIM(COALESCE(content, '')) = ?
          AND (
            ABS(COALESCE(timestamp_ms, 0) - ?) <= 180000
            OR datetime(created_at) >= datetime('now', '-180 seconds')
          )
        ORDER BY id DESC LIMIT 1
      `).get(threadId, trimmedText, ts);
      if (companionAttachmentRow) {
        return null;
      }
    }
  }

  // Thông báo hệ thống của Meta (handover AI agent...): webhook echo đẩy về
  // như tin Page gửi (outgoing) — không phải tin thật, không lưu (guard WS
  // server.js:2491 chỉ phủ đường extension). Tin kèm media thì giữ nguyên.
  if (!att && text && isKnownPageSystemNotice(text)) return null;

  // Đánh dấu chưa đọc CHỈ khi tin MỚI HƠN mọi tin hiện có của thread: wave
  // quét trễ chèn lại tin ĐÃ xem (ts backdate <= mốc cũ) không được đè cờ
  // "đã đọc" (unread_manual=-1) của operator — chấm chưa đọc hồi sinh sau
  // khi đọc xong (reproduce 2026-10-07 17:37). Thêm gate "hôm nay": backfill
  // tin cũ (trước hôm nay) không được bật chưa đọc — hội thoại 14/10 được
  // kéo lại không hồi sinh badge (2026-10-21).
  const shouldMarkUnread = opts.markUnread && !isOutgoing
    && ts >= startOfTodayMs()
    && ts > Number(database.prepare(
      'SELECT MAX(COALESCE(timestamp_ms, 0)) AS m FROM messages WHERE thread_id = ?'
    ).get(threadId)?.m || 0);

  // sequence_order: xếp sau tin cuối cùng trong thread
  const maxSeqRow = database.prepare(
    'SELECT MAX(COALESCE(sequence_order, id)) AS max_seq FROM messages WHERE thread_id = ?'
  ).get(threadId);
  const nextSeq = (Number.isFinite(Number(maxSeqRow?.max_seq)) && Number(maxSeqRow.max_seq) > 0)
    ? Number(maxSeqRow.max_seq) + 1 : 1;

  const result = database.prepare(`
    INSERT INTO messages (thread_id, fb_message_id, sender_id, content, media_type, media_url, is_outgoing, sender_role, sequence_order, delivery_status, timestamp_ms, timestamp_source, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'sent', ?, ?, ?)
  `).run(
    threadId, messageId, fromId, text, mediaType, mediaUrl,
    isOutgoing ? 1 : 0, isOutgoing ? 'operator' : 'customer',
    nextSeq, ts, opts.timestampSource || 'webhook', new Date(ts).toISOString()
  );

  // last_activity bám theo THỜI GIAN TIN THẬT (ts), không fake "now":
  // bump CURRENT_TIMESTAMP trên tin backfill cũ biến hội thoại 14/10 thành
  // "hoạt động hôm nay" + nhặt lại cờ chưa đọc (2026-10-21). align tự tiến
  // khi tin mới hơn, tự kéo lùi khi lệch quá 5 phút.
  ConversationRepository.alignThreadActivity(threadId, null, ts, database);

  // Tin khách đến có text: bắt sdt/email (parity Messenger cá nhân).
  if (!isOutgoing && text) {
    captureLeadInfoFromGraph(threadId, source, messageId, text, ts, database, opts.io || null);
  }

  // Tin khách đến REALTIME (watcher/webhook): đánh dấu chưa đọc để hội thoại
  // đẩy lên đầu danh sách (sort unread-first phía client). Backfill lịch sử
  // KHÔNG đánh dấu - import page không làm unread hàng loạt.
  if (shouldMarkUnread) {
    database.prepare("UPDATE threads SET is_unread = 1, unread_manual = 1 WHERE id = ?").run(threadId);
  } else if (isOutgoing && ts >= startOfTodayMs()) {
    database.prepare("UPDATE threads SET is_unread = 0, unread_manual = -1 WHERE id = ?").run(threadId);
  }

  // Webhook event có thể về TRỄ (poll 5s + latency Meta) — tin gửi trước đang
  // chờ xử lý làm tin khách bị append SAI VỊ TRÍ (dưới tin operator gửi sau).
  // Chuẩn hóa sequence_order theo (timestamp_ms, id) để thứ tự bubble đúng
  // tuyệt đối — client chèn tin mới theo sequence nên live view cũng tự đúng.
  resequenceThreadByTimestamp(threadId, database);

  // Tin KHÁCH đến có text: quét SĐT/email điền vào cột thông tin khách hàng.
  // Đây là điểm hội tụ duy nhất của webhook/watcher/backfill nên gắn một chỗ
  // là phủ hết mọi đường. Echo/tin operator (isOutgoing) bị bỏ qua.
  if (!isOutgoing && text) {
    captureContactLeads({
      threadId,
      accountId: source.owner_account_id ? String(source.owner_account_id) : null,
      messageId,
      content: text,
      timestampMs: ts
    }, opts.io || null, database);
  }

  return result.lastInsertRowid;
}

function resequenceThreadByTimestamp(threadId, database) {
  const rows = database.prepare(
    'SELECT id FROM messages WHERE thread_id = ? ORDER BY COALESCE(timestamp_ms, 0) ASC, id ASC'
  ).all(threadId);
  const upd = database.prepare('UPDATE messages SET sequence_order = ? WHERE id = ?');
  database.transaction(() => {
    rows.forEach((r, i) => upd.run(i + 1, r.id));
  })();
}

function mediaUrlOf(msg) {
  const att = (msg.attachments?.data || [])[0];
  if (att) {
    const url = att.image_data?.url || att.image_data?.preview_url || att.image_url
      || att.video_data?.url || att.video_data?.preview_url || att.video_url
      || att.audio_data?.url || att.audio_url
      || att.file_url || null;
    if (url) return url;
  }
  if (msg.sticker && /^https?:\/\//i.test(String(msg.sticker).trim()) && !isFacebookLikeSticker(msg.sticker_id, msg.sticker)) {
    return String(msg.sticker).trim();
  }
  return null;
}

async function enrichAttachmentUrls(msg, token, database) {
  const att = (msg.attachments?.data || [])[0];
  if (!att) return;
  if (mediaUrlOf(msg)) return;
  if (!att.id && !msg.id) return;
  const res = await graphGet(msg.id + '/attachments', {
    fields: 'mime_type,name,image_data,video_data,audio_data,file_url',
    access_token: token,
  }, database);
  if (res.error) throw new Error('attachments LỖI: ' + (res.error.message || ''));
  const full = (res.data || [])[0];
  if (!full) return;
  if (full.image_data?.url) att.image_url = full.image_data.url;
  if (full.video_data?.url) att.video_url = full.video_data.url;
  else if (full.video_data?.preview_url) att.video_url = full.video_data.preview_url;
  if (full.audio_data?.url) att.audio_url = full.audio_data.url;
  if (full.file_url) att.file_url = full.file_url;
}

function backfillMediaUrlOnExistingRow(msg, database) {
  const url = mediaUrlOf(msg);
  if (!url || !msg.id) return false;
  const upd = database.prepare(`
    UPDATE messages SET media_url = ?
    WHERE fb_message_id = ? AND (media_url IS NULL OR media_url = '')
  `).run(url, String(msg.id));
  return upd.changes > 0;
}

const SYNTHETIC_FB_MSG_ID_RE = /^(?:dom_|history_|network_|websocket_|mercury_|xhr_|local_|sidebar_preview_|pending_)/i;

async function refreshMessageMediaUrl(row, database = getDb()) {
  const fbMsgId = String(row?.fb_message_id || '').trim();
  const threadId = String(row?.thread_id || '').trim();
  if (!threadId || !fbMsgId || SYNTHETIC_FB_MSG_ID_RE.test(fbMsgId)) {
    return {
      url: null,
      code: 'UNSUPPORTED_MESSAGE_ID',
      error: 'Tin nhắn này không hỗ trợ lấy lại ảnh từ Facebook Graph API.',
    };
  }

  const source = database.prepare(`
    SELECT s.id, s.source_type, s.status
    FROM threads t
    JOIN inbox_sources s ON s.id = t.source_id
    WHERE t.id = ?
    LIMIT 1
  `).get(threadId);

  if (!source || source.source_type !== 'page_messenger') {
    return {
      url: null,
      code: 'NOT_PAGE_THREAD',
      error: 'Chỉ hỗ trợ tự lấy lại ảnh cho hội thoại Fanpage.',
    };
  }

  if (String(source.status || '').toUpperCase() === 'TOKEN_EXPIRED') {
    return {
      url: null,
      code: 'TOKEN_EXPIRED',
      error: 'Token Fanpage đã hết hạn. Hãy bấm "Lấy lại token" rồi tải lại ảnh.',
    };
  }

  const token = InboxSourceService.getDecryptedToken(source.id);
  if (!token) {
    return {
      url: null,
      code: 'NO_PAGE_TOKEN',
      error: 'Fanpage chưa có Page Access Token để tải lại ảnh.',
    };
  }

  const res = await graphGet(fbMsgId + '/attachments', {
    fields: 'mime_type,name,image_data,video_data,audio_data,file_url',
    access_token: token,
  }, database);

  if (res?.error) {
    if (isPermanentPageTokenError(res.error)) {
      return {
        url: null,
        code: 'TOKEN_EXPIRED',
        error: 'Token Fanpage đã hết hạn. Hãy bấm "Lấy lại token" rồi tải lại ảnh.',
      };
    }
    return {
      url: null,
      code: 'GRAPH_ERROR',
      error: res.error.message || 'Facebook không trả về dữ liệu đính kèm.',
    };
  }

  const items = Array.isArray(res?.data) ? res.data : [];
  for (const full of items) {
    const freshUrl = full?.image_data?.url
      || full?.video_data?.url
      || full?.video_data?.preview_url
      || full?.audio_data?.url
      || full?.file_url
      || null;
    if (freshUrl && /^https?:\/\//i.test(String(freshUrl))) {
      return { url: String(freshUrl), code: null, error: null };
    }
  }

  return {
    url: null,
    code: 'ATTACHMENT_UNAVAILABLE',
    error: 'Ảnh đã bị xóa hoặc không còn tồn tại trên Facebook.',
  };
}

async function backfillHistoricalContactLeads(io, database = getDb()) {
  let lastScannedMsgId = 0;
  try {
    database.exec(`CREATE TABLE IF NOT EXISTS system_settings (key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    const wm = database.prepare("SELECT value FROM system_settings WHERE key = 'lead_backfill_max_msg_id_v2'").get();
    lastScannedMsgId = Math.max(0, Number.parseInt(String(wm?.value || '0'), 10) || 0);
  } catch (_) {}

  const maxIdRow = database.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM messages').get();
  const currentMaxMsgId = Number(maxIdRow?.max_id || 0);
  if (currentMaxMsgId <= lastScannedMsgId) {
    return { scanned: 0, filled: 0 };
  }

  const rows = database.prepare(`
    SELECT DISTINCT m.thread_id AS thread_id, t.account_id AS account_id
    FROM messages m
    JOIN threads t ON t.id = m.thread_id
    LEFT JOIN inbox_sources s ON s.id = t.source_id
    WHERE m.id > ?
      AND m.is_outgoing = 0
      AND m.content IS NOT NULL AND TRIM(m.content) != ''
      AND (
        m.content GLOB '*[0-9０-９]*'
        OR m.content LIKE '%@%'
        OR LOWER(m.content) LIKE '%không%'
      )
  `).all(lastScannedMsgId);
  if (rows.length === 0) {
    try {
      database.prepare(`
        INSERT INTO system_settings (key, value, updated_at) VALUES ('lead_backfill_max_msg_id_v2', ?, CURRENT_TIMESTAMP)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
      `).run(String(currentMaxMsgId));
    } catch (_) {}
    console.log('[PageLeads] Quét bù: không có hội thoại mới nào chứa ứng viên SĐT/email.');
    return { scanned: 0, filled: 0 };
  }
  console.log(`[PageLeads] Quét bù lịch sử SĐT (Cũ & Mới): đang rà ${rows.length} hội thoại...`);

  let filled = 0;
  for (let i = 0; i < rows.length; i++) {
    const { thread_id, account_id } = rows[i];
    // Quét từ tin mới nhất lùi về tin cũ nhất để SĐT mới nhất được chọn làm số chính
    // (nếu chưa có), đồng thời mọi SĐT cũ hơn đều được lưu đầy đủ vào contact_phone_captures ("Số cũ").
    const msgs = database.prepare(`
      SELECT id, fb_message_id, content, timestamp_ms FROM messages
      WHERE thread_id = ? AND is_outgoing = 0
        AND content IS NOT NULL AND TRIM(content) != ''
        AND (
          content GLOB '*[0-9０-９]*'
          OR content LIKE '%@%'
          OR LOWER(content) LIKE '%không%'
        )
      ORDER BY COALESCE(timestamp_ms, 0) DESC, id DESC
    `).all(thread_id);
    let threadFilled = false;
    for (const m of msgs) {
      const stableMessageId = (m.fb_message_id && String(m.fb_message_id).trim())
        ? String(m.fb_message_id).trim()
        : `local_msg_${m.id}`;
      const r = captureContactLeads({
        threadId: thread_id,
        accountId: account_id ? String(account_id) : null,
        messageId: stableMessageId,
        content: m.content,
        timestampMs: m.timestamp_ms
      }, null, database);
      if (r.emails.length > 0 || r.createdCaptures.length > 0) threadFilled = true;
    }
    if (threadFilled) {
      filled++;
      if (io) {
        const phoneView = PhoneCaptureService.getContactPhoneView(thread_id, database);
        const statusPatch = GlobalPhoneAutomationService.getContactStatusPatch(thread_id, database) || {};
        io.emit('CONTACT_UPDATED', {
          thread_id,
          phone: phoneView.phone,
          phone_category: phoneView.phone_category,
          phone_category_label: phoneView.phone_category_label,
          phone_source: phoneView.phone_source,
          phone_captured_at: phoneView.phone_captured_at,
          ...statusPatch,
        });
      }
    }
    // Nhả event loop giữa các thread — không chặn watcher/backfill/UI
    if (i % 8 === 7) await new Promise((r2) => setTimeout(r2, 35));
  }
  try {
    database.prepare(`
      INSERT INTO system_settings (key, value, updated_at) VALUES ('lead_backfill_max_msg_id_v2', ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP
    `).run(String(currentMaxMsgId));
  } catch (_) {}
  console.log(`[PageLeads] ✅ Quét bù xong: ${filled}/${rows.length} hội thoại có thêm SĐT/email cũ & mới.`);
  return { scanned: rows.length, filled };
}

module.exports = {
  alignPageThreadFromStoredMessages,
  captureContactLeads,
  captureLeadInfoFromGraph,
  startOfTodayMs,
  insertGraphMessage,
  resequenceThreadByTimestamp,
  mediaUrlOf,
  enrichAttachmentUrls,
  backfillMediaUrlOnExistingRow,
  refreshMessageMediaUrl,
  backfillHistoricalContactLeads,
};
