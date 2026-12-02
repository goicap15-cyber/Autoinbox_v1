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

// Initialize migrations table
db.exec(`
  CREATE TABLE IF NOT EXISTS migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )
`);

const migrations = [
  {
    version: 1,
    name: 'add_client_message_id',
    up: (db) => {
      try { db.exec("ALTER TABLE messages ADD COLUMN client_message_id TEXT;"); } catch (e) { }
    }
  },
  {
    version: 2,
    name: 'add_thread_url',
    up: (db) => {
      try { db.exec("ALTER TABLE threads ADD COLUMN thread_url TEXT;"); } catch (e) { }
    }
  },
  {
    version: 3,
    name: 'add_timestamp_ms',
    up: (db) => {
      try { db.exec("ALTER TABLE messages ADD COLUMN timestamp_ms INTEGER DEFAULT 0;"); } catch (e) { }
      try { db.exec("ALTER TABLE messages ADD COLUMN timestamp_source TEXT DEFAULT 'unknown';"); } catch (e) { }
    }
  },
  {
    version: 4,
    name: 'add_sync_fields_threads',
    up: (db) => {
      try { db.exec("ALTER TABLE threads ADD COLUMN sync_status TEXT DEFAULT 'LOCAL';"); } catch (e) { }
      try { db.exec("ALTER TABLE threads ADD COLUMN sync_cursor TEXT;"); } catch (e) { }
      try { db.exec("ALTER TABLE threads ADD COLUMN sync_error TEXT;"); } catch (e) { }
    }
  },
  {
    version: 5,
    name: 'update_fts_triggers',
    up: (db) => {
      db.exec("DROP TRIGGER IF EXISTS messages_ai;");
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS messages_ai_insert AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, content, thread_id, sender_id)
            VALUES (new.id, new.content, new.thread_id, new.sender_id);
        END;
      `);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS messages_ai_update AFTER UPDATE ON messages BEGIN
            UPDATE messages_fts SET content = new.content, thread_id = new.thread_id, sender_id = new.sender_id
            WHERE rowid = old.id;
        END;
      `);
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS messages_ai_delete AFTER DELETE ON messages BEGIN
            DELETE FROM messages_fts WHERE rowid = old.id;
        END;
      `);
    }
  },
  {
    version: 6,
    name: 'cleanup_accessibility_label_content',
    up: (db) => {
      const rows = db.prepare("SELECT id, content FROM messages WHERE content LIKE 'Tin nhắn do % gửi lúc %' OR content LIKE 'Message sent by % at %'").all();
      const update = db.prepare('UPDATE messages SET content = ? WHERE id = ?');
      const remove = db.prepare('DELETE FROM messages WHERE id = ?');
      for (const row of rows) {
        const match = String(row.content || '').match(/^(?:Nhập,\s*)?(?:Tin nhắn do [^\n]+? gửi lúc|Message sent by [^\n]+? at) [^:\n]*:\s*([\s\S]*)$/i);
        const clean = match ? match[1].trim() : String(row.content || '').trim();
        if (clean) update.run(clean, row.id);
        else remove.run(row.id);
      }
      console.log('[DB] Cleaned ' + rows.length + ' accessibility-label message rows.');
    }
  },
  {
    version: 7,
    name: 'cleanup_delivery_status_content',
    // This migration intentionally removes known Facebook UI metadata rows.
    allowsMessageRowReduction: true,
    up: (db) => {
      const rows = db.prepare("SELECT id, content FROM messages WHERE content LIKE 'Đã gửi % trước' OR content LIKE 'Đã nhận % trước' OR content LIKE 'Đã xem % trước' OR content LIKE 'Sent % ago'").all();
      const remove = db.prepare('DELETE FROM messages WHERE id = ?');
      for (const row of rows) {
        if (/^(?:Đã gửi|Đã nhận|Đã xem|Sent|Delivered|Seen)\s+\d+\s+(?:giây|phút|giờ|ngày|tuần|tháng|năm)\s+(?:trước|ago)$/i.test(String(row.content || '').trim())) remove.run(row.id);
      }
      console.log('[DB] Removed ' + rows.length + ' delivery-status message rows.');
    }
  },
  {
    version: 8,
    name: 'add_outbound_delivery_state',
    up: (db) => {
      try { db.exec("ALTER TABLE messages ADD COLUMN delivery_status TEXT DEFAULT 'sent';"); } catch (e) { }
      try { db.exec("ALTER TABLE messages ADD COLUMN delivery_error TEXT;"); } catch (e) { }
      db.exec("UPDATE messages SET delivery_status = CASE WHEN fb_message_id LIKE 'pending_%' THEN 'pending' ELSE 'sent' END WHERE delivery_status IS NULL;");
    }
  },
  {
    version: 9,
    name: 'add_external_thread_id',
    up: (db) => {
      try { db.exec("ALTER TABLE threads ADD COLUMN external_thread_id TEXT;"); } catch (e) { }
      db.exec("UPDATE threads SET external_thread_id = id WHERE external_thread_id IS NULL OR external_thread_id = '';");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_account_external ON threads(account_id, external_thread_id);");
    }
  },
  {
    version: 10,
    name: 'add_inbox_sources_and_source_id',
    up: (db) => {
      // Create inbox_sources table
      db.exec(`
        CREATE TABLE IF NOT EXISTS inbox_sources (
          id TEXT PRIMARY KEY,
          source_type TEXT NOT NULL CHECK(source_type IN ('personal_messenger', 'page_messenger')),
          owner_account_id TEXT,
          external_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          avatar_url TEXT,
          access_token_encrypted TEXT,
          webhook_verify_token TEXT,
          status TEXT DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'DISCONNECTED', 'TOKEN_EXPIRED')),
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(source_type, external_id)
        )
      `);
      // Add source_id to threads
      try { db.exec("ALTER TABLE threads ADD COLUMN source_id TEXT;"); } catch (e) { }
      // Auto-create personal_messenger sources for existing accounts
      const accounts = db.prepare('SELECT id, name FROM accounts').all();
      const insertSource = db.prepare(`
        INSERT OR IGNORE INTO inbox_sources (id, source_type, owner_account_id, external_id, display_name, status)
        VALUES (?, 'personal_messenger', NULL, ?, ?, 'ACTIVE')
      `);
      for (const acc of accounts) {
        const sourceId = 'src_personal_' + acc.id;
        insertSource.run(sourceId, acc.id, acc.name || acc.id);
      }
      // Backfill source_id on existing threads
      db.exec(`
        UPDATE threads SET source_id = (
          SELECT inbox_sources.id FROM inbox_sources
          WHERE inbox_sources.external_id = threads.account_id
            AND inbox_sources.source_type = 'personal_messenger'
        )
        WHERE source_id IS NULL
      `);
      // Index for source-based queries
      db.exec("CREATE INDEX IF NOT EXISTS idx_threads_source_id ON threads(source_id);");
      db.exec("DROP INDEX IF EXISTS idx_threads_account_external;");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_source_external ON threads(source_id, external_thread_id) WHERE source_id IS NOT NULL AND external_thread_id IS NOT NULL;");
      db.exec("CREATE INDEX IF NOT EXISTS idx_threads_account_external_lookup ON threads(account_id, external_thread_id);");
      console.log('[DB] Migration v10: Created inbox_sources table, backfilled ' + accounts.length + ' personal sources.');
    }
  },
  {
    version: 11,
    name: 'ensure_source_aware_thread_identity',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS inbox_sources (
          id TEXT PRIMARY KEY,
          source_type TEXT NOT NULL CHECK(source_type IN ('personal_messenger', 'page_messenger')),
          owner_account_id TEXT,
          external_id TEXT NOT NULL,
          display_name TEXT NOT NULL,
          avatar_url TEXT,
          access_token_encrypted TEXT,
          webhook_verify_token TEXT,
          status TEXT DEFAULT 'ACTIVE' CHECK(status IN ('ACTIVE', 'DISCONNECTED', 'TOKEN_EXPIRED')),
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(source_type, external_id)
        )
      `);
      try { db.exec("ALTER TABLE threads ADD COLUMN source_id TEXT;"); } catch (e) { }
      const accounts = db.prepare('SELECT id, name FROM accounts').all();
      const insertSource = db.prepare(`
        INSERT OR IGNORE INTO inbox_sources (id, source_type, owner_account_id, external_id, display_name, status)
        VALUES (?, 'personal_messenger', NULL, ?, ?, 'ACTIVE')
      `);
      for (const acc of accounts) {
        insertSource.run('src_personal_' + acc.id, acc.id, acc.name || acc.id);
      }
      db.exec(`
        UPDATE threads SET source_id = (
          SELECT inbox_sources.id FROM inbox_sources
          WHERE inbox_sources.external_id = threads.account_id
            AND inbox_sources.source_type = 'personal_messenger'
        )
        WHERE source_id IS NULL
      `);
      db.exec("DROP INDEX IF EXISTS idx_threads_account_external;");
      db.exec("CREATE INDEX IF NOT EXISTS idx_threads_source_id ON threads(source_id);");
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_source_external ON threads(source_id, external_thread_id) WHERE source_id IS NOT NULL AND external_thread_id IS NOT NULL;");
      db.exec("CREATE INDEX IF NOT EXISTS idx_threads_account_external_lookup ON threads(account_id, external_thread_id);");
      console.log('[DB] Migration v11: Ensured source-aware thread identity indexes.');
    }
  },
  {
    version: 20260924002,
    name: 'add_threads_last_seen_message',
    up: (db) => {
      try { db.exec('ALTER TABLE threads ADD COLUMN last_seen_message_id TEXT;'); } catch (e) { }
    }
  },
  {
    version: 20260922001,
    name: 'add_threads_pinned',
    up: (db) => {
      try { db.exec('ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;'); } catch (e) { }
    }
  },
  {
    version: 20260921001,
    name: 'add_threads_unread_manual',
    up: (db) => {
      try { db.exec('ALTER TABLE threads ADD COLUMN unread_manual INTEGER NOT NULL DEFAULT 0;'); } catch (e) { }
      try { db.exec('ALTER TABLE threads ADD COLUMN history_completed INTEGER NOT NULL DEFAULT 0;'); } catch (e) { }
    }
  },
  {
    version: 20260919001,
    name: 'add_lead_tags_with_colors',
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS lead_tags (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE,
        color TEXT NOT NULL DEFAULT '#6366F1',
        text_color TEXT NOT NULL DEFAULT '#FFFFFF',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )`);
      try { db.exec("ALTER TABLE lead_tags ADD COLUMN text_color TEXT NOT NULL DEFAULT '#FFFFFF';"); } catch (e) { }
      const seed = [
        ['Tiềm năng', '#22C55E', '#FFFFFF'],
        ['Quan tâm', '#F59E0B', '#FFFFFF'],
        ['Cần tư vấn', '#3B82F6', '#FFFFFF']
      ];
      const ins = db.prepare('INSERT OR IGNORE INTO lead_tags (name, color, text_color) VALUES (?, ?, ?)');
      for (const [n, c, tc] of seed) ins.run(n, c, tc);
    }
  },
  {
    version: 12,
    name: 'add_lead_statuses',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS lead_statuses (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          color TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      try { db.exec("ALTER TABLE contacts ADD COLUMN status_id INTEGER REFERENCES lead_statuses(id);"); } catch (e) { }
      const seedStatuses = db.prepare('SELECT COUNT(*) AS count FROM lead_statuses').get().count;
      if (seedStatuses === 0) {
        const insert = db.prepare('INSERT INTO lead_statuses (name, color) VALUES (?, ?)');
        insert.run('Mới', '#2684ff');
        insert.run('Đang xử lý', '#ff6b2c');
        insert.run('Đã chốt', '#0fbd74');
      }
      console.log('[DB] Migration v12: Created lead_statuses table, added contacts.status_id, seeded starter statuses.');
    }
  },
  {
    version: 13,
    name: 'add_message_direction_status',
    up: (db) => {
      ensureMessageDirectionStatus(db);
      console.log('[DB] Migration v13: Added message direction status.');
    }
  },
  {
    version: 14,
    name: "add_bulk_campaigns",
    up: (db) => {
      for (const [name, type] of [["campaign_id", "TEXT"], ["campaign_recipient_id", "TEXT"], ["campaign_attempt_id", "TEXT"], ["idempotency_key", "TEXT"]]) {
        try { db.exec("ALTER TABLE message_queue ADD COLUMN " + name + " " + type + ";"); } catch (e) { }
      }
      db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_message_queue_idempotency ON message_queue(idempotency_key) WHERE idempotency_key IS NOT NULL;");
      db.exec(fs.readFileSync(path.join(__dirname, "campaignSchema.sql"), "utf8"));
      console.log("[DB] Migration v14: Added bulk campaign persistence.");
    }
  },
  {
    version: 15,
    name: 'complete_bulk_campaigns',
    up: (db) => {
      const addColumn = (table, name, type) => {
        try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type};`); } catch (error) { }
      };
      addColumn('contacts', 'campaign_opt_out', 'BOOLEAN NOT NULL DEFAULT 0');
      addColumn('campaigns', 'send_cap', 'INTEGER NOT NULL DEFAULT 50');
      addColumn('campaigns', 'quiet_hours_start', "TEXT NOT NULL DEFAULT '00:00'");
      addColumn('campaigns', 'quiet_hours_end', "TEXT NOT NULL DEFAULT '00:00'");
      addColumn('campaigns', 'feature_version', "TEXT NOT NULL DEFAULT '026-v1'");
      addColumn('campaign_attempts', 'attachment_status', "TEXT DEFAULT 'not_requested'");
      addColumn('campaign_attempts', 'attachment_error', 'TEXT');
      addColumn('campaign_audit_events', 'actor_user_id', 'INTEGER');
      addColumn('campaign_audit_events', 'actor_type', "TEXT NOT NULL DEFAULT 'system'");
      addColumn('message_queue', 'source_id', 'TEXT');
      addColumn('message_queue', 'source_type', 'TEXT');
      addColumn('message_queue', 'page_id', 'TEXT');
      addColumn('message_queue', 'attachment_id', 'TEXT');
      addColumn('message_queue', 'attachment_path', 'TEXT');
      addColumn('message_queue', 'attachment_mime_type', 'TEXT');
      addColumn('message_queue', 'attachment_name', 'TEXT');
      db.exec(fs.readFileSync(path.join(__dirname, 'campaignSchema.sql'), 'utf8'));
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_message_queue_idempotency ON message_queue(idempotency_key) WHERE idempotency_key IS NOT NULL;');
      console.log('[DB] Migration v15: Completed campaign limits, attachments, audit, and queue routing fields.');
    }
  },
  {
    version: 16,
    name: 'add_crm_rich_messaging',
    up: (db) => {
      const addColumn = (table, name, type) => {
        try { db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type + ';'); } catch (error) { }
      };
      addColumn('messages', 'attachment_id', 'TEXT REFERENCES outbound_attachments(id)');
      addColumn('messages', 'latest_attempt_id', 'TEXT REFERENCES outbound_attempts(id)');
      addColumn('messages', 'media_name', 'TEXT');
      addColumn('messages', 'media_mime_type', 'TEXT');
      addColumn('messages', 'media_size', 'INTEGER');
      addColumn('message_queue', 'outbound_attempt_id', 'TEXT REFERENCES outbound_attempts(id)');
      addColumn('message_queue', 'attachment_media_type', 'TEXT');
      addColumn('message_queue', 'attachment_byte_size', 'INTEGER');
      addColumn('message_queue', 'attachment_checksum', 'TEXT');
      addColumn('message_queue', 'contract_version', 'INTEGER NOT NULL DEFAULT 1');

      // Re-executing the idempotent schema creates the two new tables after the
      // legacy columns exist. Rich-message queue rows intentionally keep the
      // campaign-owned message_queue.idempotency_key NULL.
      db.exec(schemaSql);
      db.exec('CREATE INDEX IF NOT EXISTS idx_message_queue_outbound_attempt ON message_queue(outbound_attempt_id) WHERE outbound_attempt_id IS NOT NULL;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_messages_latest_attempt ON messages(latest_attempt_id) WHERE latest_attempt_id IS NOT NULL;');
      console.log('[DB] Migration v16: Added CRM rich messaging persistence.');
    }
  },
  {
    version: 17,
    name: 'add_contact_custom_fields',
    up: (db) => {
      try { db.exec("ALTER TABLE contacts ADD COLUMN custom_fields TEXT DEFAULT '[]';"); } catch (e) { }
      console.log('[DB] Migration v17: Added contacts.custom_fields.');
    }
  },
  {
    version: 18,
    name: 'add_contact_address',
    up: (db) => {
      try { db.exec('ALTER TABLE contacts ADD COLUMN address TEXT;'); } catch (e) { }
      console.log('[DB] Migration v18: Added contacts.address.');
    }
  },
  {
    version: 19,
    name: 'add_followup_archive',
    up: (db) => {
      try { db.exec('ALTER TABLE threads ADD COLUMN archived_at DATETIME;'); } catch (e) { }
      db.exec("CREATE TABLE IF NOT EXISTS conversation_reminders (id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL UNIQUE, due_at DATETIME NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'active', created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE); CREATE INDEX IF NOT EXISTS idx_conversation_reminders_due ON conversation_reminders(status, due_at);");
      console.log('[DB] Migration v19: Added CRM follow-up reminders and archive state.');
    }
  },
  {
    version: 20,
    name: 'add_phone_capture_automation',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS contact_phone_captures (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          thread_id TEXT NOT NULL,
          normalized_phone TEXT NOT NULL,
          raw_phone TEXT NOT NULL,
          message_id TEXT NOT NULL,
          message_timestamp_ms INTEGER DEFAULT 0,
          detected_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          rule_version INTEGER NOT NULL DEFAULT 1,
          selection_state TEXT NOT NULL DEFAULT 'candidate' CHECK(selection_state IN ('selected', 'candidate', 'ignored')),
          FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
          UNIQUE(message_id, normalized_phone)
        );
      `);
      db.exec('CREATE INDEX IF NOT EXISTS idx_contact_phone_captures_thread ON contact_phone_captures(thread_id, message_timestamp_ms);');

      try { db.exec('ALTER TABLE contacts ADD COLUMN phone_source TEXT;'); } catch (e) { }
      try { db.exec('ALTER TABLE contacts ADD COLUMN phone_capture_id INTEGER REFERENCES contact_phone_captures(id);'); } catch (e) { }
      try { db.exec('ALTER TABLE contacts ADD COLUMN phone_captured_at DATETIME;'); } catch (e) { }

      db.exec(`
        CREATE TABLE IF NOT EXISTS campaign_phone_capture_actions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campaign_id TEXT NOT NULL,
          campaign_recipient_id TEXT NOT NULL,
          phone_capture_id INTEGER NOT NULL,
          policy TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending', 'stop_applied', 'thank_queued', 'thank_confirmed', 'thank_failed', 'status_applied', 'status_unavailable')),
          thank_you_client_message_id TEXT,
          applied_status_id INTEGER,
          error_detail TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
          FOREIGN KEY(campaign_recipient_id) REFERENCES campaign_recipients(id) ON DELETE CASCADE,
          FOREIGN KEY(phone_capture_id) REFERENCES contact_phone_captures(id),
          UNIQUE(campaign_recipient_id, phone_capture_id)
        );
      `);

      try { db.exec("ALTER TABLE campaigns ADD COLUMN phone_capture_policy TEXT NOT NULL DEFAULT 'continue';"); } catch (e) { }
      try { db.exec('ALTER TABLE campaigns ADD COLUMN phone_capture_thank_you_text TEXT;'); } catch (e) { }
      // Deliberately no FK here (unlike contacts.phone_capture_id above) - a
      // campaign must be able to keep pointing at a since-deleted status
      // (FR-012) so a later capture can report phone_capture_status_unavailable,
      // instead of either losing that fact or having the status deletion
      // itself blocked by a dangling reference.
      try { db.exec('ALTER TABLE campaigns ADD COLUMN phone_capture_status_id INTEGER;'); } catch (e) { }

      // Legacy non-empty phone values predate provenance tracking - mark them
      // explicitly protected so PhoneCaptureService never treats a contact
      // that already has a phone as if it were empty (FR-006).
      db.exec("UPDATE contacts SET phone_source = 'legacy' WHERE phone IS NOT NULL AND phone != '' AND phone_source IS NULL;");

      console.log('[DB] Migration v20: Added phone capture automation schema.');
    }
  },
  {
    version: 22,
    name: 'add_global_phone_capture_automation',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS phone_capture_automation_settings (
          id INTEGER PRIMARY KEY CHECK(id = 1),
          is_enabled INTEGER NOT NULL DEFAULT 0 CHECK(is_enabled IN (0, 1)),
          status_id INTEGER REFERENCES lead_statuses(id) ON DELETE SET NULL,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
      `);
      db.prepare('INSERT OR IGNORE INTO phone_capture_automation_settings (id, is_enabled, status_id) VALUES (1, 0, NULL)').run();
      console.log('[DB] Migration v22: Added global phone capture automation setting.');
    }
  },
  {
    version: 21,
    name: 'fix_campaign_phone_capture_status_fk',
    up: (db) => {
      // v20 accidentally added phone_capture_status_id with a hard FK to
      // lead_statuses, which would block deleting any status a campaign
      // still references - the opposite of FR-012's intent. SQLite can't
      // drop a column constraint in place, so rebuild the table without it
      // (a fresh install skips straight to the fixed v20 definition above
      // and never needs this).
      const columns = db.prepare('PRAGMA table_info(campaigns)').all();
      if (!columns.some((c) => c.name === 'phone_capture_status_id')) {
        console.log('[DB] Migration v21: campaigns.phone_capture_status_id absent, nothing to fix.');
        return;
      }
      const fkList = db.prepare('PRAGMA foreign_key_list(campaigns)').all();
      const hasStatusFk = fkList.some((fk) => fk.from === 'phone_capture_status_id');
      if (!hasStatusFk) {
        console.log('[DB] Migration v21: campaigns.phone_capture_status_id already has no FK.');
        return;
      }

      // Verified empirically: DROP TABLE on a table other rows reference via
      // ON DELETE CASCADE actually fires those cascades in SQLite, even
      // though it's a schema change, not a DML delete. Every table in that
      // cascade closure (direct + transitive, via campaign_recipients and
      // campaign_messages) must be backed up before the drop and restored
      // after, or this "fix" would silently wipe every campaign's history.
      const cascadeChildren = [
        'campaign_recipients', 'campaign_messages', 'campaign_audit_events',
        'campaign_attempts', 'campaign_phone_capture_actions', 'campaign_attachments'
      ];
      for (const t of cascadeChildren) {
        db.exec('CREATE TEMP TABLE backup_' + t + ' AS SELECT * FROM ' + t);
      }

      db.exec(`
        CREATE TABLE campaigns_v21 (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          source_scope TEXT,
          account_scope TEXT,
          status TEXT NOT NULL CHECK(status IN ('draft', 'ready', 'running', 'pausing', 'paused', 'cancelling', 'cancelled', 'completed', 'completed_with_errors', 'failed')) DEFAULT 'draft',
          start_position INTEGER NOT NULL DEFAULT 1,
          direction TEXT NOT NULL CHECK(direction IN ('asc', 'desc')) DEFAULT 'asc',
          pacing_ms INTEGER NOT NULL DEFAULT 5000,
          max_retries INTEGER NOT NULL DEFAULT 0,
          send_cap INTEGER NOT NULL DEFAULT 50,
          quiet_hours_start TEXT NOT NULL DEFAULT '00:00',
          quiet_hours_end TEXT NOT NULL DEFAULT '00:00',
          feature_version TEXT NOT NULL DEFAULT '026-v1',
          created_by INTEGER,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          started_at DATETIME,
          finished_at DATETIME,
          phone_capture_policy TEXT NOT NULL DEFAULT 'continue' CHECK(phone_capture_policy IN ('continue', 'stop_remaining', 'thank_then_stop')),
          phone_capture_thank_you_text TEXT,
          phone_capture_status_id INTEGER,
          FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE SET NULL
        );
      `);
      db.exec(`
        INSERT INTO campaigns_v21
          (id, name, source_scope, account_scope, status, start_position, direction, pacing_ms,
           max_retries, send_cap, quiet_hours_start, quiet_hours_end, feature_version, created_by,
           created_at, updated_at, started_at, finished_at,
           phone_capture_policy, phone_capture_thank_you_text, phone_capture_status_id)
        SELECT
          id, name, source_scope, account_scope, status, start_position, direction, pacing_ms,
          max_retries, send_cap, quiet_hours_start, quiet_hours_end, feature_version, created_by,
          created_at, updated_at, started_at, finished_at,
          phone_capture_policy, phone_capture_thank_you_text, phone_capture_status_id
        FROM campaigns;
      `);
      db.exec('DROP TABLE campaigns;');
      db.exec('ALTER TABLE campaigns_v21 RENAME TO campaigns;');
      db.exec('CREATE INDEX IF NOT EXISTS idx_campaigns_status ON campaigns(status);');

      // Restore parent-before-child so each row's own FK targets already exist.
      const restoreOrder = [
        'campaign_recipients', 'campaign_messages',
        'campaign_attempts', 'campaign_phone_capture_actions', 'campaign_attachments',
        'campaign_audit_events'
      ];
      for (const t of restoreOrder) {
        const cols = db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name).join(',');
        db.exec('DELETE FROM ' + t); // cascade may already have emptied it - ensure clean
        db.exec('INSERT INTO ' + t + ' (' + cols + ') SELECT ' + cols + ' FROM backup_' + t);
        db.exec('DROP TABLE backup_' + t);
      }

      const check = db.prepare('PRAGMA foreign_key_check').all();
      if (check.length > 0) {
        throw new Error('Migration v21 left dangling foreign keys: ' + JSON.stringify(check));
      }
      console.log('[DB] Migration v21: Rebuilt campaigns table without the phone_capture_status_id FK; all campaign history preserved.');
    }
  },
  {
    version: 23,
    name: 'add_campaign_recipient_route_snapshot',
    up: (db) => {
      try { db.exec("ALTER TABLE campaign_recipients ADD COLUMN source_type_snapshot TEXT;"); } catch (e) { }
      try { db.exec("ALTER TABLE campaign_recipients ADD COLUMN source_external_id_snapshot TEXT;"); } catch (e) { }
      try { db.exec("ALTER TABLE campaign_recipients ADD COLUMN source_display_name_snapshot TEXT;"); } catch (e) { }
      console.log('[DB] Migration v23: Added route snapshot columns to campaign_recipients table.');
    }
  },
  {
    version: 24,
    name: 'add_campaign_attachment_manifests',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS campaign_attachment_manifests (
          id TEXT PRIMARY KEY,
          campaign_message_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK(kind IN ('files', 'folder_zip')),
          item_count INTEGER NOT NULL CHECK(item_count > 0),
          total_bytes INTEGER NOT NULL CHECK(total_bytes >= 0),
          archive_name TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY(campaign_message_id) REFERENCES campaign_messages(id) ON DELETE CASCADE
        );
      `);
      try { db.exec("ALTER TABLE campaign_attachments ADD COLUMN manifest_id TEXT REFERENCES campaign_attachment_manifests(id) ON DELETE CASCADE;"); } catch (e) { }
      db.exec("CREATE INDEX IF NOT EXISTS idx_campaign_attachments_manifest ON campaign_attachments(manifest_id);");
      console.log('[DB] Migration v24: Added campaign_attachment_manifests table and campaign_attachments.manifest_id (spec 040).');
    }
  },
  {
    version: 25,
    name: 'add_message_queue_manifest_id',
    up: (db) => {
      try { db.exec("ALTER TABLE message_queue ADD COLUMN manifest_id TEXT;"); } catch (e) { }
      console.log('[DB] Migration v25: Added message_queue.manifest_id for manifest-aware dispatch (spec 040).');
    }
  },
  {
    version: 26,
    name: 'add_message_sequence_and_sender_role',
    up: (db) => {
      try { db.exec("ALTER TABLE messages ADD COLUMN sender_role TEXT NOT NULL DEFAULT 'customer' CHECK(sender_role IN ('customer', 'operator'));"); } catch (e) { }
      try { db.exec('ALTER TABLE messages ADD COLUMN sequence_order INTEGER;'); } catch (e) { }
      db.exec(`
        UPDATE messages
        SET sequence_order = COALESCE(sequence_order, id),
            sender_role = CASE WHEN is_outgoing = 1 THEN 'operator' ELSE 'customer' END;
        CREATE TRIGGER IF NOT EXISTS messages_sequence_after_insert AFTER INSERT ON messages BEGIN
          UPDATE messages
          SET sequence_order = COALESCE(new.sequence_order, new.id),
              sender_role = CASE WHEN new.is_outgoing = 1 THEN 'operator' ELSE 'customer' END
          WHERE id = new.id;
        END;
        CREATE TRIGGER IF NOT EXISTS messages_role_after_direction_update AFTER UPDATE OF is_outgoing ON messages BEGIN
          UPDATE messages
          SET sender_role = CASE WHEN new.is_outgoing = 1 THEN 'operator' ELSE 'customer' END
          WHERE id = new.id;
        END;
        CREATE INDEX IF NOT EXISTS idx_messages_thread_sequence ON messages(thread_id, sequence_order, id);
      `);
      console.log('[DB] Migration v26: Added durable message sequence and sender role.');
    }
  },
  {
    version: 27,
    name: 'add_local_user_auth_sessions',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS auth_sessions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          expires_at DATETIME NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          last_seen_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);
      `);
      console.log('[DB] Migration v27: Added local CRM user sessions.');
    }
  },
  {
    version: 28,
    name: 'fix_crm_outgoing_call_direction',
    up: (db) => {
      db.exec(`
        UPDATE messages
        SET is_outgoing = 1,
            sender_role = 'operator',
            direction_status = 'confirmed'
        WHERE fb_message_id LIKE 'call_ended_%';
      `);
      console.log('[DB] Migration v28: Corrected CRM-originated call logs to outgoing.');
    }
  },
  {
    version: 29,
    name: 'isolate_facebook_accounts_by_crm_user',
    up: (db) => {
      try { db.exec('ALTER TABLE accounts ADD COLUMN owner_user_id INTEGER REFERENCES users(id) ON DELETE CASCADE;'); } catch (error) { }
      db.exec('CREATE INDEX IF NOT EXISTS idx_accounts_owner_user ON accounts(owner_user_id);');
      console.log('[DB] Migration v29: Added per-user ownership for Facebook accounts.');
    }
  },
  {
    version: 30,
    name: 'enterprise_company_membership_and_account_assignments',
    up: (db) => {
      try { db.exec('ALTER TABLE users ADD COLUMN company_id INTEGER;'); } catch (error) { }
      try { db.exec("ALTER TABLE users ADD COLUMN company_role TEXT NOT NULL DEFAULT 'ADMIN' CHECK(company_role IN ('ADMIN','EMPLOYEE'));"); } catch (error) { }
      try { db.exec('ALTER TABLE accounts ADD COLUMN company_id INTEGER;'); } catch (error) { }
      db.exec(`
        UPDATE users SET company_id=id WHERE company_id IS NULL;
        UPDATE accounts SET company_id=owner_user_id WHERE company_id IS NULL;
        CREATE TABLE IF NOT EXISTS account_user_assignments (
          account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          assigned_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY(account_id,user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_users_company ON users(company_id,company_role);
        CREATE INDEX IF NOT EXISTS idx_accounts_company ON accounts(company_id);
        CREATE INDEX IF NOT EXISTS idx_account_assignments_user ON account_user_assignments(user_id,account_id);
      `);
      console.log('[DB] Migration v30: Added enterprise membership and Facebook assignments.');
    }
  },
  {
    version: 53,
    name: 'add_local_contact_nickname',
    up: (db) => {
      try { db.exec('ALTER TABLE contacts ADD COLUMN nickname TEXT;'); } catch (error) { }
      console.log('[DB] Migration v53: Verified CRM-only contact nicknames.');
    }
  },
  {
    version: 54,
    name: 'add_google_identity_to_users',
    up: (db) => {
      try { db.exec('ALTER TABLE users ADD COLUMN google_id TEXT;'); } catch (error) { }
      try { db.exec('ALTER TABLE users ADD COLUMN email TEXT;'); } catch (error) { }
      try { db.exec('ALTER TABLE users ADD COLUMN avatar_url TEXT;'); } catch (error) { }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id) WHERE google_id IS NOT NULL;');
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email COLLATE NOCASE) WHERE email IS NOT NULL;');
      console.log('[DB] Migration v54: Added Google identity fields.');
    }
  },
  {
    version: 55,
    name: 'allow_call_media_type_in_messages',
    up: (db) => {
      db.exec(`
        CREATE TABLE messages_v55 (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id TEXT NOT NULL,
            fb_message_id TEXT UNIQUE,
            client_message_id TEXT,
            sender_id TEXT NOT NULL,
            content TEXT,
            media_type TEXT CHECK(media_type IN ('text', 'image', 'video', 'voice', 'file', 'call')) DEFAULT 'text',
            media_url TEXT,
            local_media_path TEXT,
            attachment_id TEXT REFERENCES outbound_attachments(id),
            latest_attempt_id TEXT REFERENCES outbound_attempts(id),
            media_name TEXT,
            media_mime_type TEXT,
            media_size INTEGER CHECK(media_size IS NULL OR media_size >= 0),
            is_outgoing BOOLEAN NOT NULL DEFAULT 0,
            sender_role TEXT NOT NULL DEFAULT 'customer' CHECK(sender_role IN ('customer', 'operator')),
            sequence_order INTEGER,
            direction_status TEXT NOT NULL DEFAULT 'confirmed' CHECK(direction_status IN ('confirmed', 'pending')),
            is_unsent BOOLEAN NOT NULL DEFAULT 0,
            delivery_status TEXT CHECK(delivery_status IN ('pending', 'sent', 'failed')) DEFAULT 'sent',
            delivery_error TEXT,
            timestamp_ms INTEGER DEFAULT 0,
            timestamp_source TEXT DEFAULT 'unknown',
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
        );

        INSERT INTO messages_v55 (
            id, thread_id, fb_message_id, client_message_id, sender_id, content, media_type, media_url,
            local_media_path, attachment_id, latest_attempt_id, media_name, media_mime_type, media_size,
            is_outgoing, sender_role, sequence_order, direction_status, is_unsent, delivery_status,
            delivery_error, timestamp_ms, timestamp_source, created_at
        )
        SELECT
            id, thread_id, fb_message_id, client_message_id, sender_id, content, media_type, media_url,
            local_media_path, attachment_id, latest_attempt_id, media_name, media_mime_type, media_size,
            is_outgoing, COALESCE(NULLIF(sender_role, ''), CASE WHEN is_outgoing = 1 THEN 'operator' ELSE 'customer' END),
            sequence_order, direction_status, is_unsent, delivery_status,
            delivery_error, timestamp_ms, timestamp_source, created_at
        FROM messages;

        DROP TABLE messages;
        ALTER TABLE messages_v55 RENAME TO messages;

        CREATE INDEX IF NOT EXISTS idx_messages_thread_sequence ON messages(thread_id, sequence_order, id);
        CREATE INDEX IF NOT EXISTS idx_messages_latest_attempt ON messages(latest_attempt_id) WHERE latest_attempt_id IS NOT NULL;

        DROP TRIGGER IF EXISTS messages_ai_insert;
        DROP TRIGGER IF EXISTS messages_ai_update;
        DROP TRIGGER IF EXISTS messages_ai_delete;
        DROP TRIGGER IF EXISTS messages_sequence_after_insert;
        DROP TRIGGER IF EXISTS messages_role_after_direction_update;

        CREATE TRIGGER IF NOT EXISTS messages_ai_insert AFTER INSERT ON messages BEGIN
            INSERT INTO messages_fts(rowid, content, thread_id, sender_id)
            VALUES (new.id, new.content, new.thread_id, new.sender_id);
        END;

        CREATE TRIGGER IF NOT EXISTS messages_ai_update AFTER UPDATE ON messages BEGIN
            UPDATE messages_fts SET content = new.content, thread_id = new.thread_id, sender_id = new.sender_id
            WHERE rowid = old.id;
        END;

        CREATE TRIGGER IF NOT EXISTS messages_ai_delete AFTER DELETE ON messages BEGIN
            DELETE FROM messages_fts WHERE rowid = old.id;
        END;

        CREATE TRIGGER IF NOT EXISTS messages_sequence_after_insert AFTER INSERT ON messages BEGIN
          UPDATE messages
          SET sequence_order = COALESCE(new.sequence_order, new.id),
              sender_role = CASE WHEN new.is_outgoing = 1 THEN 'operator' ELSE 'customer' END
          WHERE id = new.id;
        END;

        CREATE TRIGGER IF NOT EXISTS messages_role_after_direction_update AFTER UPDATE OF is_outgoing ON messages BEGIN
          UPDATE messages
          SET sender_role = CASE WHEN new.is_outgoing = 1 THEN 'operator' ELSE 'customer' END
          WHERE id = new.id;
        END;
      `);
      console.log('[DB] Migration v55: Rebuilt messages table to allow media_type="call".');
    }
  },
  {
    version: 56,
    name: 'add_inbox_folder_to_threads',
    up: (db) => {
      try {
        db.exec("ALTER TABLE threads ADD COLUMN inbox_folder TEXT CHECK(inbox_folder IN ('INBOX', 'MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE')) DEFAULT 'INBOX';");
        console.log('[DB] Migration v56: Added threads.inbox_folder column.');
      } catch (e) {
        console.log('[DB] Migration v56: threads.inbox_folder already exists, skipped.');
      }
    }
  },
  {
    version: 57,
    name: 'add_campaign_response_events',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS campaign_response_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          campaign_id TEXT NOT NULL,
          campaign_recipient_id TEXT NOT NULL,
          message_id INTEGER NOT NULL UNIQUE,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY(campaign_id) REFERENCES campaigns(id) ON DELETE CASCADE,
          FOREIGN KEY(campaign_recipient_id) REFERENCES campaign_recipients(id) ON DELETE CASCADE,
          FOREIGN KEY(message_id) REFERENCES messages(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_campaign_response_recipient
          ON campaign_response_events(campaign_recipient_id, id);
      `);
    }
  },
  {
    version: 58,
    name: 'store_outbound_video_metadata_natively',
    up: (db) => {
      db.exec(`
        CREATE TABLE outbound_attachments_v58 (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          created_by INTEGER,
          original_name TEXT NOT NULL,
          safe_name TEXT NOT NULL,
          media_type TEXT NOT NULL CHECK(media_type IN ('image', 'video', 'file')),
          mime_type TEXT NOT NULL,
          byte_size INTEGER NOT NULL CHECK(byte_size > 0),
          storage_path TEXT NOT NULL,
          checksum_sha256 TEXT NOT NULL CHECK(length(checksum_sha256) = 64),
          status TEXT NOT NULL CHECK(status IN ('staged', 'queued', 'sending', 'sent', 'failed', 'expired', 'deleted')) DEFAULT 'staged',
          validation_error TEXT,
          created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          expires_at DATETIME,
          consumed_by_message_id INTEGER UNIQUE,
          FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE,
          FOREIGN KEY(created_by) REFERENCES users(id) ON DELETE SET NULL,
          FOREIGN KEY(consumed_by_message_id) REFERENCES messages(id) ON DELETE SET NULL
        );
        INSERT INTO outbound_attachments_v58 (
          id, thread_id, created_by, original_name, safe_name, media_type, mime_type,
          byte_size, storage_path, checksum_sha256, status, validation_error,
          created_at, expires_at, consumed_by_message_id
        )
        SELECT
          id, thread_id, created_by, original_name, safe_name,
          CASE
            WHEN lower(safe_name) LIKE '%.mp4' OR lower(storage_path) LIKE '%.mp4' THEN 'video'
            WHEN lower(safe_name) LIKE '%.mov' OR lower(storage_path) LIKE '%.mov' THEN 'video'
            WHEN lower(safe_name) LIKE '%.avi' OR lower(storage_path) LIKE '%.avi' THEN 'video'
            ELSE media_type
          END,
          CASE
            WHEN lower(safe_name) LIKE '%.mp4' OR lower(storage_path) LIKE '%.mp4' THEN 'video/mp4'
            WHEN lower(safe_name) LIKE '%.mov' OR lower(storage_path) LIKE '%.mov' THEN 'video/quicktime'
            WHEN lower(safe_name) LIKE '%.avi' OR lower(storage_path) LIKE '%.avi' THEN 'video/x-msvideo'
            ELSE mime_type
          END,
          byte_size, storage_path, checksum_sha256, status, validation_error,
          created_at, expires_at, consumed_by_message_id
        FROM outbound_attachments;
        DROP TABLE outbound_attachments;
        ALTER TABLE outbound_attachments_v58 RENAME TO outbound_attachments;
        CREATE INDEX IF NOT EXISTS idx_outbound_attachments_thread_status
          ON outbound_attachments(thread_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_outbound_attachments_expiry
          ON outbound_attachments(status, expires_at);
        CREATE INDEX IF NOT EXISTS idx_outbound_attachments_checksum
          ON outbound_attachments(checksum_sha256);
      `);
      console.log('[DB] Migration v58: Outbound video metadata is now stored as video MIME natively.');
    }
  },
  {
    version: 59,
    name: 'allow_video_media_type_in_message_queue',
    up: (db) => {
      const tableSql = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='message_queue'").get()?.sql || '';
      if (/attachment_media_type\s+TEXT\s+CHECK\s*\(attachment_media_type\s+IN\s*\([^)]*'video'/i.test(tableSql)) {
        console.log('[DB] Migration v59: message_queue already accepts video.');
        return;
      }
      db.exec(`
        CREATE TABLE message_queue_v59 (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          account_id TEXT NOT NULL,
          source_id TEXT,
          source_type TEXT CHECK(source_type IN ('personal_messenger', 'page_messenger')),
          page_id TEXT,
          content TEXT NOT NULL DEFAULT '',
          attachment_id TEXT,
          attachment_path TEXT,
          attachment_mime_type TEXT,
          attachment_name TEXT,
          outbound_attempt_id TEXT REFERENCES outbound_attempts(id),
          attachment_media_type TEXT CHECK(attachment_media_type IN ('image', 'video', 'file')),
          attachment_byte_size INTEGER CHECK(attachment_byte_size IS NULL OR attachment_byte_size > 0),
          attachment_checksum TEXT,
          manifest_id TEXT,
          contract_version INTEGER NOT NULL DEFAULT 1,
          campaign_id TEXT,
          campaign_recipient_id TEXT,
          campaign_attempt_id TEXT,
          idempotency_key TEXT UNIQUE,
          status TEXT CHECK(status IN ('pending', 'processing', 'sent', 'failed')) DEFAULT 'pending',
          error_reason TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          processed_at DATETIME,
          FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE
        );
        INSERT INTO message_queue_v59 (
          id, thread_id, account_id, source_id, source_type, page_id, content,
          attachment_id, attachment_path, attachment_mime_type, attachment_name,
          outbound_attempt_id, attachment_media_type, attachment_byte_size,
          attachment_checksum, manifest_id, contract_version, campaign_id,
          campaign_recipient_id, campaign_attempt_id, idempotency_key, status,
          error_reason, created_at, processed_at
        )
        SELECT
          id, thread_id, account_id, source_id, source_type, page_id, content,
          attachment_id, attachment_path, attachment_mime_type, attachment_name,
          outbound_attempt_id, attachment_media_type, attachment_byte_size,
          attachment_checksum, manifest_id, contract_version, campaign_id,
          campaign_recipient_id, campaign_attempt_id, idempotency_key, status,
          error_reason, created_at, processed_at
        FROM message_queue;
        DROP TABLE message_queue;
        ALTER TABLE message_queue_v59 RENAME TO message_queue;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_message_queue_idempotency
          ON message_queue(idempotency_key) WHERE idempotency_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_message_queue_outbound_attempt
          ON message_queue(outbound_attempt_id) WHERE outbound_attempt_id IS NOT NULL;
      `);
      console.log('[DB] Migration v59: message_queue now accepts image/video/file attachments.');
    }
  },
  {
    version: 60,
    name: 'persist_facebook_account_avatar',
    up: (db) => {
      try { db.exec('ALTER TABLE accounts ADD COLUMN avatar_url TEXT;'); } catch (error) { }
      console.log('[DB] Migration v60: Facebook account avatars are now persisted.');
    }
  },
  {
    version: 61,
    name: 'create_quick_templates_table',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS quick_templates (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT,
          content TEXT NOT NULL,
          sort_order INTEGER DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_quick_templates_sort ON quick_templates(sort_order, id);
      `);
      const count = db.prepare('SELECT COUNT(*) as count FROM quick_templates').get().count;
      if (count === 0) {
        const insert = db.prepare('INSERT INTO quick_templates (content, sort_order) VALUES (?, ?)');
        const defaults = [
          'Dạ chào bạn! Shop có thể hỗ trợ gì cho bạn ạ?',
          'Sản phẩm hiện đang có sẵn hàng, shop ship ngay trong ngày nha anh/chị!',
          'Bạn cho shop xin SĐT và địa chỉ để tạo đơn ngay nhé ạ!',
          'Shop xin cảm ơn và chúc bạn một ngày tốt lành!'
        ];
        defaults.forEach((content, idx) => insert.run(content, idx + 1));
      }
      console.log('[DB] Migration v61: Created quick_templates table and seeded defaults.');
    }
  },
  {
    version: 62,
    name: 'merge_namespaced_page_threads_into_bare',
    // Gộp trùng chủ đích: xoá row namespaced sau khi merge về bare -> giảm
    // số row threads/messages là hành vi đúng, không phải lỗi phá huỷ dữ liệu.
    allowsRowCountReduction: true,
    up: (db) => {
      // Bare-first policy (2026-09-19): page threads are canonically keyed by
      // the bare Facebook id. Namespaced rows (`page:<pageId>:<psid>`) minted
      // by the earlier policy duplicated every customer whose bare row already
      // existed, broke tab navigation routing (page_id resolved NULL for the
      // bare row) and tripped the UNIQUE(source_id, external_thread_id) index.
      // Merge each namespaced row into its bare twin, then drop it.
      const nsRows = db.prepare("SELECT id, external_thread_id, account_id, source_id FROM threads WHERE id LIKE 'page:%:%'").all();
      let merged = 0;
      let skipped = 0;
      for (const ns of nsRows) {
        const parts = String(ns.id).split(':');
        if (parts.length !== 3) continue;
        const pageId = parts[1];
        const bareId = parts[2];
        if (!/^\d+$/.test(bareId)) continue;

        const bare = db.prepare('SELECT id, source_id FROM threads WHERE id = ? AND account_id = ?').get(bareId, ns.account_id);
        const nsSource = ns.source_id || `src_page_${pageId}`;
        if (!bare) {
          // No bare twin -> rename this row to the bare id when free.
          const taken = db.prepare('SELECT id FROM threads WHERE id = ?').get(bareId);
          if (taken) { skipped += 1; continue; }
          db.prepare('UPDATE threads SET id = ?, external_thread_id = ? WHERE id = ?').run(bareId, bareId, ns.id);
          merged += 1;
          continue;
        }
        // Only merge when the bare row is unbound or owned by the SAME page
        // source. A bare row owned by a different page/personal source is a
        // genuine separate conversation - leave the pair alone.
        if (bare.source_id && bare.source_id !== nsSource) { skipped += 1; continue; }

        // 1. Move messages by re-pointing thread_id IN PLACE. (An
        // INSERT...SELECT copy would collide with the original rows on the
        // UNIQUE fb_message_id index while they still exist and OR IGNORE
        // would silently drop every row - reproduced on the real DB.)
        db.prepare('UPDATE OR IGNORE messages SET thread_id = ? WHERE thread_id = ?').run(bareId, ns.id);
        db.prepare('DELETE FROM messages WHERE thread_id = ?').run(ns.id);

        // 2. Re-point every other table carrying a thread_id column.
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
        for (const table of tables) {
          if (table === 'threads' || table === 'messages' || table === 'contacts' || table.startsWith('messages_fts')) continue;
          const cols = db.prepare(`PRAGMA table_info(${table})`).all();
          if (!cols.some((c) => c.name === 'thread_id')) continue;
          try {
            db.prepare(`UPDATE OR IGNORE ${table} SET thread_id = ? WHERE thread_id = ?`).run(bareId, ns.id);
            db.prepare(`DELETE FROM ${table} WHERE thread_id = ?`).run(ns.id);
          } catch (_) {}
        }

        // 3. Merge the contact row (thread_id is the PK there) and drop the twin.
        const nsContact = db.prepare('SELECT name, avatar_url FROM contacts WHERE thread_id = ?').get(ns.id);
        if (nsContact) {
          db.prepare(`
            INSERT INTO contacts (thread_id, name, avatar_url)
            VALUES (?, ?, ?)
            ON CONFLICT(thread_id) DO UPDATE SET
              name = COALESCE(contacts.name, excluded.name),
              avatar_url = COALESCE(contacts.avatar_url, excluded.avatar_url)
          `).run(bareId, nsContact.name, nsContact.avatar_url);
          db.prepare('DELETE FROM contacts WHERE thread_id = ?').run(ns.id);
        }

        // 4. Drop the namespaced thread row (references are gone now).
        db.prepare('DELETE FROM threads WHERE id = ?').run(ns.id);

        // 5. Bind the page source onto the bare row (safe - the twin is gone).
        if (!bare.source_id) {
          try { db.prepare('UPDATE threads SET source_id = ? WHERE id = ?').run(nsSource, bareId); } catch (_) {}
        }
        merged += 1;
      }
      console.log(`[DB] Migration v62: Merged ${merged} namespaced page thread(s) into bare ids (skipped ${skipped} genuine cross-page collisions).`);
    }
  },
  {
    // Version gốc 63 đã bị migrations table chứa row rác 'add_lead_statuses'
    // (old build) chiếm chỗ -> đổi sang version tự do để runner chạy được.
    version: 20260930001,
    name: 'add_profile_url_to_contacts',
    up: (db) => {
      try {
        db.exec('ALTER TABLE contacts ADD COLUMN profile_url TEXT;');
        console.log('[DB] Migration v20260930001: Added contacts.profile_url column.');
      } catch (e) {
        console.log('[DB] Migration v20260930001: contacts.profile_url already exists, skipped.');
      }
    }
  },
  {
    version: 64,
    name: 'add_threads_history_completed',
    up: (db) => {
      try {
        db.exec('ALTER TABLE threads ADD COLUMN history_completed INTEGER NOT NULL DEFAULT 0;');
        console.log('[DB] Migration v64: Added threads.history_completed column.');
      } catch (e) {
        console.log('[DB] Migration v64: threads.history_completed already exists, skipped.');
      }
    }
  },
  {
    version: 20260929001,
    name: 'dedupe_legacy_call_log_twins',
    // Scanner cuộc gọi cũ tạo id tổng hợp (call_dom_/call_) cho dòng mà
    // history scan đã lưu đúng mid thật -> 1 cuộc gọi render 2 bong bóng.
    // Xoá dòng tổng hợp và thăng dòng mid thật lên media_type='call'.
    allowsMessageRowReduction: true,
    up: (db) => {
      const synthetics = db.prepare(`
        SELECT id, thread_id, content, timestamp_ms
        FROM messages
        WHERE media_type = 'call' AND (fb_message_id LIKE 'call_dom_%' OR (fb_message_id LIKE 'call_%' AND fb_message_id NOT LIKE 'call_ended_%'))
      `).all();
      const findTwin = db.prepare(`
        SELECT id FROM messages
        WHERE thread_id = ? AND media_type = 'text' AND fb_message_id LIKE 'mid.%'
          AND (content = ? OR content LIKE ? || ' • %' OR ? LIKE content || ' • %')
          AND ABS(COALESCE(NULLIF(timestamp_ms, 0), ?) - ?) <= 600000
        ORDER BY ABS(COALESCE(NULLIF(timestamp_ms, 0), ?) - ?) ASC, id ASC LIMIT 1
      `);
      const patchTwin = db.prepare("UPDATE messages SET media_type = 'call' WHERE id = ?");
      const deleteSynthetic = db.prepare('DELETE FROM messages WHERE id = ?');
      let merged = 0;
      for (const syn of synthetics) {
        const ts = Number(syn.timestamp_ms) || 0;
        const twin = findTwin.get(syn.thread_id, syn.content, syn.content, syn.content, ts, ts, ts, ts);
        if (!twin) continue;
        patchTwin.run(twin.id);
        deleteSynthetic.run(syn.id);
        merged += 1;
      }
      console.log(`[DB] Migration v20260929001: Gộp ${merged} bong bóng cuộc gọi trùng lặp vào dòng mid thật.`);
    }
  },
  {
    // 2026-09-29: lưu agent gửi tin page ("Người gửi: <agent>" trong BS DOM)
    // làm metadata hiển thị trong CRM - KHÔNG còn lưu thành nội dung tin nhắn.
    // Version gốc 65 cũng bị row rác 'add_lead_statuses' chiếm -> dùng version tự do.
    version: 20260930002,
    name: 'add_messages_sent_by_agent',
    up: (db) => {
      try {
        db.exec('ALTER TABLE messages ADD COLUMN sent_by_agent TEXT;');
        console.log('[DB] Migration v20260930002: Added messages.sent_by_agent column.');
      } catch (e) {
        console.log('[DB] Migration v20260930002: messages.sent_by_agent already exists, skipped.');
      }
    }
  },
  {
    version: 20261007001,
    name: 'make_threads_account_id_nullable',
    // Xóa account CUỐI CÙNG từng CASCADE xóa sạch hội thoại page (threads.account_id
    // NOT NULL + FK ON DELETE CASCADE, removeAccount chỉ chuyển thread khi CÒN
    // account khác). Giờ account_id nullable + FK SET NULL: thread page rời account
    // khi account bị xóa, được gắn lại khi account đăng nhập lại / page có chủ mới.
    up: (db) => {
      // legacy_alter_table giữ REFERENCES threads(...) trong bảng con (messages,
      // conversation_reminders...) không bị RENAME viết lại thành threads_old —
      // nếu không DROP bảng cũ sẽ làm hỏng FK của các bảng con.
      db.pragma('legacy_alter_table = ON');
      try {
        db.exec(`
          ALTER TABLE threads RENAME TO threads_old_account_id;
          CREATE TABLE threads (
            id TEXT PRIMARY KEY,
            external_thread_id TEXT,
            account_id TEXT,
            source_id TEXT,
            thread_url TEXT,
            contact_name TEXT,
            last_message TEXT,
            last_activity DATETIME DEFAULT CURRENT_TIMESTAMP,
            is_unread BOOLEAN DEFAULT 1,
            status TEXT CHECK(status IN ('UNPROCESSED', 'ASSIGNED', 'COMPLETED')) DEFAULT 'UNPROCESSED',
            assigned_user_id INTEGER,
            ai_paused_until DATETIME,
            sync_status TEXT DEFAULT 'LOCAL',
            sync_cursor TEXT,
            sync_error TEXT,
            archived_at DATETIME,
            inbox_folder TEXT CHECK(inbox_folder IN ('INBOX', 'MESSAGE_REQUEST_SPAM', 'MESSAGE_REQUEST_POSSIBLE')) DEFAULT 'INBOX',
            unread_manual INTEGER NOT NULL DEFAULT 0,
            pinned INTEGER NOT NULL DEFAULT 0,
            last_seen_message_id TEXT,
            history_completed INTEGER NOT NULL DEFAULT 0,
            FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE SET NULL,
            FOREIGN KEY(assigned_user_id) REFERENCES users(id) ON DELETE SET NULL
          );
          INSERT INTO threads (id, external_thread_id, account_id, source_id, thread_url, contact_name,
            last_message, last_activity, is_unread, status, assigned_user_id, ai_paused_until,
            sync_status, sync_cursor, sync_error, archived_at, inbox_folder, unread_manual, pinned,
            last_seen_message_id, history_completed)
          SELECT id, external_thread_id, account_id, source_id, thread_url, contact_name,
            last_message, last_activity, is_unread, status, assigned_user_id, ai_paused_until,
            sync_status, sync_cursor, sync_error, archived_at, inbox_folder, unread_manual, pinned,
            last_seen_message_id, history_completed
          FROM threads_old_account_id;
          DROP TABLE threads_old_account_id;
          CREATE INDEX idx_threads_account ON threads(account_id);
          CREATE INDEX idx_threads_assigned ON threads(assigned_user_id);
          CREATE INDEX idx_threads_source_id ON threads(source_id);
          CREATE UNIQUE INDEX idx_threads_source_external ON threads(source_id, external_thread_id)
            WHERE source_id IS NOT NULL AND external_thread_id IS NOT NULL;
          CREATE INDEX idx_threads_account_external_lookup ON threads(account_id, external_thread_id);
        `);
        console.log('[DB] Migration v20261007001: threads.account_id nullable + FK ON DELETE SET NULL.');
      } finally {
        db.pragma('legacy_alter_table = OFF');
      }
    }
  },
  {
    // 2026-10-08: khách nhắn từ quảng cáo — webhook messaging_referrals cho
    // post_id/ad_id của bài quảng cáo; lưu link + title + ảnh lên THREAD để
    // bubble "X đã trả lời một quảng cáo." (tin text từ Graph, không có referral)
    // render thành card link bài viết thay vì text trơ.
    version: 20261008001,
    name: 'add_threads_ad_referral',
    up: (db) => {
      for (const col of ['ad_post_link TEXT', 'ad_title TEXT', 'ad_photo_url TEXT']) {
        try {
          db.exec(`ALTER TABLE threads ADD COLUMN ${col};`);
        } catch (e) {
          console.log(`[DB] Migration v20261008001: threads.${col.split(' ')[0]} already exists, skipped.`);
        }
      }
      console.log('[DB] Migration v20261008001: Added threads.ad_post_link/ad_title/ad_photo_url.');
    }
  },
  {
    // 2026-10-12: Auto Reply đa từ khóa. schema.sql (chạy trước migration) đã
    // tạo auto_reply_keywords/auto_reply_fired trên mọi DB — migration chỉ
    // chuyển trigger_keyword cũ của từng quy tắc hiện có sang bảng con.
    version: 20261012001,
    name: 'auto_reply_multi_keyword_backfill',
    up: (db) => {
      db.exec(`
        INSERT OR IGNORE INTO auto_reply_keywords (auto_reply_id, keyword, is_active)
        SELECT id, TRIM(trigger_keyword), 1
        FROM auto_replies
        WHERE trigger_keyword IS NOT NULL AND TRIM(trigger_keyword) != ''
      `);
      console.log('[DB] Migration v20261012001: Backfilled auto_reply_keywords from legacy trigger_keyword.');
    }
  },
  {
    // 2026-10-14: Chiến dịch Page hybrid — phân biệt tin gửi qua Graph API
    // ('graph') hay qua DOM Business Suite ('dom') để báo cáo đúng kênh gửi.
    version: 20261014001,
    name: 'add_messages_delivery_channel',
    up: (db) => {
      try {
        db.exec("ALTER TABLE messages ADD COLUMN delivery_channel TEXT NOT NULL DEFAULT 'graph';");
      } catch (e) {
        console.log(`[DB] Migration v20261014001: messages.delivery_channel already exists, skipped.`);
      }
      console.log('[DB] Migration v20261014001: Added messages.delivery_channel (graph|dom).');
    }
  },
  {
    // Extension Page từng phịa contacts.profile_url = profile.php?id=<thread id>
    // khi không scrape được link thật; thread id Page (selected_item_id/PSID)
    // không phải UID toàn cục -> link chết trang trắng. Xoá link phịa (uid
    // trong URL trùng thread id / external id), giữ link thật đã scrape.
    version: 20261019001,
    name: 'purge_fabricated_page_profile_urls',
    up: (db) => {
      const rows = db.prepare(`
        SELECT c.thread_id AS thread_id, c.profile_url AS profile_url,
               t.id AS t_id, t.external_thread_id AS t_ext
        FROM contacts c
        JOIN threads t ON t.id = c.thread_id
        WHERE c.profile_url LIKE '%profile.php?id=%'
      `).all();
      const update = db.prepare('UPDATE contacts SET profile_url = NULL WHERE thread_id = ?');
      let purged = 0;
      for (const row of rows) {
        const match = String(row.profile_url || '').match(/profile\.php\?id=(\d+)/);
        if (!match) continue;
        const uid = match[1];
        const idCandidates = [row.t_id, row.t_ext]
          .filter(Boolean)
          .flatMap((v) => String(v).split(':'))
          .map((v) => v.trim())
          .filter(Boolean);
        if (idCandidates.includes(uid)) {
          update.run(row.thread_id);
          purged += 1;
        }
      }
      console.log(`[DB] Migration v20261019001: Purged ${purged} fabricated page profile_url(s).`);
    }
  },
  {
    version: 20261011001,
    name: 'add_messages_sender_name_and_member_avatars',
    up: (db) => {
      try {
        db.exec('ALTER TABLE messages ADD COLUMN sender_name TEXT;');
      } catch (e) {
        console.log('[DB] Migration v20261011001: messages.sender_name already exists, skipped.');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS message_sender_avatars (
          thread_id TEXT NOT NULL,
          sender_name TEXT NOT NULL,
          avatar_url TEXT,
          updated_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (thread_id, sender_name)
        );
      `);
      console.log('[DB] Migration v20261011001: Added messages.sender_name + message_sender_avatars.');
    }
  },
  {
    // 2026-10-13: khách bình luận bài viết (quét qua API Viet Seeding) —
    // lead nhận tin nhắn chờ đầu tiên qua queue personal Messenger, theo dõi
    // trạng thái chờ gửi / đã gửi / khách đã trả lời.
    version: 20261013001,
    name: 'add_comment_leads',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS comment_leads (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          post_url TEXT NOT NULL,
          author_uid TEXT NOT NULL,
          author_name TEXT,
          author_profile_url TEXT,
          account_id TEXT,
          thread_id TEXT,
          queue_id TEXT,
          status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','queued','sent','failed','replied')),
          message_content TEXT,
          error TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          queued_at DATETIME,
          sent_at DATETIME,
          replied_at DATETIME,
          UNIQUE(post_url, author_uid)
        );
        CREATE INDEX IF NOT EXISTS idx_comment_leads_status ON comment_leads(status);
        CREATE INDEX IF NOT EXISTS idx_comment_leads_thread ON comment_leads(thread_id);
      `);
      console.log('[DB] Migration v20261013001: Added comment_leads.');
    }
  },
  {
    // 2026-10-13: ghim CỐ ĐỊNH vị trí — nhóm ghim xếp theo thời điểm ghim
    // (pinned_at DESC) thay vì theo tin nhắn mới, nên hội thoại ghim không
    // trôi xuống khi activity thay đổi; chỉ tụt xuống nhóm thường khi bỏ ghim.
    // %f cho precision millisecond để ghim hàng loạt (enqueue nhiều lead cùng
    // lúc) vẫn có thứ tự ổn định, không rơi vào tie-break theo activity.
    version: 20261013002,
    name: 'add_threads_pinned_at',
    up: (db) => {
      try {
        db.exec('ALTER TABLE threads ADD COLUMN pinned_at TEXT;');
      } catch (e) {
        console.log('[DB] Migration v20261013002: threads.pinned_at already exists, skipped.');
      }
      // Backfill: giữ nguyên thứ tự hiện tại của nhóm ghim (activity mới nhất
      // đứng trước) bằng cách cấp pinned_at cách nhau 1ms giảm dần.
      const pinnedRows = db.prepare(`
        SELECT t.id FROM threads t
        LEFT JOIN (
          SELECT thread_id, MAX(timestamp_ms) AS max_ts
          FROM messages WHERE timestamp_ms > 0 GROUP BY thread_id
        ) lm ON lm.thread_id = t.id
        WHERE COALESCE(t.pinned, 0) = 1
        ORDER BY
          CASE WHEN COALESCE(t.is_unread, 0) = 1 OR COALESCE(t.unread_manual, 0) = 1 THEN 0 ELSE 1 END ASC,
          COALESCE(NULLIF(lm.max_ts, 0), CAST(strftime('%s', t.last_activity) AS INTEGER) * 1000) DESC,
          t.id DESC
      `).all();
      const now = Date.now();
      const fmt = (ms) => new Date(ms).toISOString().slice(0, 23).replace('T', ' ');
      for (let i = 0; i < pinnedRows.length; i += 1) {
        db.prepare('UPDATE threads SET pinned_at = ? WHERE id = ?').run(fmt(now - i), pinnedRows[i].id);
      }
      console.log(`[DB] Migration v20261013002: Added threads.pinned_at + backfilled ${pinnedRows.length} pinned thread(s).`);
    }
  },
  {
    // 2026-10-14: hội thoại comment-lead chỉ được nằm trong danh sách chính
    // SAU khi tin gửi THÀNH CÔNG (markQueueSent đẩy INBOX + ghim). Dọn dữ liệu
    // cũ: lead 'queued' -> thread hạ về tab "Tin nhắn chờ" (folder
    // MESSAGE_REQUEST_*), lead 'failed' -> xóa thread nếu chưa có tin incoming
    // nào (khách từng nhắn thật thì giữ nguyên hội thoại).
    version: 20261014003,
    name: 'comment_lead_thread_after_send_only',
    // Chủ ý xóa thread lead lỗi (chưa từng có hội thoại thật) — không được
    // để guard "reduced persisted row counts" chặn startup.
    allowsRowCountReduction: true,
    up: (db) => {
      const leads = db.prepare(`
        SELECT id, thread_id, status, queue_id FROM comment_leads
        WHERE status IN ('failed', 'queued') AND thread_id IS NOT NULL
      `).all();
      let demoted = 0;
      let removed = 0;
      for (const lead of leads) {
        const tid = String(lead.thread_id);
        const incoming = db.prepare('SELECT 1 FROM messages WHERE thread_id = ? AND is_outgoing = 0 LIMIT 1').get(tid);
        if (incoming) {
          db.prepare('UPDATE comment_leads SET thread_id = NULL WHERE id = ? AND status = \'failed\'').run(lead.id);
          continue;
        }
        if (lead.status === 'queued') {
          db.prepare("UPDATE threads SET inbox_folder = 'MESSAGE_REQUEST_POSSIBLE', pinned = 0, pinned_at = NULL WHERE id = ?").run(tid);
          db.prepare('UPDATE comment_leads SET thread_id = NULL WHERE id = ?').run(lead.id);
          demoted += 1;
          continue;
        }
        // failed: dọn thread chưa từng có hội thoại thật
        if (lead.queue_id) {
          db.prepare("DELETE FROM messages WHERE thread_id = ? AND client_message_id = ? AND delivery_status = 'pending'").run(tid, `queue_${lead.queue_id}`);
        }
        const remaining = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?').get(tid);
        if (Number(remaining?.n) > 0) {
          db.prepare('UPDATE comment_leads SET thread_id = NULL WHERE id = ?').run(lead.id);
          continue;
        }
        db.prepare('DELETE FROM contacts WHERE thread_id = ?').run(tid);
        db.prepare('DELETE FROM threads WHERE id = ?').run(tid);
        db.prepare('UPDATE comment_leads SET thread_id = NULL WHERE id = ?').run(lead.id);
        removed += 1;
      }
      console.log(`[DB] Migration v20261014001: hội thoại lead chỉ hiện sau khi gửi — ${demoted} lead chờ về tab Tin nhắn chờ, ${removed} thread lead lỗi bị dọn.`);
    }
  },
  {
    // 2026-10-14 (lần 2): lead gửi LỖI DỨT ĐIỂM bị XÓA khỏi comment_leads
    // (markQueueFailed) thay vì giữ trạng thái 'failed' — user: "nếu lỗi thì
    // tự xóa đi không để ở danh sách". Quét lại bài sẽ trả lead về 'new'.
    // Lỗi môi trường (EXTENSION_NOT_CONNECTED / EXTENSION_DISPATCH_FAILED)
    // vẫn giữ lead 'queued' để gửi lại khi Chrome kết nối.
    version: 20261014002,
    name: 'delete_failed_comment_leads',
    // Xóa thread rỗng của lead lỗi → số row giảm chủ ý, không được để guard chặn startup.
    allowsRowCountReduction: true,
    up: (db) => {
      const stale = db.prepare("SELECT id, thread_id, queue_id FROM comment_leads WHERE status = 'failed'").all();
      let removedThreads = 0;
      for (const lead of stale) {
        if (lead.thread_id) {
          const tid = String(lead.thread_id);
          const incoming = db.prepare('SELECT 1 FROM messages WHERE thread_id = ? AND is_outgoing = 0 LIMIT 1').get(tid);
          if (!incoming) {
            if (lead.queue_id) {
              db.prepare("DELETE FROM messages WHERE thread_id = ? AND client_message_id = ? AND delivery_status = 'pending'").run(tid, `queue_${lead.queue_id}`);
            }
            const remaining = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE thread_id = ?').get(tid);
            if (Number(remaining?.n) === 0) {
              db.prepare('DELETE FROM contacts WHERE thread_id = ?').run(tid);
              db.prepare('DELETE FROM threads WHERE id = ?').run(tid);
              removedThreads += 1;
            }
          }
        }
      }
      const gone = db.prepare("DELETE FROM comment_leads WHERE status = 'failed'").run().changes;
      console.log(`[DB] Migration v20261014002: xóa ${gone} lead gửi lỗi (kèm ${removedThreads} hội thoại rỗng) — lỗi thì tự khỏi danh sách.`);
    }
  },
  {
    // 2026-10-15: đồng bộ tin nhắn TRẢ LỜI — cột messages.reply_to_text giữ
    // nội dung khối quote ("Tin nhắn gốc: X") để CRM render như Messenger.
    // Kèm heal thread Hai Anh (61590887756824): xóa row ma trùng do
    // bubble_idx trôi (jGrG__bubble_2/__bubble_3) và xếp lại 4 tin catch-up
    // bị chèn sai vị trí (thế là/lộn/1 năm/Nói chung) theo đúng thứ tự đọc
    // từ DOM Facebook (CDP peek 2026-10-15) + trả timestamp về phút thật.
    version: 20261015001,
    name: 'messages_reply_to_text_heal_hai_anh',
    allowsRowCountReduction: true,
    up: (db) => {
      try { db.exec('ALTER TABLE messages ADD COLUMN reply_to_text TEXT;'); } catch (e) { }
      const THREAD = '61590887756824';
      const rows = db.prepare('SELECT id, fb_message_id, content, is_outgoing, rowid AS rid FROM messages WHERE thread_id = ?').all(THREAD);
      const byKey = new Map();
      const ghostIds = [];
      for (const r of rows) {
        const base = String(r.fb_message_id || '').replace(/__bubble_\d+$/, '');
        const key = `${base}|${String(r.content || '').trim()}|${r.is_outgoing ? 1 : 0}`;
        const kept = byKey.get(key);
        if (!kept) { byKey.set(key, r); continue; }
        const drop = r.rid > kept.rid ? r : kept;
        byKey.set(key, drop === r ? kept : r);
        ghostIds.push(drop.id);
      }
      let ghosts = 0;
      for (const gid of ghostIds) {
        db.prepare('DELETE FROM messages WHERE id = ?').run(gid);
        ghosts += 1;
      }
      const targetOrder = [
        'mid.$cAABi8CdLrnGnbqZ_gGhPWEykO-MS',
        'mid.$cAABi8CdLrnGnbqaXYGhPWFN2TEWe',
        'mid.$cAABi8CdLrnGnbqa5RWhPWFvt9eQn',
        'mid.$cAABi8CdLrnGnbqbLPmhPWF84NAry__bubble_2',
        'mid.$cAABi8CdLrnGnbqbfrGhPWGSeS2H1',
        'mid.$cAABi8CdLrnGnbqbqV2hPWGdfzhcR',
        'mid.$cAABi8CdLrnGnbqcgO2hPWHWxAD1S',
        'mid.$cAABi8CdLrnGnbqc4fWhPWHu_sqgE',
        'mid.$cAABi8CdLrnGnbqf8g2hPWKzAy6As',
        'mid.$cAABi8CdLrnGnbqgUrGhPWLLN5nMf',
        'mid.$cAABi8CdLrnGnbqhCK2hPWL4pbdDh',
        'mid.$cAABi8CdLrnGnbqhOyWhPWMFSAiWY',
        'mid.$cAABi8CdLrnGnbqhYsWhPWMPK1icn',
        'mid.$cAABi8CdLrnGnbqh-OWhPWMxHs6T5',
        'mid.$cAABi8CdLrnGnbqjGrGhPWN5pizZX__bubble_3',
        'mid.$cAABi8CdLrnGnbqtVBGhPWYOQBh3D',
        'mid.$cAABi8CdLrnGnbqxHYGhPWcBBNH2f'
      ];
      const tsFixes = {
        'mid.$cAABi8CdLrnGnbqbLPmhPWF84NAry__bubble_2': '2026-10-15T02:26:00.000Z',
        'mid.$cAABi8CdLrnGnbqbfrGhPWGSeS2H1': '2026-10-15T02:26:00.001Z',
        'mid.$cAABi8CdLrnGnbqbqV2hPWGdfzhcR': '2026-10-15T02:26:00.002Z',
        'mid.$cAABi8CdLrnGnbqf8g2hPWKzAy6As': '2026-10-15T02:27:00.000Z',
        'mid.$cAABi8CdLrnGnbqgUrGhPWLLN5nMf': '2026-10-15T02:27:00.001Z',
        'mid.$cAABi8CdLrnGnbqhCK2hPWL4pbdDh': '2026-10-15T02:27:00.002Z',
        'mid.$cAABi8CdLrnGnbqhOyWhPWMFSAiWY': '2026-10-15T02:27:00.003Z',
        'mid.$cAABi8CdLrnGnbqhYsWhPWMPK1icn': '2026-10-15T02:27:00.004Z',
        'mid.$cAABi8CdLrnGnbqh-OWhPWMxHs6T5': '2026-10-15T02:27:00.005Z'
      };
      let resequenced = 0;
      if (targetOrder.length) {
        const first = db.prepare('SELECT sequence_order FROM messages WHERE thread_id = ? AND fb_message_id = ?').get(THREAD, targetOrder[0]);
        const startSeq = Number(first?.sequence_order);
        if (Number.isFinite(startSeq) && startSeq > 0) {
          for (let i = 0; i < targetOrder.length; i++) {
            const fix = tsFixes[targetOrder[i]];
            const ts = fix ? Date.parse(fix) : null;
            db.prepare('UPDATE messages SET sequence_order = ?, timestamp_ms = COALESCE(?, timestamp_ms), created_at = COALESCE(?, created_at) WHERE thread_id = ? AND fb_message_id = ?')
              .run(startSeq + i, ts, ts ? new Date(ts).toISOString() : null, THREAD, targetOrder[i]);
            resequenced += 1;
          }
        }
      }
      console.log(`[DB] Migration v20261015001: thêm reply_to_text, xóa ${ghosts} tin ma trùng, xếp lại ${resequenced} tin thread Hai Anh theo thứ tự thật.`);
    }
  },
  {
    // 2026-10-15: header reply "X đã trả lời Y" có pass hydration render bằng
    // div thay vì h3 -> extractor cũ nhặt thành tin thật (kèm mid gốc, không
    // __bubble) và CRM hiện 2 bubble song song: header ghost + tin reply thật
    // (có quote). Extractor đã chặn header; migration này dọn các row ghost đã
    // lưu. Chỉ đụng row do extension ingest (mid.$ / @msgr); row Graph watcher
    // (m_...) như "X đã trả lời về một bài viết" là event page inbox, giữ.
    version: 20261015002,
    name: 'delete_reply_header_ghost_rows',
    allowsRowCountReduction: true,
    up: (db) => {
      const HEADER_RE = /^[^?！?\n]{1,48}\s(?:đã trả lời|replied to)\s(?!(?:.*\s)?(?:chưa|rồi|xong|sao|đâu|gì|à|hả|nhỉ|nha|nhé|thôi|luôn|vậy|đấy|đó|ạ|nhá|rùi|nè|được|yet|already|right|now|ok|okay)\s*[?！?.!…]*$)[^?！?\n]{1,60}$/iu;
      const rows = db.prepare(`
        SELECT id, content, fb_message_id FROM messages
        WHERE content LIKE '% đã trả lời %' OR content LIKE '% replied to %'
      `).all();
      let removed = 0;
      for (const r of rows) {
        const mid = String(r.fb_message_id || '');
        if (!/^mid\.\$/.test(mid) && !/@msgr\./.test(mid)) continue;
        const text = String(r.content || '').trim();
        if (/quảng cáo|replied to (?:an |your )?ad/i.test(text)) continue;
        if (/bài viết|story/i.test(text)) continue;
        if (!HEADER_RE.test(text)) continue;
        db.prepare('DELETE FROM messages WHERE id = ?').run(r.id);
        removed += 1;
      }
      console.log(`[DB] Migration v20261015002: xóa ${removed} row header reply ghost ("X đã trả lời Y").`);
    }
  },
  {
    // 2026-10-15: quote reply cần TÊN người bị trả lời + neo click-lướt tới
    // tin gốc trong CRM. reply_to_id = messages.id của tin gốc (khớp theo nội
    // dung reply_to_text trong cùng thread, ưu tiên tin đứng TRƯỚC theo thời
    // gian); reply_to_sender_name giải lúc lưu: outgoing -> "Bạn", incoming ->
    // sender_name (nhóm) / contact_name (1-1). Row cũ được backfill ở heal.
    version: 20261015003,
    name: 'messages_reply_to_target_columns',
    up: (db) => {
      try { db.exec('ALTER TABLE messages ADD COLUMN reply_to_id INTEGER;'); } catch (e) { }
      try { db.exec('ALTER TABLE messages ADD COLUMN reply_to_sender_name TEXT;'); } catch (e) { }
      console.log('[DB] Migration v20261015003: thêm reply_to_id + reply_to_sender_name.');
    }
  },
  {
    // 2026-10-15: mention nhóm đầy đủ — extension quét panel "Thành viên trong
    // đoạn chat" của Messenger rồi đẩy list member thật về server; composer @
    // dùng list này thay vì chỉ dựng từ tên người đã nhắn tin trong thread.
    version: 20261015004,
    name: 'add_group_members_table',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS group_members (
          thread_id TEXT NOT NULL,
          name TEXT NOT NULL,
          avatar_url TEXT,
          updated_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (thread_id, name)
        );
      `);
      console.log('[DB] Migration v20261015004: thêm bảng group_members.');
    }
  },
  {
    // 2026-11-24: tự động đổi trạng thái sang "Đã xin SĐT" khi bắt được SĐT
    // khách hàng (chỉ tiến lên từ Chưa đặt / Mới / Chưa xử lý, không hạ cấp
    // khách đã xử lý). Seed trạng thái "Đã xin SĐT", bật sẵn rule toàn cục nếu
    // chưa cấu hình, và backfill an toàn cho các contact cũ đã có SĐT.
    version: 20261124001,
    name: 'default_phone_captured_status_da_xin_sdt',
    up: (db) => {
      let targetStatus = db.prepare(`
        SELECT id FROM lead_statuses
        WHERE LOWER(TRIM(name)) = LOWER('Đã xin SĐT')
        LIMIT 1
      `).get();
      if (!targetStatus) {
        const inserted = db.prepare(`
          INSERT INTO lead_statuses (name, color)
          VALUES ('Đã xin SĐT', '#16A34A')
        `).run();
        targetStatus = { id: Number(inserted.lastInsertRowid) };
      }
      const targetStatusId = Number(targetStatus.id);

      const currentSetting = db.prepare(`
        SELECT is_enabled, status_id FROM phone_capture_automation_settings WHERE id = 1
      `).get();
      if (!currentSetting || (Number(currentSetting.is_enabled) === 0 && currentSetting.status_id == null)) {
        db.prepare(`
          INSERT INTO phone_capture_automation_settings (id, is_enabled, status_id, updated_at)
          VALUES (1, 1, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(id) DO UPDATE SET
            is_enabled = 1,
            status_id = excluded.status_id,
            updated_at = CURRENT_TIMESTAMP
        `).run(targetStatusId);
      }

      const backfilled = db.prepare(`
        UPDATE contacts
        SET status_id = ?
        WHERE phone IS NOT NULL
          AND TRIM(phone) != ''
          AND (
            status_id IS NULL
            OR status_id IN (
              SELECT id FROM lead_statuses
              WHERE LOWER(TRIM(name)) IN ('mới', 'chưa xử lý', 'chưa đặt')
            )
          )
      `).run(targetStatusId).changes;

      console.log(`[DB] Migration v20261124001: Seeded "Đã xin SĐT" (id=${targetStatusId}), enabled default phone automation, backfilled ${backfilled} contact(s).`);
    }
  }
];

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
