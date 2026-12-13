const MessageQueueRepository = require('../repositories/MessageQueueRepository');
const OutboundConfirmationService = require('./OutboundConfirmationService');
const ConversationRepository = require('../repositories/ConversationRepository');

let defaultDb;
function getDefaultDb() {
  if (!defaultDb) defaultDb = require('../database/db');
  return defaultDb;
}

function updateQueueStatusFromClientMessage(clientMessageId, status, errorReason = null, database = getDefaultDb()) {
  if (typeof clientMessageId !== 'string' || !clientMessageId.startsWith('queue_')) return false;
  const queueId = clientMessageId.slice('queue_'.length);
  if (!queueId) return false;
  return MessageQueueRepository.updateStatus(queueId, status, errorReason, database);
}

function parseUtcTimestampMs(value) {
  if (!value) return 0;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const raw = String(value).trim();
  if (!raw) return 0;
  const iso = raw.includes('T') ? raw : `${raw.replace(' ', 'T')}Z`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeMediaKind(mediaType) {
  const lower = String(mediaType || '').trim().toLowerCase();
  if (!lower || lower === 'text' || lower === 'call') return '';
  if (lower.startsWith('video')) return 'video';
  if (lower === 'file' || lower.startsWith('application/')) return 'file';
  if (lower.startsWith('image') || lower === 'photo') return 'image';
  return lower;
}

class OutboundDomCorrelationService {
  static parseUtcTimestampMs(value) {
    return parseUtcTimestampMs(value);
  }

  static markAttemptAndQueueSent(database, messageRow, confirmedFbId = null, confirmationSource = 'personal_dom', effectiveTsMs = 0) {
    if (!database || !messageRow) return;
    const OutboundAttemptRepository = require('../repositories/OutboundAttemptRepository');
    const OutboundAttachmentRepository = require('../repositories/OutboundAttachmentRepository');
    const liveRow = (messageRow.latest_attempt_id !== undefined && messageRow.attachment_id !== undefined && messageRow.client_message_id !== undefined)
      ? messageRow
      : database.prepare('SELECT id, client_message_id, attachment_id, latest_attempt_id, fb_message_id FROM messages WHERE id = ?').get(messageRow.id);
    if (!liveRow) return;
    const finalFbId = confirmedFbId || liveRow.fb_message_id || null;
    const normalizedSource = (confirmationSource === 'page_dom_observer' || confirmationSource === 'page_dom')
      ? 'page_dom'
      : (confirmationSource === 'composer_dispatched' ? 'composer_dispatched' : 'personal_dom');
    if (liveRow.latest_attempt_id) {
      OutboundAttemptRepository.transition(
        liveRow.latest_attempt_id,
        ['queued', 'dispatching', 'awaiting_confirmation'],
        'sent',
        {
          confirmed_at: new Date(effectiveTsMs || Date.now()).toISOString(),
          confirmation_message_id: finalFbId,
          confirmation_source: normalizedSource
        },
        database
      );
      const attempt = OutboundAttemptRepository.getById(liveRow.latest_attempt_id, database);
      if (attempt && attempt.queue_id) {
        MessageQueueRepository.updateStatus(attempt.queue_id, 'sent', null, database);
      }
      if (attempt && attempt.attachment_id) {
        OutboundAttachmentRepository.transition(
          attempt.attachment_id,
          ['queued', 'sending'],
          'sent',
          {},
          database
        );
      }
    }
    if (liveRow.attachment_id) {
      OutboundAttachmentRepository.transition(
        liveRow.attachment_id,
        ['queued', 'sending'],
        'sent',
        {},
        database
      );
    }
    if (liveRow.client_message_id) {
      updateQueueStatusFromClientMessage(liveRow.client_message_id, 'sent', null, database);
    }
  }

  static bareSnowflakePart(fbMessageId) {
    if (!fbMessageId) return null;
    const cleaned = String(fbMessageId)
      .replace(/::[^:]+$/, '')
      .replace(/_media$/, '')
      .replace(/__bubble_\d+$/, '')
      .trim();
    const m = cleaned.match(/^(?:\d+@(?:msgr|g\.us)\.)?(\d{15,21})$/);
    return m ? m[1] : null;
  }

  static hasRecentCrmImageOutbound(database, threadId, observedTimestamp = 0) {
    const observed = Number(observedTimestamp) || Date.now();
    return Boolean(database.prepare(`
      SELECT 1 FROM messages
      WHERE thread_id = ? AND is_outgoing = 1
        AND client_message_id IS NOT NULL
        AND media_type = 'image'
        AND ABS(COALESCE(NULLIF(timestamp_ms, 0), ?) - ?) <= 180000
      LIMIT 1
    `).get(threadId, observed, observed));
  }

  static findTemporaryIdUpgrade(database, threadId, message, isMedia = false) {
    if (!message?.fb_message_id) return null;
    const sfTs = ConversationRepository.extractSnowflakeTimestampMs(message.fb_message_id);
    const observedTimestamp = sfTs > 0
      ? sfTs
      : (Number(message.timestamp_ms) || Date.parse(message.created_at || '') || Date.now());
    const bareSf = this.bareSnowflakePart(message.fb_message_id);

    if (bareSf) {
      const exactSfMatch = database.prepare(`
        SELECT id, client_message_id, fb_message_id, timestamp_ms, attachment_id, media_url, media_type
        FROM messages
        WHERE thread_id = ? AND is_outgoing = 1
          AND fb_message_id IS NOT NULL AND fb_message_id != ?
          AND (fb_message_id = ? OR fb_message_id LIKE '%@msgr.' || ?)
        ORDER BY id DESC
        LIMIT 1
      `).get(threadId, message.fb_message_id, bareSf, bareSf);
      if (exactSfMatch) return exactSfMatch;
    }

    if (isMedia) {
      const incomingMediaType = String(message.media_type || '').toLowerCase();
      const candidates = database.prepare(`
        SELECT id, client_message_id, fb_message_id, timestamp_ms, created_at, attachment_id, media_url, media_type, delivery_status
        FROM messages
        WHERE thread_id = ? AND is_outgoing = 1 AND delivery_status IN ('sent', 'pending', 'failed')
          AND (client_message_id IS NOT NULL OR attachment_id IS NOT NULL)
          AND fb_message_id IS NOT NULL AND fb_message_id != ?
          AND (
            delivery_status = 'pending'
            OR fb_message_id LIKE 'pending_%'
            OR fb_message_id LIKE 'dom_%'
            OR fb_message_id LIKE '%__bubble_%'
            OR (fb_message_id GLOB '[0-9]*' AND fb_message_id NOT LIKE '%@msgr.%')
            OR (client_message_id IS NOT NULL AND media_url IS NULL AND attachment_id IS NULL)
          )
          AND (attachment_id IS NOT NULL OR (media_type IS NOT NULL AND media_type != 'text'))
        ORDER BY id ASC
        LIMIT 10
      `).all(threadId, message.fb_message_id);

      for (const row of candidates) {
        const rowMediaType = normalizeMediaKind(row.media_type);
        const obsMediaType = normalizeMediaKind(incomingMediaType);
        if (obsMediaType && rowMediaType && obsMediaType !== rowMediaType) {
          continue;
        }
        const rowBareSf = this.bareSnowflakePart(row.fb_message_id);
        if (bareSf && rowBareSf && bareSf !== rowBareSf) {
          continue;
        }
        const createdMs = parseUtcTimestampMs(row.created_at);
        if (sfTs > 0 && createdMs > 0 && sfTs < createdMs - 5000) {
          continue;
        }
        const refTime = createdMs > 0 ? createdMs : (Number(row.timestamp_ms) || observedTimestamp);
        if (Math.abs(refTime - observedTimestamp) <= 120000) {
          return row;
        }
      }
      return null;
    }

    // Direct client_message_id match when confirmFromRenderedBubble carries the exact cmid
    if (message.client_message_id) {
      const exactCmidMatch = database.prepare(`
        SELECT id, client_message_id, fb_message_id, timestamp_ms
        FROM messages
        WHERE thread_id = ? AND is_outgoing = 1 AND client_message_id = ?
          AND fb_message_id IS NOT NULL AND fb_message_id != ?
          AND attachment_id IS NULL AND (media_type IS NULL OR media_type = 'text')
        LIMIT 1
      `).get(threadId, String(message.client_message_id), message.fb_message_id);
      if (exactCmidMatch) return exactCmidMatch;
    }

    // Text upgrade: match a CRM text row that still holds a temporary ID
    // ('pending_*' or bare numeric OTID without '@msgr.' or delivery_status='pending')
    // within 90s of the observed message. Prioritize pending_*/dom_confirmed_* in
    // strict FIFO (id ASC) so rapid bursts of identical text ("alo", "alo") never
    // overwrite each other out of order.
    const incomingIsBareOtid = /^[0-9]+$/.test(String(message.fb_message_id || ''));
    return database.prepare(`
      SELECT id, client_message_id, fb_message_id, timestamp_ms
      FROM messages
      WHERE thread_id = ? AND is_outgoing = 1 AND (delivery_status = 'sent' OR delivery_status = 'pending')
        AND fb_message_id IS NOT NULL AND fb_message_id != ?
        AND (
          fb_message_id LIKE 'pending_%'
          OR fb_message_id LIKE 'dom_confirmed_%'
          OR delivery_status = 'pending'
          OR (? = 0 AND fb_message_id GLOB '[0-9]*' AND fb_message_id NOT LIKE '%@msgr.%')
        )
        AND COALESCE(content, '') = COALESCE(?, '')
        AND attachment_id IS NULL AND (media_type IS NULL OR media_type = 'text')
        AND ABS(COALESCE(NULLIF(timestamp_ms, 0), ?) - ?) <= 90000
      ORDER BY
        CASE
          WHEN fb_message_id LIKE 'pending_%' OR fb_message_id LIKE 'dom_confirmed_%' OR delivery_status = 'pending' THEN 0
          ELSE 1
        END ASC,
        id ASC
      LIMIT 1
    `).get(
      threadId,
      message.fb_message_id,
      incomingIsBareOtid ? 1 : 0,
      message.content || '',
      observedTimestamp,
      observedTimestamp
    );
  }

  static collapseStoredTemporaryIdUpgrades(database, threadId) {
    const officialRows = database.prepare(`
      SELECT * FROM messages
      WHERE thread_id = ? AND is_outgoing = 1
        AND (fb_message_id LIKE 'mid.%' OR fb_message_id LIKE '%@msgr.%')
        AND fb_message_id NOT LIKE '%__bubble_%'
        AND client_message_id IS NULL
        AND attachment_id IS NULL
        AND latest_attempt_id IS NULL
      ORDER BY id ASC
    `).all(threadId);
    let collapsed = 0;
    for (const official of officialRows) {
      const temporary = this.findTemporaryIdUpgrade(database, threadId, official, this.isMediaConfirmationEvent(official));
      if (!temporary || Number(temporary.id) === Number(official.id)) continue;
      const hasAttemptRef = database.prepare('SELECT 1 FROM outbound_attempts WHERE message_id = ? LIMIT 1').get(official.id);
      if (hasAttemptRef) continue;
      database.prepare('DELETE FROM messages WHERE id = ?').run(official.id);
      const sfTs = ConversationRepository.extractSnowflakeTimestampMs(official.fb_message_id) || Number(official.timestamp_ms) || 0;
      database.prepare(`
        UPDATE OR IGNORE messages SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL,
          media_type = CASE WHEN attachment_id IS NOT NULL THEN media_type ELSE COALESCE(?, media_type) END,
          media_url = CASE WHEN attachment_id IS NOT NULL THEN media_url ELSE COALESCE(?, media_url) END,
          local_media_path = CASE WHEN attachment_id IS NOT NULL THEN NULL ELSE COALESCE(?, local_media_path) END,
          timestamp_ms = CASE WHEN ? > 0 THEN ? ELSE timestamp_ms END,
          timestamp_source = COALESCE(?, timestamp_source) WHERE id = ?
      `).run(official.fb_message_id, official.media_type, official.media_url, official.local_media_path,
        sfTs, sfTs, sfTs > 0 ? 'facebook_payload' : official.timestamp_source, temporary.id);
      this.markAttemptAndQueueSent(database, temporary, official.fb_message_id, 'personal_dom', sfTs);
      collapsed += 1;
    }
    return collapsed;
  }

  static mediaParentMessageId(fbMessageId) {
    const value = String(fbMessageId || '').replace(/::[^:]+(?::[^:]+)?$/, '');
    const m = value.match(/^(.+?)_media(?:_(\d+))?$/);
    if (!m) return null;
    const idx = m[2] ? Number(m[2]) : 0;
    return idx > 0 ? `${m[1]}__bubble_${idx}` : m[1];
  }

  static mergeMediaCompanion(database, threadId, message, isOutgoing) {
    const parentFbMessageId = this.mediaParentMessageId(message?.fb_message_id);
    if (!parentFbMessageId) return null;
    const scopedParentId = `${parentFbMessageId}::${threadId}`;
    const baseWithoutBubble = parentFbMessageId.replace(/__bubble_\d+$/, '');
    const parent = database.prepare(`
      SELECT * FROM messages
      WHERE thread_id = ? AND fb_message_id IN (?, ?, ?, ?)
      LIMIT 1
    `).get(threadId, parentFbMessageId, scopedParentId, baseWithoutBubble, `${baseWithoutBubble}::${threadId}`);
    const mergedIsOutgoing = (isOutgoing || Number(parent?.is_outgoing) === 1) ? 1 : 0;

    if (isOutgoing) {
      if (parent && (parent.attachment_id || parent.client_message_id)) {
        database.prepare(`UPDATE messages SET
          media_type = CASE WHEN attachment_id IS NOT NULL THEN media_type ELSE COALESCE(?, media_type) END,
          media_url = CASE WHEN attachment_id IS NOT NULL THEN media_url ELSE COALESCE(?, media_url) END,
          local_media_path = CASE WHEN attachment_id IS NOT NULL THEN NULL ELSE COALESCE(local_media_path, ?) END
          WHERE id = ?`).run(message.media_type || null, message.media_url || null,
            message.local_media_path || null, parent.id);
        this.markAttemptAndQueueSent(database, parent, parentFbMessageId, 'personal_dom', Number(message.timestamp_ms) || 0);
        return database.prepare('SELECT * FROM messages WHERE id = ?').get(parent.id);
      }
      const temporary = this.findTemporaryIdUpgrade(database, threadId, {
        ...message, fb_message_id: parentFbMessageId
      }, true);
      if (temporary) {
        if (parent && parent.id !== temporary.id) database.prepare('DELETE FROM messages WHERE id = ?').run(parent.id);
        database.prepare(`
          UPDATE messages SET fb_message_id = ?,
            media_type = CASE WHEN attachment_id IS NOT NULL THEN media_type ELSE COALESCE(?, media_type) END,
            media_url = CASE WHEN attachment_id IS NOT NULL THEN media_url ELSE COALESCE(?, media_url) END,
            local_media_path = CASE WHEN attachment_id IS NOT NULL THEN NULL ELSE COALESCE(local_media_path, ?) END,
            timestamp_ms = timestamp_ms,
            timestamp_source = timestamp_source,
            sequence_order = sequence_order,
            content = CASE
              WHEN TRIM(COALESCE(content, '')) GLOB '[0-9]*'
               AND LENGTH(TRIM(COALESCE(content, ''))) <= 2
               AND CAST(TRIM(content) AS INTEGER) = CAST((? / 60000) AS INTEGER) % 60
              THEN '' ELSE content END
          WHERE id = ?
        `).run(parentFbMessageId, message.media_type || null, message.media_url || null,
          message.local_media_path || null,
          Number(message.timestamp_ms) || 0, temporary.id);
        this.markAttemptAndQueueSent(database, temporary, parentFbMessageId, 'personal_dom', Number(message.timestamp_ms) || 0);
        return database.prepare('SELECT * FROM messages WHERE id = ?').get(temporary.id);
      }
    }
    if (!parent) return null;
    database.prepare(`
      UPDATE messages SET
        media_type = CASE WHEN attachment_id IS NOT NULL THEN media_type WHEN ? IS NOT NULL AND ? != 'text' THEN ? ELSE media_type END,
        media_url = CASE WHEN attachment_id IS NOT NULL THEN media_url ELSE COALESCE(?, media_url) END,
        local_media_path = CASE WHEN attachment_id IS NOT NULL THEN NULL ELSE COALESCE(?, local_media_path) END,
        timestamp_ms = CASE WHEN ? > 0 THEN ? ELSE timestamp_ms END,
        timestamp_source = COALESCE(?, timestamp_source),
        sequence_order = COALESCE(?, sequence_order),
        is_outgoing = ?,
        sender_id = CASE WHEN ? = 1 THEN COALESCE(sender_id, 'current_user') ELSE sender_id END,
        sender_role = CASE WHEN ? = 1 THEN 'operator' ELSE sender_role END,
        direction_status = CASE WHEN ? = 1 THEN 'confirmed' ELSE direction_status END,
        content = CASE
          WHEN TRIM(COALESCE(content, '')) GLOB '[0-9]*'
           AND LENGTH(TRIM(COALESCE(content, ''))) <= 2
           AND CAST(TRIM(content) AS INTEGER) = CAST((? / 60000) AS INTEGER) % 60
          THEN '' ELSE content END
      WHERE id = ?
    `).run(message.media_type || null, message.media_type || null, message.media_type || null,
      message.media_url || null, message.local_media_path || null,
      Number(message.timestamp_ms) || 0, Number(message.timestamp_ms) || 0, message.timestamp_source || null,
      Number.isFinite(Number(message.sequence_order)) ? Number(message.sequence_order) : null,
      mergedIsOutgoing,
      mergedIsOutgoing, mergedIsOutgoing, mergedIsOutgoing,
      Number(message.timestamp_ms) || 0, parent.id);
    return database.prepare('SELECT * FROM messages WHERE id = ?').get(parent.id);
  }

  static collapseStoredMediaCompanions(database, threadId) {
    const companions = database.prepare(`
      SELECT media.id AS media_id, media.media_type, media.media_url, media.local_media_path
      FROM messages media
      WHERE media.thread_id = ?
        AND (media.fb_message_id GLOB '*_media*' AND (media.fb_message_id LIKE '%_media' OR media.fb_message_id LIKE '%_media::%' OR media.fb_message_id GLOB '*_media_[0-9]*'))
        AND media.client_message_id IS NULL
        AND media.attachment_id IS NULL
        AND media.latest_attempt_id IS NULL
    `).all(threadId);
    for (const row of companions) {
      const media = database.prepare('SELECT * FROM messages WHERE id = ?').get(row.media_id);
      const merged = this.mergeMediaCompanion(database, threadId, media, Boolean(media.is_outgoing));
      if (merged && Number(merged.id) !== Number(row.media_id)) {
        database.prepare('DELETE FROM messages WHERE id = ?').run(row.media_id);
      }
    }
    return companions.length;
  }

  static isMediaConfirmationEvent(m) {
    return !!(m?.media_url || (m?.media_type && m.media_type !== 'text'));
  }

  static matchPendingOutboundByRawContent(database, threadId, rawContent) {
    if (!rawContent) return null;
    const windowSeconds = Math.round(OutboundConfirmationService.DEFAULT_CONFIRMATION_WINDOW_MS / 1000);
    const candidate = database.prepare(`
      SELECT outbound.id, outbound.client_message_id, outbound.content FROM messages outbound
      LEFT JOIN outbound_attempts attempt ON outbound.latest_attempt_id = attempt.id
      LEFT JOIN message_queue queued ON (
        outbound.client_message_id = 'queue_' || queued.id
        OR attempt.id = queued.outbound_attempt_id
      )
      WHERE outbound.thread_id = ? AND outbound.is_outgoing = 1
        AND (
          outbound.delivery_status = 'pending'
          OR outbound.fb_message_id LIKE 'pending_%'
          OR (outbound.fb_message_id GLOB '[0-9]*' AND outbound.fb_message_id NOT LIKE '%@msgr.%')
        )
        AND datetime(outbound.created_at) >= datetime('now', '-' || ? || ' seconds')
        AND (queued.id IS NULL OR (queued.attachment_id IS NULL AND queued.manifest_id IS NULL))
        AND outbound.attachment_id IS NULL AND (outbound.media_type IS NULL OR outbound.media_type = 'text')
      ORDER BY outbound.id ASC LIMIT 1
    `).get(threadId, windowSeconds);
    if (!candidate) return null;
    const pendingContent = String(candidate.content || '').trim();
    if (!pendingContent) return null;
    if (rawContent === pendingContent || rawContent.includes(pendingContent) || pendingContent.includes(rawContent)) {
      return candidate;
    }
    return null;
  }

  static matchPendingImageOutbound(database, threadId, mediaType = 'any', observedTsMs = 0, fbMessageId = null) {
    const windowSeconds = Math.round(OutboundConfirmationService.DEFAULT_CONFIRMATION_WINDOW_MS / 1000);
    const sfTs = ConversationRepository.extractSnowflakeTimestampMs(fbMessageId);

    if (fbMessageId && /__bubble_\d+$/.test(String(fbMessageId))) {
      const baseFamilyId = String(fbMessageId).replace(/__bubble_\d+$/, '');
      const existingBase = database.prepare(
        'SELECT media_type, timestamp_ms, created_at FROM messages WHERE thread_id = ? AND fb_message_id = ? LIMIT 1'
      ).get(threadId, baseFamilyId);
      if (existingBase && (!existingBase.media_type || existingBase.media_type === 'text')) {
        return null;
      }
    }

    const normalizedMediaType = ['image', 'video', 'file'].includes(String(mediaType || '').toLowerCase())
      ? String(mediaType).toLowerCase()
      : 'any';
    const mediaTypeClause = normalizedMediaType === 'any'
      ? ''
      : "AND LOWER(COALESCE(oa.media_type, queued.attachment_media_type, outbound.media_type, '')) = ?";
    const params = normalizedMediaType === 'any'
      ? [threadId, windowSeconds]
      : [threadId, windowSeconds, normalizedMediaType];

    const candidates = database.prepare(`
      SELECT outbound.id, outbound.client_message_id, outbound.thread_id, outbound.attachment_id,
             COALESCE(oa.media_type, queued.attachment_media_type, outbound.media_type) AS resolved_media_type,
             outbound.media_type, outbound.created_at, outbound.timestamp_ms,
             attempt.dispatched_at AS attempt_dispatched_at
      FROM messages outbound
      LEFT JOIN outbound_attempts attempt ON outbound.latest_attempt_id = attempt.id
      LEFT JOIN message_queue queued ON (
        outbound.client_message_id = 'queue_' || queued.id
        OR attempt.id = queued.outbound_attempt_id
      )
      LEFT JOIN outbound_attachments oa ON oa.id = COALESCE(outbound.attachment_id, queued.attachment_id)
      WHERE outbound.thread_id = ? AND outbound.is_outgoing = 1
        AND (
          outbound.delivery_status = 'pending'
          OR outbound.fb_message_id LIKE 'pending_%'
          OR attempt.status IN ('queued', 'dispatching', 'awaiting_confirmation')
        )
        AND (
          outbound.attachment_id IS NOT NULL
          OR (outbound.media_type IS NOT NULL AND outbound.media_type != 'text')
          OR queued.attachment_id IS NOT NULL
          OR queued.manifest_id IS NOT NULL
        )
        AND datetime(outbound.created_at) >= datetime('now', '-' || ? || ' seconds')
        ${mediaTypeClause}
      ORDER BY outbound.id ASC
    `).all(...params);

    for (const candidate of candidates) {
      const createdMs = parseUtcTimestampMs(candidate.created_at) || parseUtcTimestampMs(candidate.attempt_dispatched_at) || Number(candidate.timestamp_ms) || 0;
      if (sfTs > 0 && createdMs > 0 && sfTs < createdMs - 5000) {
        continue;
      }
      if (sfTs <= 0 && Number(observedTsMs) > 0 && createdMs > 0 && Number(observedTsMs) < createdMs - 15000) {
        continue;
      }
      return candidate;
    }
    return null;
  }

  static confirmPendingOutbound(database, ioServer, pendingRow, { fbMessageId, tsMs = 0, tsSource = 'unknown', rawMessage }) {
    const confirmedId = fbMessageId || `dom_${pendingRow.client_message_id}`;
    const fullPending = database.prepare(`
      SELECT outbound.*,
             oa.media_type AS attachment_media_type,
             attempt.dispatched_at AS attempt_dispatched_at
      FROM messages outbound
      LEFT JOIN outbound_attachments oa ON oa.id = outbound.attachment_id
      LEFT JOIN outbound_attempts attempt ON attempt.id = outbound.latest_attempt_id
      WHERE outbound.id = ?
      LIMIT 1
    `).get(pendingRow.id) || pendingRow;

    const sfTs = ConversationRepository.extractSnowflakeTimestampMs(confirmedId);
    const pendingCreatedMs = parseUtcTimestampMs(fullPending.created_at)
      || parseUtcTimestampMs(fullPending.attempt_dispatched_at)
      || Number(fullPending.timestamp_ms)
      || 0;
    if (sfTs > 0 && pendingCreatedMs > 0 && sfTs < pendingCreatedMs - 5000) {
      console.log(`[WS] Rejecting stale confirmation ${confirmedId} (sfTs=${sfTs}) older than pending outbound #${pendingRow.id} (createdMs=${pendingCreatedMs})`);
      return false;
    }

    const expectedMediaKind = normalizeMediaKind(fullPending.attachment_media_type || fullPending.media_type);
    const observedMediaKind = normalizeMediaKind(rawMessage?.media_type);
    const hasObservedMedia = Boolean(rawMessage?.media_url || rawMessage?.local_media_path || observedMediaKind);
    if ((expectedMediaKind || fullPending.attachment_id) && !hasObservedMedia) {
      console.log(`[WS] Rejecting text-only confirmation ${confirmedId} for pending media outbound #${pendingRow.id} (expected=${expectedMediaKind || 'attachment'})`);
      return false;
    }
    if (expectedMediaKind && observedMediaKind && expectedMediaKind !== observedMediaKind) {
      console.log(`[WS] Rejecting media-type mismatch confirmation ${confirmedId}: expected=${expectedMediaKind} observed=${observedMediaKind} for pending #${pendingRow.id}`);
      return false;
    }

    if (fbMessageId) {
      const recycled = database.prepare(
        'SELECT id FROM outbound_attempts WHERE confirmation_message_id = ?'
      ).get(fbMessageId);
      if (recycled && recycled.id !== fullPending?.latest_attempt_id) {
        console.log(`[WS] Confirmation id ${fbMessageId} was already consumed by attempt ${recycled.id}; stale echo skipped.`);
        return false;
      }
    }
    const existingConfirmed = database.prepare(
      'SELECT id, thread_id, is_outgoing, direction_status, media_type, media_url, attachment_id, timestamp_ms, created_at FROM messages WHERE fb_message_id = ?'
    ).get(confirmedId);
    if (existingConfirmed) {
      if (existingConfirmed.id === pendingRow.id) {
        return false;
      }
      if (existingConfirmed.is_outgoing === 0) {
        const existingTs = sfTs
          || Number(existingConfirmed.timestamp_ms)
          || parseUtcTimestampMs(existingConfirmed.created_at)
          || 0;
        const existingMediaKind = normalizeMediaKind(existingConfirmed.media_type);
        if (
          (existingTs > 0 && pendingCreatedMs > 0 && existingTs < pendingCreatedMs - 5000) ||
          (expectedMediaKind && existingMediaKind && expectedMediaKind !== existingMediaKind)
        ) {
          console.log(`[WS] Protecting customer incoming row ${existingConfirmed.id} (${confirmedId}) from outbound takeover by #${pendingRow.id}`);
          return false;
        }
        console.log(`[WS] Removing duplicate misidentified incoming row ${existingConfirmed.id} in favor of pending outbound row ${pendingRow.id}`);
        database.prepare('DELETE FROM messages WHERE id = ?').run(existingConfirmed.id);
      } else if (
        (fullPending.attachment_id || (fullPending.media_type && fullPending.media_type !== 'text')) &&
        (existingConfirmed.media_url || (existingConfirmed.media_type && existingConfirmed.media_type !== 'text')) &&
        String(existingConfirmed.thread_id) === String(fullPending.thread_id || pendingRow.thread_id || rawMessage?.thread_id)
      ) {
        database.prepare('DELETE FROM messages WHERE id = ?').run(existingConfirmed.id);
      } else {
        console.log(`[WS] Confirmed ID ${confirmedId} already belongs to outgoing row ${existingConfirmed.id}; pending match skipped.`);
        return false;
      }
    }
    const effectiveTsMs = sfTs > 0 ? sfTs : tsMs;
    database.prepare(`
      UPDATE messages SET fb_message_id = ?, delivery_status = 'sent', delivery_error = NULL,
        media_type = CASE WHEN attachment_id IS NOT NULL THEN COALESCE(?, media_type) ELSE media_type END,
        timestamp_ms = CASE WHEN ? > 0 THEN ? WHEN timestamp_ms > 0 THEN timestamp_ms WHEN ? > 0 THEN ? ELSE timestamp_ms END,
        timestamp_source = CASE WHEN ? > 0 THEN 'facebook_payload' WHEN timestamp_ms > 0 THEN timestamp_source WHEN ? <> 'unknown' THEN ? ELSE timestamp_source END
      WHERE id = ?
    `).run(
      confirmedId,
      fullPending.attachment_media_type || null,
      sfTs, sfTs, effectiveTsMs, effectiveTsMs,
      sfTs, tsSource, tsSource,
      pendingRow.id
    );

    const updatedMsg = database.prepare('SELECT * FROM messages WHERE id = ?').get(pendingRow.id);
    this.markAttemptAndQueueSent(database, updatedMsg || fullPending, confirmedId, tsSource, effectiveTsMs);

    if (ioServer) {
      const targetThreadId = fullPending.thread_id || pendingRow.thread_id || rawMessage?.thread_id;
      const resolvedMediaUrl = updatedMsg?.attachment_id
        ? (updatedMsg.media_url || `/api/outbound-attachments/${encodeURIComponent(updatedMsg.attachment_id)}/content`)
        : (updatedMsg?.media_url || rawMessage?.media_url || null);
      ioServer.emit('MESSAGE_SENT', { thread_id: targetThreadId, client_message_id: pendingRow.client_message_id, fb_message_id: confirmedId, status: 'sent' });
      ioServer.emit('MESSAGE_SEND_STATUS', {
        thread_id: targetThreadId,
        client_message_id: pendingRow.client_message_id,
        message_id: pendingRow.id,
        status: 'sent',
        fb_message_id: confirmedId
      });
      ioServer.emit('NEW_MESSAGE', {
        ...rawMessage,
        ...updatedMsg,
        media_type: updatedMsg?.media_type || expectedMediaKind || rawMessage?.media_type || 'text',
        media_url: resolvedMediaUrl,
        local_media_path: updatedMsg?.attachment_id ? null : (updatedMsg?.local_media_path || rawMessage?.local_media_path || null),
        client_message_id: pendingRow.client_message_id,
        fb_message_id: confirmedId,
        delivery_status: 'sent',
        status: 'sent',
        is_outgoing: true,
        timestamp_ms: effectiveTsMs || updatedMsg?.timestamp_ms,
        timestamp_source: (sfTs > 0 ? 'facebook_payload' : tsSource) || updatedMsg?.timestamp_source,
        created_at: effectiveTsMs > 0
          ? new Date(effectiveTsMs).toISOString()
          : (updatedMsg?.created_at || rawMessage?.created_at || new Date().toISOString())
      });
    }
    console.log(`[WS] Đã ghép DOM confirmation vào pending outbound ${pendingRow.client_message_id}`);
    return true;
  }
}

module.exports = OutboundDomCorrelationService;
