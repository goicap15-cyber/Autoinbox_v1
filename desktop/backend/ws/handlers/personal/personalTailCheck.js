'use strict';
const { isSystemOrMetadataText } = require('../../../utils/textFilter');
function createTailCheck() {
  const attempts = new Map();
  const normalize = s => String(s || '').normalize('NFC').replace(/[\u200b\u200e\u200f]/g,'').replace(/\s+/g,' ').trim();
  return function needsTailSync(db, account, thread, target, now = Date.now()) {
    const raw = normalize(target.last_message);
    const time = String(target.last_activity || '');
    const at = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(time) ? time.replace(' ','T')+'Z' : time);
    if (!Number.isFinite(at) || now-at > 1800000 || at-now > 60000 || !raw || /(?:…|\.{3})$/.test(raw)) return false;
    const text = raw.replace(/^[\p{L}\p{M} .'-]{1,48}:\s+/u,'');
    if (!/\p{L}/u.test(text) || isSystemOrMetadataText(text) || /^(?:đã gửi|sent (?:a|an)|cuộc gọi|missed call)/iu.test(text)) return false;
    const key = JSON.stringify([account,thread]);
    const last = attempts.get(key);
    if (last && ((last.raw === raw && now-last.at < 1800000) || now-last.at < 30000)) return false;
    const rows = db.prepare("SELECT content,is_outgoing FROM messages WHERE thread_id=? AND timestamp_ms >= ? AND fb_message_id NOT LIKE 'sidebar_preview_%' ORDER BY timestamp_ms DESC LIMIT 20").all(thread,at-300000);
    const self = /^(?:Bạn|You|Tôi):\s+/iu.test(raw);
    if (rows.some(r => (!self || r.is_outgoing) && [text,raw].includes(normalize(r.content)))) return false;
    if (attempts.size >= 512) attempts.delete(attempts.keys().next().value);
    attempts.set(key,{raw,at:now});
    return true;
  };
}
module.exports = { createTailCheck };
