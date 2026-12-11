const Database = require('better-sqlite3');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { ensureMessageDirectionStatus } = require('./messageDirectionMigration');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');

const DATA_DIR = APP_DATA_ROOT;
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const MEDIA_DIR = path.join(DATA_DIR, 'media');
if (!fs.existsSync(MEDIA_DIR)) {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'database.db');
// Capture this before opening SQLite because opening a missing database creates
// the file immediately. Migration backups should only run for existing data.
const dbExistedBeforeOpen = fs.existsSync(DB_PATH);
let dbOpts = {};
if (process.resourcesPath) {
  const unpackedBinding = path.join(process.resourcesPath, 'app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
  if (fs.existsSync(unpackedBinding)) {
    dbOpts.nativeBinding = unpackedBinding;
  }
}
const db = new Database(DB_PATH, dbOpts);

// Bật WAL Mode & Synchronous Normal cho hiệu năng tối đa
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
try {
  const { resolvePerformanceProfile } = require('../runtime/performanceProfile');
  const perf = resolvePerformanceProfile({ mode: process.env.FB_CRM_PERF_MODE || 'auto' });
  db.pragma(`busy_timeout = ${perf.sqlite.busyTimeoutMs}`);
  db.pragma('temp_store = MEMORY');
  db.pragma(`cache_size = ${perf.sqlite.cacheSizeKb}`);
  if (perf.sqlite.mmapSize === 0) {
    db.pragma('mmap_size = 0');
  }
} catch (_) {
  db.pragma('busy_timeout = 5000');
  db.pragma('temp_store = MEMORY');
}

// Backup legacy data before schema/migration code can alter the file.
let preMigrationBackupPath = null;
if (dbExistedBeforeOpen) {
  const migrationTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'migrations'").get();
  const currentVersion = migrationTable ? (db.prepare('SELECT MAX(version) AS version FROM migrations').get().version || 0) : 0;
  if (currentVersion < 14) {
    db.pragma('wal_checkpoint(TRUNCATE)');
    preMigrationBackupPath = DB_PATH + '.backup-' + Date.now();
    fs.copyFileSync(DB_PATH, preMigrationBackupPath);
    console.log('[DB] Backup created at ' + preMigrationBackupPath);
  }
}

// Nạp Schema SQL
const schemaPath = path.join(__dirname, 'schema.sql');
const schemaSql = fs.readFileSync(schemaPath, 'utf8');
const existingQueueColumns = db.prepare('PRAGMA table_info(message_queue)').all()
  .map((column) => column.name);
const idempotencyIndexSql = 'CREATE UNIQUE INDEX IF NOT EXISTS idx_message_queue_idempotency ON message_queue(idempotency_key) WHERE idempotency_key IS NOT NULL;';
// Legacy databases receive idempotency_key in migration v14. Delay only this
// index statement until the migration has added the column. Migration v14/v15
// creates the same unique index before startup completes.
let initializationSql = existingQueueColumns.length > 0 &&
  !existingQueueColumns.includes('idempotency_key')
  ? schemaSql.replace(idempotencyIndexSql, '')
  : schemaSql;
// Same problem, same fix, for spec 040: a pre-existing campaign_attachments
// table (any DB from before this column existed) has no manifest_id column
// yet - CREATE TABLE IF NOT EXISTS is then a no-op, so the index statement
// right after it would fail against the old shape. Migration v24 adds the
// column and creates this same index once it's safe to.
const existingAttachmentColumns = db.prepare('PRAGMA table_info(campaign_attachments)').all()
  .map((column) => column.name);
const manifestIndexSql = 'CREATE INDEX IF NOT EXISTS idx_campaign_attachments_manifest ON campaign_attachments(manifest_id);';
if (existingAttachmentColumns.length > 0 && !existingAttachmentColumns.includes('manifest_id')) {
  initializationSql = initializationSql.replace(manifestIndexSql, '');
}
db.exec(initializationSql);

// CREATE TABLE IF NOT EXISTS does not evolve an existing SQLite table. Keep
// this additive compatibility guard independent from migration version state:
// some long-lived databases can already contain higher/custom migration rows,
// which would otherwise make MAX(version) skip the nickname migration.
const contactColumns = db.prepare('PRAGMA table_info(contacts)').all().map((column) => column.name);
if (!contactColumns.includes('nickname')) {
  db.exec('ALTER TABLE contacts ADD COLUMN nickname TEXT;');
  console.log('[DB] Added missing contacts.nickname column.');
}

const userColumns = db.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
if (!userColumns.includes('company_id')) {
  try { db.exec('ALTER TABLE users ADD COLUMN company_id INTEGER;'); } catch (_) {}
  try { db.exec('UPDATE users SET company_id = id WHERE company_id IS NULL;'); } catch (_) {}
  console.log('[DB] Added missing users.company_id column.');
}
if (!userColumns.includes('company_role')) {
  try { db.exec("ALTER TABLE users ADD COLUMN company_role TEXT NOT NULL DEFAULT 'ADMIN' CHECK(company_role IN ('ADMIN','EMPLOYEE'));"); } catch (_) {}
  console.log('[DB] Added missing users.company_role column.');
}
if (!userColumns.includes('permissions')) {
  try { db.exec('ALTER TABLE users ADD COLUMN permissions TEXT;'); } catch (_) {}
  console.log('[DB] Added missing users.permissions column.');
}

const accountColumns = db.prepare('PRAGMA table_info(accounts)').all().map((column) => column.name);
if (!accountColumns.includes('company_id')) {
  try { db.exec('ALTER TABLE accounts ADD COLUMN company_id INTEGER;'); } catch (_) {}
  try { db.exec('UPDATE accounts SET company_id = owner_user_id WHERE company_id IS NULL;'); } catch (_) {}
  console.log('[DB] Added missing accounts.company_id column.');
}

const threadColumns = db.prepare('PRAGMA table_info(threads)').all().map((column) => column.name);
if (!threadColumns.includes('history_completed')) {
  try { db.exec('ALTER TABLE threads ADD COLUMN history_completed INTEGER NOT NULL DEFAULT 0;'); } catch (_) {}
  console.log('[DB] Added missing threads.history_completed column.');
}

// Migration version 20261014001 collided between legacy 'comment_lead_thread_after_send_only'
// and 'add_messages_delivery_channel', causing pre-existing databases to skip adding
// messages.delivery_channel and fail campaign snapshot queries (`no such column: dm.delivery_channel`).
const messageColumns = db.prepare('PRAGMA table_info(messages)').all().map((column) => column.name);
if (!messageColumns.includes('delivery_channel')) {
  try { db.exec("ALTER TABLE messages ADD COLUMN delivery_channel TEXT NOT NULL DEFAULT 'graph';"); } catch (_) {}
  console.log('[DB] Added missing messages.delivery_channel column.');
}

// Initialize migrations table
db.exec(`
  CREATE TABLE IF NOT EXISTS migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

const migrations = require('./migrations');

function runMigrations() {
  const legacy57 = db.prepare("SELECT version, name FROM migrations WHERE version = 57 AND name = 'create_quick_templates_table'").get();
  if (legacy57) {
    db.prepare("UPDATE migrations SET version = 61 WHERE version = 57 AND name = 'create_quick_templates_table'").run();
  }
  const appliedVersions = new Set(db.prepare('SELECT version FROM migrations').all().map(r => r.version));
  const pending = migrations.filter(m => !appliedVersions.has(m.version));
  if (pending.length > 0) {
    const beforeCounts = {
      threads: db.prepare('SELECT COUNT(*) AS count FROM threads').get().count,
      messages: db.prepare('SELECT COUNT(*) AS count FROM messages').get().count
    };
    console.log(`[DB] Found ${pending.length} pending migrations.`);

    const insertMigration = db.prepare('INSERT INTO migrations (version, name) VALUES (?, ?)');
    const migrate = db.transaction((pendingMigrations) => {
      for (const m of pendingMigrations) {
        console.log(`[DB] Running migration v${m.version}: ${m.name}`);
        m.up(db);
        insertMigration.run(m.version, m.name);
      }
    });

    try {
      db.pragma('foreign_keys = OFF');
      migrate(pending);
    } finally {
      db.pragma('foreign_keys = ON');
    }
    try {
      console.log('[DB] Migrations applied successfully.');

      // Integrity check
      const integrity = db.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') {
        throw new Error('SQLite integrity check failed: ' + integrity);
      }
      const afterCounts = {
        threads: db.prepare('SELECT COUNT(*) AS count FROM threads').get().count,
        messages: db.prepare('SELECT COUNT(*) AS count FROM messages').get().count
      };
      const expectedMessageReduction = pending.some(m => m.allowsMessageRowReduction);
      const expectedRowCountReduction = pending.some(m => m.allowsRowCountReduction);
      if ((afterCounts.threads < beforeCounts.threads && !expectedRowCountReduction)
        || (afterCounts.messages < beforeCounts.messages && !expectedMessageReduction && !expectedRowCountReduction)) {
        throw new Error('Migration reduced persisted thread/message row counts');
      }
    } catch (err) {
      console.error('[DB] Migration failed; startup aborted to protect persisted data:', err);
      throw err;
    }
  }
}

runMigrations();

// Tạo index hỗ trợ query messages sau khi đảm bảo các cột đã tồn tại
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_messages_thread_timestamp 
  ON messages(thread_id, timestamp_ms, created_at, id);
`);

// Thêm Admin mặc định nếu CSDL chưa có user
const adminCheck = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'ADMIN'").get();
if (adminCheck.count === 0) {
  const defaultPassword = 'admin123';
  const passwordHash = bcrypt.hashSync(defaultPassword, 10);
  db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, ?, 'ADMIN')").run('admin', passwordHash);
  console.log('[DB] Khởi tạo tài khoản Admin mặc định thành công (username: admin / pass: admin123)');
}

try {
  // Chỉ xóa placeholder do chính app ghi (Chưa có tin nhắn) + tin bị mojibake
  // (ChÃ). Không dùng pattern chung chung: từng xóa nhầm cả tin thật chứa
  // "tin nhắn"/"tin nhắn..." mỗi lần khởi động server.
  db.prepare("DELETE FROM messages WHERE content LIKE '%Chưa có tin nhắn%' OR content LIKE '%ChÃ%'").run();
  db.prepare("UPDATE threads SET last_message = 'Chưa có tin nhắn' WHERE last_message LIKE '%ChÃ%'").run();
} catch (e) {}

console.log('[DB] CSDL SQLite đã sẵn sàng (WAL Mode, FTS5 enabled):', DB_PATH);

module.exports = db;
