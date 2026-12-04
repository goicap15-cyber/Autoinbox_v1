function createCallEventsWsHandler(ctx) {
  const { db, io, resolveInternalThreadId } = ctx;
  return async function handle(msg, ws) {
    switch (msg.type) {
        case 'INCOMING_CALL_RINGING': {
          const data = msg.data || {};
          const accountId = data.account_id || ws.accountId || null;
          // A detached Chrome tab can deliver one last queued frame after its
          // account was removed. Never surface that stale frame in the CRM.
          const liveAccount = accountId
            ? db.prepare('SELECT id FROM accounts WHERE id = ?').get(String(accountId))
            : null;
          if (!liveAccount || ws.accountId && String(ws.accountId) !== String(accountId)) {
            console.warn(`[WS] Skip stale incoming call for removed/invalid account=${accountId || 'unknown'}`);
            break;
          }

          // Keep the managed Chrome profile hidden. The desktop CRM popup is
          // sufficient; bringing Chrome forward interrupts the operator.
          const internalThreadId = data.thread_id ? resolveInternalThreadId(db, accountId, data.thread_id) : null;
          const knownThread = internalThreadId
            ? db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(internalThreadId)
            : null;
          const callerName = String(data.caller_name || knownThread?.contact_name || '').trim() || 'Khách hàng';
          io.emit('INCOMING_CALL_RINGING', { ...data, caller_name: callerName, thread_id: internalThreadId || data.thread_id || null, external_thread_id: data.thread_id || null, account_id: accountId });
          break;
        }

        case 'INCOMING_CALL_ENDED':
          io.emit('INCOMING_CALL_ENDED', msg.data || {});
          break;

        case 'ANSWER_INCOMING_CALL_RESULT':
          io.emit('ANSWER_INCOMING_CALL_RESULT', msg.data || {});
          break;

        case 'CALL_ENDED': {
          // Extension sends this when the call popup window closes.
          // We save a call log message to DB and emit it to CRM via Socket.io.
          const { thread_id: callThreadId, account_id: callAccountId, call_type: callCallType, call_label, duration_text, duration_ms, timestamp_ms: callTs } = msg.data || {};
          if (!callThreadId) break;

          const internalThreadId = resolveInternalThreadId(db, callAccountId || ws.accountId, callThreadId);
          if (!internalThreadId) {
            console.warn(`[WS] CALL_ENDED: Không tìm thấy thread ${callThreadId}`);
            break;
          }

          const callContent = call_label || (callCallType === 'video' ? 'Cuộc gọi video' : 'Cuộc gọi thoại');
          const callFbId = `call_ended_${internalThreadId}_${callTs || Date.now()}`;
          const callTsMs = callTs || Date.now();

          // Save to messages table
          try {
            db.prepare(`
              INSERT OR IGNORE INTO messages
                (thread_id, fb_message_id, sender_id, content, is_outgoing, direction_status, timestamp_ms, created_at)
              VALUES (?, ?, ?, ?, 1, 'confirmed', ?, CURRENT_TIMESTAMP)
            `).run(internalThreadId, callFbId, String(callAccountId || ws.accountId || 'CURRENT_USER'), callContent, callTsMs);
          } catch (dbErr) {
            console.warn('[WS] CALL_ENDED: Lỗi lưu DB:', dbErr.message);
          }

          console.log(`[WS] 📞 CALL_ENDED: ${callContent} (${duration_text || '?'}) thread=${callThreadId}`);

          const storedCallMessage = db.prepare('SELECT * FROM messages WHERE fb_message_id = ?').get(callFbId);
          // Emit to CRM immediately
          io.emit('NEW_MESSAGE', {
            ...(storedCallMessage || {}),
            thread_id: internalThreadId,
            account_id: String(callAccountId || ws.accountId || ''),
            fb_message_id: callFbId,
            content: callContent,
            is_outgoing: true,
            direction_status: 'confirmed',
            source: 'call_log',
            timestamp_ms: callTsMs,
            status: 'sent'
          });
          break;
        }
      default:
        return false;
    }
    return true;
  };
}

module.exports = { createCallEventsWsHandler };
