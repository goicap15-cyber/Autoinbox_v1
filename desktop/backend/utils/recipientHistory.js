// Only Messenger-issued IDs from this account and conversation. Never pass message bodies.
module.exports = function recipientHistory(db, threadId, accountId) {
  if (!db || !threadId || !accountId) return [];
  return db.prepare(`
    SELECT m.fb_message_id AS mid FROM messages m
    JOIN threads t ON t.id=m.thread_id
    WHERE m.thread_id=? AND t.account_id=?
      AND (m.fb_message_id LIKE 'mid.%' OR m.fb_message_id LIKE '%@msgr.%')
    ORDER BY m.timestamp_ms DESC, m.id DESC LIMIT 60
  `).all(threadId, accountId).map(row => row.mid);
};
