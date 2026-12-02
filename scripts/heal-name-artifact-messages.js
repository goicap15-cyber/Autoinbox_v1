/**
 * scripts/heal-name-artifact-messages.js
 *
 * Heal TOÀN DB (không gắn 1 thread), idempotent — chạy lại chỉ báo cáo 0:
 *  A) Row ts=0 có mid *__bubble_N mà base cùng họ tồn tại trong thread:
 *     gộp TOÀN HỌ bubble vào base — content = các nội dung bubble KHÁC NHAU
 *     ghép bằng '\n' (không ghi đè lẫn nhau), media lấy bubble đầu có media
 *     nếu base chưa có. Base đang có nội dung THẬT khác bubble → bỏ qua cả
 *     họ (chỉ log xung đột). Base rỗng hoặc đang dán nhầm TÊN người gửi →
 *     nhận content ghép. Xóa bubble sau khi gộp.
 *  B) Row "tên người gửi thành tin nhắn" (artifact quét lịch sử DOM khi
 *     render chưa hydrate đủ nhãn). Xóa khi đủ CẢ 3 điều kiện:
 *     1. text-only, không media;
 *     2. content trùng chính xác 1 tên trong tập tên người gửi TIN CẬY của
 *        thread (từ sender_name các tin khác; tên phải từng xuất hiện trên
 *        row có nội dung khác tên; loại trừ nhãn renderer "Bạn"/"You");
 *     3. timestamp_source='facebook_label' + mid.$ thuần + ts > 0.
 *     (Điều kiện 4 cũ "phải có tin thật cùng sender_name ±5 phút" đã bỏ:
 *     kiểm chứng DB cho thấy artifact luôn có sender_name=null và nội dung
 *     thật tương ứng chưa bao giờ được harvest — anchor kiểu vậy không bao
 *     giờ khớp. Chứng cứ chống xóa nhầm là điều kiện 2 + 3; thread không có
 *     tập tên tin cậy (1-1, TELE, team PAGE) vẫn an toàn tuyệt đối.)
 *     Thiếu điều kiện → chỉ log (suspect), không đụng.
 *
 * Mặc định DRY-RUN (chỉ in báo cáo). Chạy `node scripts/heal-name-artifact-messages.js --apply`
 * để backup DB rồi thực thi. Sau thực thi tự normalize sequence các thread
 * bị ảnh hưởng và in verify MAX(ts)/last_activity.
 */

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const ConversationRepository = require('../desktop/backend/repositories/ConversationRepository');

const DB_PATH = path.join(__dirname, '../data/database.db');
const APPLY = process.argv.includes('--apply');

if (!fs.existsSync(DB_PATH)) {
  console.error('Khong tim thay database tai', DB_PATH);
  process.exit(1);
}

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('busy_timeout = 5000');

const affectedThreads = new Set();
const contentOverwrittenBaseIds = new Set();

function fmtTs(ms) {
  if (!ms) return 'ts=0';
  return new Date(Number(ms)).toISOString().replace('T', ' ').slice(0, 16);
}

// Tập tên người gửi tin cậy của từng thread: tên phải xuất hiện trên ít
// nhất 1 row có NỘI DUNG KHÁC tên (loại tên chỉ sống trên row artifact).
function buildTrustedNameSets() {
  const rows = db.prepare(`
    SELECT thread_id, sender_name, content FROM messages
    WHERE sender_name IS NOT NULL AND length(trim(sender_name)) BETWEEN 2 AND 40
  `).all();
  const acc = new Map();
  for (const r of rows) {
    const name = String(r.sender_name).trim();
    if (/^(?:Bạn|You)$/i.test(name)) continue;
    if (!acc.has(r.thread_id)) acc.set(r.thread_id, new Map());
    const m = acc.get(r.thread_id);
    const differs = String(r.content || '').trim() !== name;
    m.set(name, (m.get(name) || false) || differs);
  }
  const sets = new Map();
  for (const [tid, m] of acc) {
    sets.set(tid, new Set([...m.entries()].filter(([, ok]) => ok).map(([n]) => n)));
  }
  return sets;
}

// Dạng tên riêng: 1-4 từ, mỗi từ viết hoa chữ cái đầu (kèm dấu tiếng Việt),
// không số/ký tự đặc biệt. Chỉ dùng ĐỂ REPORT suspect, không dùng để xóa.
function looksLikeName(s) {
  const t = String(s || '').trim();
  if (t.length < 2 || t.length > 30) return false;
  if (/\d/.test(t)) return false;
  if (!/^[^\p{P}\p{S}\d]*$/u.test(t.replace(/[\s.]/gu, ''))) return false;
  const words = t.split(/\s+/);
  if (words.length > 4) return false;
  return words.every((w) => /^[\p{Lu}][\p{Ll}\p{M}]*\.?$/u.test(w.replace(/\.$/, '')));
}

const report = { bubbleMerged: [], bubbleConflict: [], bubbleNoBase: [], nameDeleted: [], suspect: [] };

// ── A) Bubble ts=0 __bubble_N: gộp theo HỌ rồi mới xóa ──
function planBubbles() {
  const bubbles = db.prepare(`
    SELECT id, thread_id, fb_message_id, content, media_url, media_type
    FROM messages
    WHERE timestamp_ms = 0 AND fb_message_id LIKE '%__bubble_%'
    ORDER BY id ASC
  `).all();
  const familyByBase = new Map();
  for (const b of bubbles) {
    const fam = String(b.fb_message_id).replace(/__bubble_\d+$/, '');
    const base = fam.length >= 12
      ? db.prepare(`
          SELECT id, thread_id, content, media_url FROM messages
          WHERE thread_id = ? AND fb_message_id != ?
            AND (fb_message_id = ? OR fb_message_id LIKE '%.' || ?)
          LIMIT 1
        `).get(b.thread_id, b.fb_message_id, fam, fam)
      : null;
    if (!base) {
      report.bubbleNoBase.push({ id: b.id, thread: b.thread_id, mid: b.fb_message_id, content: String(b.content || '').slice(0, 50) });
      continue;
    }
    const entry = familyByBase.get(base.id) || {
      base, thread: b.thread_id, fam,
      parts: [], media: null, conflict: false, bubbleIds: []
    };
    const bubbleContent = String(b.content || '').trim();
    const baseContent = String(base.content || '').trim();
    const names = nameSets.get(b.thread_id) || new Set();
    const baseIsArtifact = baseContent && names.has(baseContent);
    if (bubbleContent && baseContent && baseContent !== bubbleContent && !baseIsArtifact) {
      entry.conflict = true;
    }
    if (bubbleContent && !entry.parts.includes(bubbleContent)) entry.parts.push(bubbleContent);
    if (b.media_url && !entry.media) entry.media = { url: b.media_url, type: b.media_type || 'image' };
    entry.bubbleIds.push(b.id);
    familyByBase.set(base.id, entry);
  }
  for (const entry of familyByBase.values()) {
    const baseContent = String(entry.base.content || '').trim();
    const names = nameSets.get(entry.thread) || new Set();
    const baseIsArtifact = baseContent && names.has(baseContent);
    if (entry.conflict) {
      report.bubbleConflict.push({
        base_id: entry.base.id, thread: entry.thread, mid: entry.fam,
        base_content: baseContent.slice(0, 50),
        bubble_contents: entry.parts.map((p) => p.slice(0, 40))
      });
      continue;
    }
    const joined = entry.parts.join('\n');
    const willRewrite = joined && (!baseContent || baseIsArtifact) && joined !== baseContent;
    if (willRewrite) contentOverwrittenBaseIds.add(entry.base.id);
    report.bubbleMerged.push({
      thread: entry.thread, mid: entry.fam, base_id: entry.base.id,
      bubble_ids: entry.bubbleIds,
      action: willRewrite ? `base "${baseContent || '(rong)'}" -> "${joined.slice(0, 60)}"` : (baseContent ? 'dup (bubble giong base)' : 'bubble trong/media'),
      parts: entry.parts.map((p) => p.slice(0, 40)),
      newContent: willRewrite ? joined : undefined,
      newMedia: (!entry.base.media_url && entry.media) ? entry.media : undefined
    });
    affectedThreads.add(entry.thread);
  }
}

// ── B) Row "tên người gửi thành tin" ──
function planNameArtifacts() {
  const cands = db.prepare(`
    SELECT id, thread_id, content, timestamp_ms, timestamp_source, fb_message_id,
           is_outgoing, sender_name, created_at
    FROM messages
    WHERE media_type = 'text' AND (media_url IS NULL OR media_url = '')
      AND timestamp_ms > 0 AND timestamp_source = 'facebook_label'
      AND fb_message_id LIKE 'mid.$%' AND fb_message_id NOT LIKE '%::%'
      AND fb_message_id NOT LIKE '%__bubble_%'
      AND length(COALESCE(content, '')) BETWEEN 2 AND 30
    ORDER BY id ASC
  `).all();
  for (const r of cands) {
    const content = String(r.content || '').trim();
    if (!content || /^(?:Bạn|You)$/i.test(content)) continue;
    const names = nameSets.get(r.thread_id);
    const inNameSet = names && names.has(content);
    if (!inNameSet) {
      // Chưa đủ điều kiện 2 — báo suspect nếu nằm trong họ dấu vân tay để
      // người dùng tự quyết (ví dụ thread chưa có sender_name nào).
      if (looksLikeName(content)) {
        report.suspect.push({
          id: r.id, thread: r.thread_id, content,
          ts: fmtTs(r.timestamp_ms), out: r.is_outgoing,
          reason: names && names.size ? 'content khong thuoc tap ten tin cay cua thread' : 'thread chua co sender_name nao'
        });
      }
      continue;
    }
    // Điều kiện 4 cũ (tin thật cùng sender_name ±5 phút) đã bỏ — xem doc đầu
    // file: artifact luôn sender_name=null và tin thật chưa bao giờ được
    // harvest, anchor không bao giờ khớp. Điều kiện 2 + 3 gánh chứng cứ.
    if (contentOverwrittenBaseIds.has(r.id)) continue;
    report.nameDeleted.push({
      id: r.id, thread: r.thread_id, content,
      ts: fmtTs(r.timestamp_ms), out: r.is_outgoing
    });
    affectedThreads.add(r.thread_id);
  }
}

function threadLabel(tid) {
  const row = db.prepare('SELECT contact_name FROM threads WHERE id = ?').get(tid);
  return `${tid} (${row ? row.contact_name : '?'})`;
}

console.log('='.repeat(72));
console.log(`HEAL NAME-ARTIFACT MESSAGES  |  mode = ${APPLY ? 'APPLY (backup + thuc thi)' : 'DRY-RUN (chi bao cao)'}`);
console.log('='.repeat(72));

const nameSets = buildTrustedNameSets();
planBubbles();
planNameArtifacts();

console.log(`\n[A] Ho bubble ts=0 __bubble_N vao base : ${report.bubbleMerged.length} ho`);
for (const x of report.bubbleMerged) {
  console.log(`   - base #${x.base_id} ${threadLabel(x.thread)} [${x.mid}] :: ${x.action}`);
  console.log(`     xoa bubbles [${x.bubble_ids.join(', ')}] | parts: ${JSON.stringify(x.parts)}`);
}
if (report.bubbleConflict.length) {
  console.log(`[A] Xung dot (giu nguyen ca ho): ${report.bubbleConflict.length}`);
  for (const x of report.bubbleConflict) console.log(`   - base #${x.base_id} "${x.base_content}" != parts ${JSON.stringify(x.bubble_contents)}`);
}
if (report.bubbleNoBase.length) {
  console.log(`[A] Bubble khong co base (giu lai): ${report.bubbleNoBase.length}`);
  for (const x of report.bubbleNoBase) console.log(`   - #${x.id} [${x.mid}] "${x.content}"`);
}

console.log(`\n[B] Row "ten thanh tin" du dieu kien xoa: ${report.nameDeleted.length}`);
for (const x of report.nameDeleted) {
  console.log(`   - #${x.id} ${threadLabel(x.thread)} "${x.content}" ${x.ts} out=${x.out}`);
}
console.log(`\n[B] Suspect (CHI LOG, khong xoa): ${report.suspect.length}`);
for (const x of report.suspect) {
  console.log(`   - #${x.id} ${threadLabel(x.thread)} "${x.content}" ${x.ts} out=${x.out} | ${x.reason}`);
}

if (!APPLY) {
  console.log('\nDRY-RUN xong. Chay lai voi --apply de backup + thuc thi.');
  db.close();
  process.exit(0);
}

// ── APPLY: backup rồi thực thi ──
const backupPath = path.join(__dirname, '../data', `database.backup-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-pre-heal-m.db`);
Promise.resolve(db.backup(backupPath)).then(() => {
  console.log(`\nBackup xong: ${backupPath}`);

  const tx = db.transaction(() => {
    for (const x of report.bubbleMerged) {
      if (x.newContent !== undefined) {
        db.prepare('UPDATE messages SET content = ? WHERE id = ?').run(x.newContent, x.base_id);
      }
      if (x.newMedia) {
        db.prepare('UPDATE messages SET media_url = ?, media_type = ? WHERE id = ?').run(x.newMedia.url, x.newMedia.type, x.base_id);
      }
      for (const bid of x.bubble_ids) {
        db.prepare('DELETE FROM messages WHERE id = ?').run(bid);
      }
    }
    for (const x of report.nameDeleted) {
      // Chốt an toàn: chỉ xóa khi content vẫn còn là tên (không bị ghi đè).
      const cur = db.prepare('SELECT content FROM messages WHERE id = ?').get(x.id);
      if (!cur || String(cur.content || '').trim() !== x.content) continue;
      db.prepare('DELETE FROM messages WHERE id = ?').run(x.id);
    }
  });
  tx();

  const totalBubbles = report.bubbleMerged.reduce((s, x) => s + x.bubble_ids.length, 0);
  console.log(`Da thuc thi: xoa ${totalBubbles} bubble + ${report.nameDeleted.length} row ten, ghep ${report.bubbleMerged.length} ho.`);

  console.log('\nNormalize sequence cac thread bi anh huong...');
  for (const tid of affectedThreads) {
    try {
      const moved = ConversationRepository.normalizeMessageSequence(tid, db);
      console.log(`   - ${threadLabel(tid)}: normalize ${moved} row`);
    } catch (err) {
      console.error(`   ! ${threadLabel(tid)}: ${err.message}`);
    }
  }

  console.log('\nVERIFY sau heal:');
  for (const tid of affectedThreads) {
    const agg = db.prepare(`
      SELECT COUNT(*) AS total,
             SUM(CASE WHEN timestamp_ms = 0 THEN 1 ELSE 0 END) AS ts0,
             MAX(timestamp_ms) AS max_ts
      FROM messages WHERE thread_id = ?
    `).get(tid);
    const th = db.prepare('SELECT last_activity, last_message FROM threads WHERE id = ?').get(tid);
    console.log(`   - ${threadLabel(tid)}: ${agg.total} tin, ts0 con lai = ${agg.ts0 || 0}, MAX(ts) = ${fmtTs(agg.max_ts)}, last_activity = ${th ? th.last_activity : '?'}`);
  }
  console.log('\nHEAL HOAN TAT. Nho F5/reopen thread trong CRM de thay du lieu sach.');
  db.close();
}).catch((err) => {
  console.error('LOI backup/thuc thi:', err);
  db.close();
  process.exit(1);
});
