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

    const remove = database.transaction(() => {
      database.prepare(`
        INSERT INTO removed_accounts (account_id, removed_at)
        VALUES (?, CURRENT_TIMESTAMP)
        ON CONFLICT(account_id) DO UPDATE SET removed_at = CURRENT_TIMESTAMP
      `).run(normalizedId);

      // Phone-capture actions point to captures without ON DELETE CASCADE.
      // Remove those action rows first so deleting account-owned threads can
      // cascade through their phone captures safely.
      const phoneActions = database.prepare(`
        DELETE FROM campaign_phone_capture_actions
        WHERE phone_capture_id IN (
          SELECT capture.id
          FROM contact_phone_captures capture
          JOIN threads thread ON thread.id = capture.thread_id
          WHERE thread.account_id = ?
        )
      `).run(normalizedId).changes;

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

      // Pages may still be useful through another owner. Detach or reassign them instead
      // of deleting them together with the personal Facebook account.
      // Reassign page threads to another active account if one exists,
      // so SQLite's ON DELETE CASCADE does not wipe page conversations.
      const otherAccount = database.prepare('SELECT id FROM accounts WHERE id != ? LIMIT 1').get(normalizedId);
      let detachedPages = 0;
      if (otherAccount?.id) {
        database.prepare(`
          UPDATE threads SET account_id = ?
          WHERE account_id = ? AND (source_id LIKE 'src_page_%' OR source_id IS NOT NULL)
        `).run(otherAccount.id, normalizedId);
        detachedPages = database.prepare(`
          UPDATE inbox_sources SET owner_account_id = ?
          WHERE owner_account_id = ? AND source_type = 'page_messenger'
        `).run(otherAccount.id, normalizedId).changes;
        // Tin cá nhân không có source vẫn xóa theo account (hành vi cũ — FK giờ
        // là SET NULL nên phải xóa tường minh, không thì thành thread mồ côi).
        database.prepare(
          'DELETE FROM threads WHERE account_id = ? AND source_id IS NULL'
        ).run(normalizedId);
      } else {
        detachedPages = database.prepare(`
          UPDATE inbox_sources SET owner_account_id = NULL
          WHERE owner_account_id = ? AND source_type = 'page_messenger'
        `).run(normalizedId).changes;
        // Account CUỐI CÙNG bị xóa: GIỮ hội thoại page bằng cách rời account (NULL)
        // thay vì để FK xóa sạch lịch sử khách — account đăng nhập lại hoặc page
        // được gắn chủ mới sẽ tự gắn lại threads này (báo lỗi 2026-10-07: đăng
        // xuất rồi đăng nhập lại là mất data page, phải bấm Lấy hội thoại).
        database.prepare(`
          UPDATE threads SET account_id = NULL
          WHERE account_id = ? AND source_id LIKE 'src_page_%'
        `).run(normalizedId);
        // Tin cá nhân vẫn xóa theo account (hành vi cũ — chỉ page là giữ lại).
        database.prepare(`
          DELETE FROM threads
          WHERE account_id = ? AND (source_id IS NULL OR source_id LIKE 'src_personal_%')
        `).run(normalizedId);
      }

      database.prepare(`
        DELETE FROM inbox_sources
        WHERE source_type = 'personal_messenger' AND external_id = ?
      `).run(normalizedId);

      AccountService.clearInitialPersonalSyncState(normalizedId, database);

      const deleted = database.prepare('DELETE FROM accounts WHERE id = ?').run(normalizedId).changes;
      return { deleted, phoneActions, cancelledRecipients, detachedPages };
    });

    return { account, ...remove() };
  }
}

module.exports = AccountService;
