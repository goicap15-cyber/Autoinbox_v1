const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { pool } = require('../models/db');
const graph = require('../services/graph.service');

// Import 1 lần: page token + thread + message PAGE từ SQLite desktop → MySQL cloud.
// Chạy: node --env-file=.env scripts/import-from-desktop.js [duong_dan_snapshot] [company_id]
// Idempotent: chạy lại chỉ cập nhật/bỏ qua, không nhân đôi.

(async () => {
  const snapshotPath = path.resolve(process.argv[2] || path.join(__dirname, '..', 'snapshots', 'database.db'));
  const companyId = Number(process.argv[3] || 1);
  if (!fs.existsSync(snapshotPath)) {
    console.error('LOI: khong tim thay snapshot: ' + snapshotPath);
    console.error('Chup snapshot truoc: cp data/database.db data/database.db-wal data/database.db-shm cloud/snapshots/');
    process.exit(1);
  }

  const sqlite = new DatabaseSync(snapshotPath, { readOnly: true });
  console.log(`[import] Mo snapshot: ${snapshotPath} (company_id=${companyId})`);

  // ===== 1. Page accounts tu page_graph_tokens (token duoc ma hoa ngay, khong in ra) =====
  const tokens = sqlite.prepare('SELECT page_id, page_name, token, alive FROM page_graph_tokens').all();
  const pageMap = new Map(); // inbox_source_id -> page_account_id (mysql)
  let pagesUpserted = 0;
  for (const t of tokens) {
    if (!t.token) continue;
    const enc = graph.encryptToken(t.token);
    const [r] = await pool.execute(
      `INSERT INTO page_accounts (company_id, page_id, page_name, access_token_enc, token_status, status)
       VALUES (?, ?, ?, ?, ?, 'CONNECTED')
       AS new ON DUPLICATE KEY UPDATE page_name = new.page_name, access_token_enc = new.access_token_enc,
         token_status = new.token_status, status = new.status`,
      [companyId, t.page_id, t.page_name || null, enc, t.alive === 1 ? 'ACTIVE' : 'EXPIRED']
    );
    pageMap.set('src_page_' + t.page_id, r.insertId || null);
    pagesUpserted++;
  }
  // Doi voi page da co san (khong co insertId), tra id
  {
    const [rows] = await pool.execute('SELECT id, page_id FROM page_accounts WHERE company_id = ?', [companyId]);
    for (const row of rows) pageMap.set('src_page_' + row.page_id, row.id);
  }
  console.log(`[import] Pages: ${pagesUpserted}/${tokens.length} (upsert xong)`);

  // ===== 2. Page threads (chi page CO token — page khong token thi khong poll/gui duoc) =====
  const threads = sqlite.prepare(
    `SELECT id, external_thread_id, source_id, contact_name, last_message, last_activity, is_unread
     FROM threads WHERE source_id LIKE 'src_page_%'`
  ).all();
  const threadIdsSqlite = threads.map((t) => t.id);
  console.log(`[import] Page threads trong SQLite: ${threads.length}`);

  let threadsSkippedNoToken = 0;
  const threadRows = [];
  for (const t of threads) {
    const pageAccountId = pageMap.get(t.source_id);
    if (!pageAccountId) { threadsSkippedNoToken++; continue; }
    threadRows.push([
      companyId,
      pageAccountId,
      t.external_thread_id,           // page thread = PSID tran (quen heu desktop gui tin)
      t.external_thread_id,           // recipient_psid
      t.last_activity ? new Date(t.last_activity.replace(' ', 'T')) : null,
      (t.last_message || '').slice(0, 500),
      t.is_unread ? 1 : 0,
    ]);
  }

  async function batchInsert(table, cols, rows, chunk, onDup) {
    let n = 0;
    for (let i = 0; i < rows.length; i += chunk) {
      const slice = rows.slice(i, i + chunk);
      if (!slice.length) continue;
      const ph = slice.map(() => '(' + cols.map(() => '?').join(',') + ')').join(',');
      const sql = `INSERT INTO ${table} (${cols.join(',')}) VALUES ${ph} ${onDup || ''}`;
      const [r] = await pool.query(sql, slice.flat());
      n += r.affectedRows || 0;
      if ((i + chunk) % 5000 < chunk) console.log(`[import]   ${table}: ${Math.min(i + chunk, rows.length)}/${rows.length}`);
    }
    return n;
  }

  await batchInsert(
    'page_threads',
    ['company_id', 'page_account_id', 'fb_thread_id', 'recipient_psid', 'last_message_at', 'last_message_preview', 'unread_count'],
    threadRows,
    500,
    `AS new ON DUPLICATE KEY UPDATE page_account_id = new.page_account_id, recipient_psid = new.recipient_psid,
       last_message_at = new.last_message_at, last_message_preview = new.last_message_preview`
  );

  // Map sqlite thread id -> mysql thread id
  {
    const [rows] = await pool.execute('SELECT id, fb_thread_id FROM page_threads WHERE company_id = ?', [companyId]);
    const map = new Map(rows.map((r) => [r.fb_thread_id, r.id]));
    for (const t of threads) t._mysqlThreadId = map.get(t.external_thread_id) || null;
  }
  const tidMap = new Map(threads.filter((t) => t._mysqlThreadId).map((t) => [t.id, t._mysqlThreadId]));
  const mappedCount = threads.filter((t) => t._mysqlThreadId).length;
  console.log(`[import] Threads da map MySQL: ${mappedCount} (bo qua thieu token: ${threadsSkippedNoToken})`);

  // ===== 3. Contacts (1 contact/ten cho thread chua co) =====
  const noContact = threads.filter((t) => t._mysqlThreadId && t.contact_name);
  const [ptRows] = await pool.execute(
    'SELECT id, contact_id FROM page_threads WHERE company_id = ?', [companyId]
  );
  const hasContact = new Set(ptRows.filter((r) => r.contact_id).map((r) => r.id));
  let contactsCreated = 0;
  let contactDone = hasContact.size;
  for (const t of noContact) {
    // Kiem tra thread da co contact chua (idempotent theo thread)
    if (hasContact.has(t._mysqlThreadId)) { continue; }
    const [c] = await pool.execute(
      "INSERT INTO contacts (company_id, name, source) VALUES (?, ?, 'PAGE')",
      [companyId, String(t.contact_name).slice(0, 191)]
    );
    await pool.execute('UPDATE page_threads SET contact_id = ? WHERE id = ?', [c.insertId, t._mysqlThreadId]);
    contactsCreated++;
    if (contactsCreated % 1000 === 0) console.log(`[import]   contacts: ${contactsCreated}`);
  }
  console.log(`[import] Contacts moi: ${contactsCreated}`);

  // ===== 4. Messages cua cac thread page =====
  const idList = threads.filter((t) => t._mysqlThreadId).map((t) => "'" + t.id.replace(/'/g, "''") + "'").join(',');
  console.log('[import] Doc messages page tu SQLite...');
  const msgs = idList
    ? sqlite.prepare(`SELECT id, thread_id, fb_message_id, sender_name, content, is_outgoing, timestamp_ms, created_at, delivery_status FROM messages WHERE thread_id IN (${idList})`).all()
    : [];
  const msgRows = [];
  for (const m of msgs) {
    const mysqlThreadId = tidMap.get(m.thread_id);
    if (!mysqlThreadId) continue;
    const ts = m.timestamp_ms ? new Date(Number(m.timestamp_ms)) : (m.created_at ? new Date(m.created_at.replace(' ', 'T')) : new Date(0));
    const dir = m.is_outgoing ? 'OUT' : 'IN';
    const sendStatus = m.is_outgoing ? (m.delivery_status === 'sent' ? 'SENT' : m.delivery_status === 'failed' ? 'FAILED' : null) : null;
    msgRows.push([
      companyId,
      mysqlThreadId,
      m.fb_message_id || 'imp_' + m.id,
      dir,
      m.sender_name || null,
      m.content || null,
      ts,
      sendStatus,
    ]);
  }
  const insertedMsgs = await batchInsert(
    'page_messages',
    ['company_id', 'thread_id', 'fb_message_id', 'direction', 'sender_name', 'body', 'fb_created_time', 'send_status'],
    msgRows,
    500,
    'ON DUPLICATE KEY UPDATE id = id'
  );
  console.log(`[import] Messages: ${msgRows.length} dong doc, ${insertedMsgs} dong day (dup bo qua automatic).`);

  sqlite.close();
  await pool.end();
  console.log('[import] XONG.');
  process.exit(0);
})().catch((err) => {
  console.error('[import] LOI:', err);
  process.exit(1);
});
