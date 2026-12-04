const { ensureMessageDirectionStatus } = require('../messageDirectionMigration');

module.exports = [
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
  }
];
