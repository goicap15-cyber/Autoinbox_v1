class AccountService {
  static initialSyncSettingKey(accountId) {
    return `personal_initial_sync_done:${String(accountId || '').trim()}`;
  }

  static ensureSystemSettingsTable(database) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS system_settings (
        key TEXT PRIMARY KEY,
        value TEXT
      )
    `);
  }

  static markInitialPersonalSyncCompleted(accountId, database) {
    const normalizedId = String(accountId || '').trim();
    if (!normalizedId || !database) return false;
    this.ensureSystemSettingsTable(database);
    database.prepare(`
      INSERT INTO system_settings (key, value)
      VALUES (?, '1')
      ON CONFLICT(key) DO UPDATE SET value = '1'
    `).run(this.initialSyncSettingKey(normalizedId));
    return true;
  }

  static clearInitialPersonalSyncState(accountId, database) {
    const normalizedId = String(accountId || '').trim();
    if (!normalizedId || !database) return false;
    this.ensureSystemSettingsTable(database);
    database.prepare('DELETE FROM system_settings WHERE key = ?').run(this.initialSyncSettingKey(normalizedId));
    return true;
  }

  static hasCompletedInitialPersonalSync(accountId, database) {
    const normalizedId = String(accountId || '').trim();
    if (!normalizedId || !database) return false;
    this.ensureSystemSettingsTable(database);
    const row = database.prepare('SELECT value FROM system_settings WHERE key = ?').get(this.initialSyncSettingKey(normalizedId));
    if (row && String(row.value) === '1') return true;
    const hasPersonalThreads = database.prepare(`
      SELECT 1 FROM threads
      WHERE account_id = ?
        AND (source_id IS NULL OR source_id LIKE 'src_personal_%')
      LIMIT 1
    `).get(normalizedId);
    if (hasPersonalThreads) {
      this.markInitialPersonalSyncCompleted(normalizedId, database);
      return true;
    }
    return false;
  }

  static hasTable(database, tableName) {
    try {
      return Boolean(
        database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(String(tableName))
      );
    } catch (_) {
      return false;
    }
  }

  static removeAccount(accountId, database) {
    const normalizedId = String(accountId || '').trim();
    if (!normalizedId) {
      const error = new Error('Thiếu ID tài khoản');
      error.code = 'ACCOUNT_ID_REQUIRED';
      throw error;
    }

    const account = database.prepare(
      'SELECT id, name, profile_dir FROM accounts WHERE id = ?'
    ).get(normalizedId);
    if (!account) return null;

    const hasSystemSettings = AccountService.hasTable(database, 'system_settings');
    const hasPageApiConfig = AccountService.hasTable(database, 'page_api_config');
    const hasPageGraphTokens = AccountService.hasTable(database, 'page_graph_tokens');
    const hasCommentLeads = AccountService.hasTable(database, 'comment_leads');
    const hasSenderAvatars = AccountService.hasTable(database, 'message_sender_avatars');
    const hasMessageQueue = AccountService.hasTable(database, 'message_queue');

    const remove = database.transaction(() => {
      database.prepare(`
        INSERT INTO removed_accounts (account_id, removed_at)
        VALUES (?, CURRENT_TIMESTAMP)
        ON CONFLICT(account_id) DO UPDATE SET removed_at = CURRENT_TIMESTAMP
      `).run(normalizedId);

      const personalSourceId = `src_personal_${normalizedId}`;
      const pageSources = database.prepare(`
        SELECT id, external_id
        FROM inbox_sources
        WHERE source_type = 'page_messenger' AND owner_account_id = ?
      `).all(normalizedId);
      const removedPageSourceIds = pageSources.map((s) => String(s.id));

      // Phone-capture actions point to captures without ON DELETE CASCADE.
      // Remove action rows for BOTH personal threads and Fanpage threads owned
      // by this account before deleting those threads.
      const phoneActions = database.prepare(`
        DELETE FROM campaign_phone_capture_actions
        WHERE phone_capture_id IN (
          SELECT capture.id
          FROM contact_phone_captures capture
          JOIN threads thread ON thread.id = capture.thread_id
          WHERE thread.account_id = ?
             OR thread.source_id = ?
             OR thread.source_id IN (
               SELECT s.id FROM inbox_sources s WHERE s.owner_account_id = ?
             )
        )
      `).run(normalizedId, personalSourceId, normalizedId).changes;

      // Campaign rows are historical snapshots and intentionally outlive a
      // removed account. Only prevent unsent recipients from being dispatched.
      const cancelledRecipients = database.prepare(`
        UPDATE campaign_recipients
        SET status = 'cancelled',
            last_error_code = 'ACCOUNT_REMOVED',
            last_error = 'Tài khoản Facebook đã bị xóa khỏi CRM',
            updated_at = CURRENT_TIMESTAMP
        WHERE account_id = ? AND status IN ('pending', 'processing')
      `).run(normalizedId).changes;

      // Break circular reference message_queue.outbound_attempt_id -> outbound_attempts(id)
      // before cascading thread deletion through messages -> outbound_attempts.
      if (hasMessageQueue) {
        try {
          database.prepare(`
            UPDATE message_queue
            SET outbound_attempt_id = NULL
            WHERE account_id = ?
               OR thread_id IN (
                 SELECT t.id FROM threads t
                 WHERE t.account_id = ?
                    OR t.source_id = ?
                    OR t.source_id IN (SELECT s.id FROM inbox_sources s WHERE s.owner_account_id = ?)
               )
          `).run(normalizedId, normalizedId, personalSourceId, normalizedId);
          database.prepare('DELETE FROM message_queue WHERE account_id = ?').run(normalizedId);
        } catch (_) {}
      }

      // Completely delete all personal AND Fanpage conversations owned by this
      // removed Facebook account — never transfer them to another account and
      // never leave detached ownerless Page threads behind.
      const deletedThreads = database.prepare(`
        DELETE FROM threads
        WHERE account_id = ?
           OR source_id = ?
           OR source_id IN (
             SELECT id FROM inbox_sources WHERE owner_account_id = ?
           )
      `).run(normalizedId, personalSourceId, normalizedId).changes;

      database.prepare(`
        DELETE FROM inbox_sources
        WHERE owner_account_id = ?
           OR (source_type = 'personal_messenger' AND external_id = ?)
      `).run(normalizedId, normalizedId);

      // Belt-and-suspenders cleanup for child/auxiliary tables without FK cascade
      database.prepare('DELETE FROM messages WHERE thread_id NOT IN (SELECT id FROM threads)').run();
      database.prepare('DELETE FROM contacts WHERE thread_id NOT IN (SELECT id FROM threads)').run();
      if (hasSenderAvatars) {
        try {
          database.prepare('DELETE FROM message_sender_avatars WHERE thread_id NOT IN (SELECT id FROM threads)').run();
        } catch (_) {}
      }
      if (hasCommentLeads) {
        try {
          database.prepare(`
            DELETE FROM comment_leads
            WHERE account_id = ?
               OR (thread_id IS NOT NULL AND thread_id NOT IN (SELECT id FROM threads))
          `).run(normalizedId);
        } catch (_) {}
      }
      if (hasPageGraphTokens && pageSources.length > 0) {
        try {
          const delTokStmt = database.prepare(`
            DELETE FROM page_graph_tokens
            WHERE page_id = ?
              AND NOT EXISTS (
                SELECT 1 FROM inbox_sources s
                WHERE s.source_type = 'page_messenger' AND s.external_id = ?
              )
          `);
          for (const ps of pageSources) {
            const pid = String(ps.external_id || '');
            if (pid) delTokStmt.run(pid, pid);
          }
        } catch (_) {}
      }
      if (hasPageApiConfig) {
        try {
          database.prepare('DELETE FROM page_api_config WHERE key IN (?, ?, ?)').run(
            `account:${normalizedId}`,
            `fb_cookies:${normalizedId}`,
            `fb_cookie_meta:${normalizedId}`
          );
        } catch (_) {}
      }
      if (hasSystemSettings && removedPageSourceIds.length > 0) {
        try {
          const delSettingStmt = database.prepare('DELETE FROM system_settings WHERE key = ?');
          for (const sid of removedPageSourceIds) {
            delSettingStmt.run(`deep_page_lead_backfill_v1:${sid}`);
          }
        } catch (_) {}
      }

      AccountService.clearInitialPersonalSyncState(normalizedId, database);

      const deleted = database.prepare('DELETE FROM accounts WHERE id = ?').run(normalizedId).changes;
      return {
        deleted,
        deletedThreads,
        phoneActions,
        cancelledRecipients,
        removedPages: removedPageSourceIds.length,
        removedPageSourceIds,
        detachedPages: 0,
      };
    });

    return { account, ...remove() };
  }

  /**
   * Purges orphaned inbox_sources, threads, messages, contacts, and per-account
   * config keys whose owner Facebook account no longer exists in `accounts`,
   * while preserving 100% of data belonging to active/existing `accounts`.
   */
  static purgeOrphanedAccountData(database) {
    if (!database || !AccountService.hasTable(database, 'accounts')) {
      return { orphanSources: 0, orphanThreads: 0 };
    }
    const hasInboxSources = AccountService.hasTable(database, 'inbox_sources');
    const hasThreads = AccountService.hasTable(database, 'threads');
    const hasPhoneActions = AccountService.hasTable(database, 'campaign_phone_capture_actions');
    const hasPhoneCaptures = AccountService.hasTable(database, 'contact_phone_captures');
    const hasMessageQueue = AccountService.hasTable(database, 'message_queue');
    const hasPageApiConfig = AccountService.hasTable(database, 'page_api_config');
    const hasPageGraphTokens = AccountService.hasTable(database, 'page_graph_tokens');
    const hasCommentLeads = AccountService.hasTable(database, 'comment_leads');
    const hasSenderAvatars = AccountService.hasTable(database, 'message_sender_avatars');

    return database.transaction(() => {
      let orphanSources = 0;
      let orphanThreads = 0;

      if (hasInboxSources) {
        orphanSources = database.prepare(`
          DELETE FROM inbox_sources
          WHERE (
            source_type = 'page_messenger'
            AND (owner_account_id IS NULL OR owner_account_id NOT IN (SELECT id FROM accounts))
          )
          OR (
            source_type = 'personal_messenger'
            AND (external_id IS NULL OR external_id NOT IN (SELECT id FROM accounts))
          )
        `).run().changes;
      }

      if (hasThreads) {
        const orphanThreadWhere = hasInboxSources
          ? `(
               account_id IS NULL
               OR account_id NOT IN (SELECT id FROM accounts)
               OR (source_id IS NOT NULL AND source_id NOT IN (SELECT id FROM inbox_sources))
             )`
          : `(account_id IS NULL OR account_id NOT IN (SELECT id FROM accounts))`;

        if (hasPhoneActions && hasPhoneCaptures) {
          try {
            database.prepare(`
              DELETE FROM campaign_phone_capture_actions
              WHERE phone_capture_id IN (
                SELECT cpc.id
                FROM contact_phone_captures cpc
                JOIN threads t ON t.id = cpc.thread_id
                WHERE ${orphanThreadWhere.replace(/\baccount_id\b/g, 't.account_id').replace(/\bsource_id\b/g, 't.source_id')}
              )
            `).run();
          } catch (_) {}
        }

        if (hasMessageQueue) {
          try {
            database.prepare(`
              UPDATE message_queue
              SET outbound_attempt_id = NULL
              WHERE account_id NOT IN (SELECT id FROM accounts)
                 OR thread_id IN (SELECT id FROM threads WHERE ${orphanThreadWhere})
            `).run();
            database.prepare('DELETE FROM message_queue WHERE account_id NOT IN (SELECT id FROM accounts)').run();
          } catch (_) {}
        }

        orphanThreads = database.prepare(`DELETE FROM threads WHERE ${orphanThreadWhere}`).run().changes;

        if (AccountService.hasTable(database, 'messages')) {
          database.prepare('DELETE FROM messages WHERE thread_id NOT IN (SELECT id FROM threads)').run();
        }
        if (AccountService.hasTable(database, 'contacts')) {
          database.prepare('DELETE FROM contacts WHERE thread_id NOT IN (SELECT id FROM threads)').run();
        }
        if (hasSenderAvatars) {
          try {
            database.prepare('DELETE FROM message_sender_avatars WHERE thread_id NOT IN (SELECT id FROM threads)').run();
          } catch (_) {}
        }
      }

      if (hasCommentLeads) {
        try {
          database.prepare(`
            DELETE FROM comment_leads
            WHERE (account_id IS NOT NULL AND account_id NOT IN (SELECT id FROM accounts))
               OR (thread_id IS NOT NULL AND thread_id NOT IN (SELECT id FROM threads))
          `).run();
        } catch (_) {}
      }

      if (hasPageGraphTokens && hasInboxSources) {
        try {
          database.prepare(`
            DELETE FROM page_graph_tokens
            WHERE page_id NOT IN (
              SELECT external_id FROM inbox_sources WHERE source_type = 'page_messenger'
            )
          `).run();
        } catch (_) {}
      }

      if (hasPageApiConfig) {
        try {
          const cfgRows = database.prepare(`
            SELECT key FROM page_api_config
            WHERE key LIKE 'account:%'
               OR key LIKE 'fb_cookies:%'
               OR key LIKE 'fb_cookie_meta:%'
          `).all();
          const activeIds = new Set(
            database.prepare('SELECT id FROM accounts').all().map((r) => String(r.id))
          );
          const delCfgStmt = database.prepare('DELETE FROM page_api_config WHERE key = ?');
          for (const r of cfgRows) {
            const key = String(r.key || '');
            const idx = key.indexOf(':');
            if (idx <= 0) continue;
            const accId = key.slice(idx + 1);
            if (accId && !activeIds.has(accId)) {
              delCfgStmt.run(key);
            }
          }
        } catch (_) {}
      }

      if (orphanSources > 0 || orphanThreads > 0) {
        console.log(`[AccountCleanup] Đã dọn sạch ${orphanSources} nguồn Page/cá nhân mồ côi và ${orphanThreads} hội thoại cũ không thuộc tài khoản Facebook đang kết nối.`);
      }
      return { orphanSources, orphanThreads };
    })();
  }
}

module.exports = AccountService;
