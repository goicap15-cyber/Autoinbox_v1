/**
 * scripts/heal-group-name-rows-2026-11-09.js
 *
 * Heal thread nhóm '2182166225609503' ("222. ORDER MEDIA HẰNG NGÀY") bị
 * parser DOM nhặt nhãn tên thành viên thành tin rác + dup lá reply-quote
 * (reproduce 09/11):
 *  - 10 row rác chỉ mang TÊN thành viên ("Văn"/"Tôi"/"Ninh"/"Giang"/"Hà Anh",
 *    trong đó 1 row dính hậu tố "· Đã chỉnh sửa") -> XÓA. Đây là vỏ của 2 tin
 *    báo cáo 12:14 bị mất — ext fix H2 sẽ đem text thật về qua sync sau.
 *  - Dup lá reply-quote: 9178472 (mid ...__bubble_2, ts=0) và base 9178480
 *    (mid gốc) cùng content "chuển luôn nhe s" — merge reply_to_text của lá
 *    ("dạ vâng ak") sang base rồi XÓA lá.
 *
 * Guard: mỗi row phải đúng id + content (so chuẩn hóa khoảng trắng) +
 * sender_name rỗng; lệch bất kỳ -> DỪNG, không ghi gì.
 *
 * Mặc định DRY-RUN. Chạy `node scripts/heal-group-name-rows-2026-11-09.js --apply`
 * để backup DB rồi thực thi. Sau thực thi tự normalize sequence thread.
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const ConversationRepository = require('../desktop/backend/repositories/ConversationRepository');

const DB_PATH = path.join(__dirname, '../data/database.db');
const APPLY = process.argv.includes('--apply');
const THREAD_ID = '2182166225609503';

const JUNK_ROWS = [
  { id: 9176919, content: 'Văn' },
  { id: 9176920, content: 'Tôi' },
  { id: 9176923, content: 'Ninh' },
  { id: 9178002, content: 'Tôi' },
  { id: 9178006, content: 'Tôi' },
  { id: 9178007, content: 'Ninh' },
  { id: 9178473, content: 'Giang' },
  { id: 9178481, content: 'Hà Anh' },
  { id: 9178482, content: 'Văn' },
  { id: 9178010, content: 'Tôi  · Đã chỉnh sửa' }
];

const DUP_LEAF = {
  id: 9178472,
  mid: 'mid.$gAAfAqyq34x-n7-b4xGhvqGzb0QNl__bubble_2',
  content: 'chuển luôn nhe s',
  replyToText: 'dạ vâng ak'
};
const DUP_BASE = {
  id: 9178480,
  mid: 'mid.$gAAfAqyq34x-n7-b4xGhvqGzb0QNl'
};

function normText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function fmtTs(ms) {
  if (!ms) return 'ts=0';
  return new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

if (!fs.existsSync(DB_PATH)) {
  console.error('Khong tim thay database tai', DB_PATH);
  process.exit(1);
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

console.log(`[heal] Kiem tra ${JUNK_ROWS.length} row ten rac + 1 cap dup reply thread ${THREAD_ID} (mode: ${APPLY ? 'APPLY' : 'DRY-RUN'})`);

let ok = true;
const junkStates = [];
for (const target of JUNK_ROWS) {
  const row = db.prepare('SELECT id, thread_id, fb_message_id, content, sender_name, is_outgoing, timestamp_ms FROM messages WHERE id = ?').get(target.id);
  if (!row) {
    console.error(`[heal] ❌ Row id=${target.id} khong ton tai.`);
    ok = false;
    continue;
  }
  if (String(row.thread_id) !== THREAD_ID) {
    console.error(`[heal] ❌ Row id=${target.id} thuoc thread ${row.thread_id}, khong phai ${THREAD_ID}.`);
    ok = false;
    continue;
  }
  if (normText(row.content) !== normText(target.content)) {
    console.error(`[heal] ❌ Row id=${target.id} content="${row.content}" khong khop chung cuc "${target.content}" - state da doi, khong đụng.`);
    ok = false;
    continue;
  }
  if (String(row.sender_name || '').trim() !== '') {
    console.error(`[heal] ❌ Row id=${target.id} co sender_name="${row.sender_name}" - khong phai row ten rac, khong đụng.`);
    ok = false;
    continue;
  }
  junkStates.push(row);
  console.log(`[heal] ✔ xoá id=${row.id} "${row.content}" out=${row.is_outgoing} ts=${fmtTs(row.timestamp_ms)} mid=${String(row.fb_message_id || '').slice(0, 50)}`);
}

const leaf = db.prepare('SELECT id, thread_id, fb_message_id, content, reply_to_text, timestamp_ms FROM messages WHERE id = ?').get(DUP_LEAF.id);
const base = db.prepare('SELECT id, thread_id, fb_message_id, content, reply_to_text, timestamp_ms FROM messages WHERE id = ?').get(DUP_BASE.id);
let mergeQuote = null;
if (!leaf || !base) {
  console.error('[heal] ❌ Thiếu row dup reply (lá hoặc base) - kiểm tra lại id.');
  ok = false;
} else {
  if (String(leaf.thread_id) !== THREAD_ID || String(base.thread_id) !== THREAD_ID) {
    console.error('[heal] ❌ Lá/base dup reply không thuộc thread mục tiêu.');
    ok = false;
  } else if (leaf.fb_message_id !== DUP_LEAF.mid || base.fb_message_id !== DUP_BASE.mid) {
    console.error(`[heal] ❌ mid dup lệch: leaf=${leaf.fb_message_id} base=${base.fb_message_id}`);
    ok = false;
  } else if (normText(leaf.content) !== normText(base.content)) {
    console.error(`[heal] ❌ content lá/base khác nhau: "${leaf.content}" vs "${base.content}"`);
    ok = false;
  } else if (normText(leaf.reply_to_text || '') !== normText(DUP_LEAF.replyToText)) {
    console.error(`[heal] ❌ reply_to_text lá="${leaf.reply_to_text}" khác chứng cuc "${DUP_LEAF.replyToText}".`);
    ok = false;
  } else if (String(base.reply_to_text || '').trim() !== '') {
    console.log('[heal] ⏭️ Base đã có reply_to_text — chỉ xoá lá, không merge.');
    mergeQuote = null;
  } else {
    mergeQuote = leaf.reply_to_text;
    console.log(`[heal] ✔ merge quote "${mergeQuote}" từ lá ${leaf.id} (ts=${fmtTs(leaf.timestamp_ms)}) sang base ${base.id} (ts=${fmtTs(base.timestamp_ms)}) rồi xoá lá`);
  }
}

if (!ok) {
  console.error('[heal] Preconditions lệch - DỪNG, không ghi gì.');
  db.close();
  process.exit(1);
}

if (!APPLY) {
  console.log('[heal] DRY-RUN - chạy lại với --apply để thực thi (tự backup DB trước).');
  db.close();
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupPath = DB_PATH.replace(/\.db$/, `.backup-heal-group-names-${stamp}.db`);
db.backup(backupPath).then(() => {
  console.log(`[heal] Backup: ${backupPath}`);
  try {
    const apply = db.transaction(() => {
      for (const row of junkStates) {
        db.prepare('DELETE FROM messages WHERE id = ?').run(row.id);
      }
      if (mergeQuote) {
        db.prepare("UPDATE messages SET reply_to_text = ? WHERE id = ? AND (reply_to_text IS NULL OR TRIM(reply_to_text) = '')").run(mergeQuote, DUP_BASE.id);
      }
      db.prepare('DELETE FROM messages WHERE id = ?').run(DUP_LEAF.id);
    });
    apply();
    const resequenced = ConversationRepository.normalizeMessageSequence(THREAD_ID, db);
    console.log(`[heal] Đã xoá ${junkStates.length} row tên rac + dup lá reply ${DUP_LEAF.id} + normalize sequence (${resequenced} row).`);
    const remaining = db.prepare(`
      SELECT COUNT(*) AS n FROM messages
      WHERE thread_id = ? AND TRIM(COALESCE(sender_name, '')) = ''
        AND COALESCE(media_type, 'text') = 'text'
        AND (content IN ('Văn', 'Tôi', 'Ninh', 'Giang', 'Hà Anh')
          OR REPLACE(content, '  ', ' ') LIKE 'Tôi · Đã chỉnh sửa')
    `).get(THREAD_ID);
    console.log(`[heal] verify: còn ${remaining.n} row tên-trần trong thread (kỳ vọng 0).`);
  } catch (err) {
    console.error('[heal] LỖI khi ghi:', err.message);
    db.close();
    process.exit(1);
  }
  db.close();
}).catch((err) => {
  console.error('[heal] LỖI backup - DỪNG, không ghi gì:', err.message);
  db.close();
  process.exit(1);
});
