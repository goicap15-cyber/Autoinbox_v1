/**
 * scripts/heal-call-rows-2026-11-09.js
 *
 * Heal 2 row cuộc gọi thread '1411372724455599' bị đường reconcile WS hỏng
 * chiều 09/11 (reproduce: quan sát quét lại 15:09 dập ts giờ-quét lên cả 2 row
 * + lật cuộc gọi đi 9 giây thành của khách):
 *  - 9173963 (cuộc gọi đi 9 giây, card FB "Tuesday 3:09"): is_outgoing 0 -> 1,
 *    sender_role operator, sender_id = account của thread, ts -> 1793693340000
 *    (15:09 thứ Ba 03/11 - khớp nhãn card).
 *  - 9173966 (cuộc gọi nhỡ của khách, card "Missed audio call 2:22 PM"):
 *    chiều out=0 giữ nguyên (đúng), ts -> 1794125340000 (thứ Bảy 08/11).
 *
 * Guard: chỉ đụng row khi nó đang ở đúng trạng thái hỏng (ts = 1794211740000
 * - mốc giờ-quét 15:09 09/11). Lệch -> in báo cáo, thoát, không ghi gì.
 *
 * Mặc định DRY-RUN. Chạy `node scripts/heal-call-rows-2026-11-09.js --apply`
 * để backup DB rồi thực thi. Sau thực thi tự normalize sequence thread.
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const ConversationRepository = require('../desktop/backend/repositories/ConversationRepository');

const DB_PATH = path.join(__dirname, '../data/database.db');
const APPLY = process.argv.includes('--apply');
const THREAD_ID = '1411372724455599';
const DAMAGED_TS = 1794211740000; // 15:09:00 09/11 (giờ quét)
const TARGETS = [
  { id: 9173963, mid: '100034206860298@msgr.7523295122127726', ts: 1793693340000, outgoing: 1 },
  { id: 9173966, mid: '100034206860298@msgr.7523295185889328', ts: 1794125340000, outgoing: 0 }
];

if (!fs.existsSync(DB_PATH)) {
  console.error('Khong tim thay database tai', DB_PATH);
  process.exit(1);
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

function fmtTs(ms) {
  if (!ms) return 'ts=0';
  return new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

console.log(`[heal] Kiem tra ${TARGETS.length} row cuoc goi thread ${THREAD_ID} (mode: ${APPLY ? 'APPLY' : 'DRY-RUN'})`);

const rows = TARGETS.map((target) => ({
  target,
  row: db.prepare('SELECT id, fb_message_id, content, is_outgoing, sender_role, sender_id, timestamp_ms, sequence_order FROM messages WHERE id = ?').get(target.id)
}));

let ok = true;
for (const { target, row } of rows) {
  if (!row) {
    console.error(`[heal] ❌ Row id=${target.id} khong ton tai.`);
    ok = false;
    continue;
  }
  if (row.fb_message_id !== target.mid) {
    console.error(`[heal] ❌ Row id=${target.id} mid khong khop: ${row.fb_message_id}`);
    ok = false;
    continue;
  }
  if (Number(row.timestamp_ms) !== DAMAGED_TS) {
    console.error(`[heal] ❌ Row id=${target.id} ts=${row.timestamp_ms} (${fmtTs(row.timestamp_ms)}) khong phai ts hong ${DAMAGED_TS} - state da doi, khong đụng.`);
    ok = false;
    continue;
  }
  if (target.outgoing === 1 && Number(row.is_outgoing) !== 0) {
    console.error(`[heal] ❌ Row id=${target.id} is_outgoing=${row.is_outgoing} (chứng cứ hỏng kỳ vọng 0).`);
    ok = false;
    continue;
  }
  console.log(`[heal] ✔ id=${target.id} "${row.content}" out=${row.is_outgoing} ts=${fmtTs(row.timestamp_ms)} -> out=${target.outgoing} ts=${fmtTs(target.ts)}`);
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
const backupPath = DB_PATH.replace(/\.db$/, `.backup-heal-call-${stamp}.db`);
db.backup(backupPath).then(() => {
  console.log(`[heal] Backup: ${backupPath}`);
  try {
    const apply = db.transaction(() => {
      for (const { target } of rows) {
        if (target.outgoing === 1) {
          db.prepare(`UPDATE messages SET timestamp_ms = ?, is_outgoing = 1, sender_role = 'operator',
            sender_id = COALESCE((SELECT account_id FROM threads WHERE id = ?), sender_id) WHERE id = ?`)
            .run(target.ts, THREAD_ID, target.id);
        } else {
          db.prepare('UPDATE messages SET timestamp_ms = ? WHERE id = ?').run(target.ts, target.id);
        }
      }
    });
    apply();
    const resequenced = ConversationRepository.normalizeMessageSequence(THREAD_ID, db);
    console.log(`[heal] Đã heal 2 row + normalize sequence (${resequenced} row).`);
    for (const { target } of rows) {
      const row = db.prepare('SELECT id, content, is_outgoing, sender_role, sender_id, timestamp_ms, sequence_order FROM messages WHERE id = ?').get(target.id);
      console.log(`[heal] verify id=${row.id}: "${row.content}" out=${row.is_outgoing} role=${row.sender_role} sender=${row.sender_id} ts=${fmtTs(row.timestamp_ms)} seq=${row.sequence_order}`);
    }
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
