module.exports = [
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
  },
  {
    version: 20261203001,
    name: 'auto_reply_smart_rules_and_schedule',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(auto_replies)').all().map((c) => c.name);
      const addIfMissing = (col, ddl) => {
        if (!cols.includes(col)) db.exec(`ALTER TABLE auto_replies ADD COLUMN ${ddl}`);
      };
      addIfMissing('match_mode', "match_mode TEXT DEFAULT 'word'");
      addIfMissing('accent_insensitive', 'accent_insensitive INTEGER DEFAULT 1');
      addIfMissing('cooldown_hours', 'cooldown_hours INTEGER DEFAULT 0');
      addIfMissing('delay_seconds', 'delay_seconds INTEGER DEFAULT 0');
      addIfMissing('active_from', 'active_from TEXT DEFAULT NULL');
      addIfMissing('active_to', 'active_to TEXT DEFAULT NULL');
      const firedCols = db.prepare('PRAGMA table_info(auto_reply_fired)').all().map((c) => c.name);
      if (!firedCols.includes('fired_at')) {
        db.exec('ALTER TABLE auto_reply_fired ADD COLUMN fired_at DATETIME DEFAULT CURRENT_TIMESTAMP');
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_auto_reply_fired_pair ON auto_reply_fired(auto_reply_id, thread_id)');
      console.log('[DB] Migration v20261203001: Added smart auto_replies columns (match_mode, accent_insensitive, cooldown_hours, delay_seconds, active_from, active_to).');
    }
  },
  {
    version: 20261204001,
    name: 'account_auto_relogin_credentials',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name);
      const addIfMissing = (col, ddl) => {
        if (!cols.includes(col)) db.exec(`ALTER TABLE accounts ADD COLUMN ${ddl}`);
      };
      addIfMissing('fb_login_id', 'fb_login_id TEXT DEFAULT NULL');
      addIfMissing('fb_password_encrypted', 'fb_password_encrypted TEXT DEFAULT NULL');
      addIfMissing('fb_2fa_secret_encrypted', 'fb_2fa_secret_encrypted TEXT DEFAULT NULL');
      console.log('[DB] Migration v20261204001: Added encrypted auto-relogin credential columns to accounts.');
    }
  },
  {
    version: 20261205001,
    name: 'seed_four_default_lead_tags',
    up: (db) => {
      const defaults = [
        ['Tiềm năng', '#22C55E', '#FFFFFF'],
        ['Quan tâm', '#F59E0B', '#FFFFFF'],
        ['Cần tư vấn', '#3B82F6', '#FFFFFF'],
        ['Đã chốt', '#8B5CF6', '#FFFFFF']
      ];
      const ins = db.prepare('INSERT OR IGNORE INTO lead_tags (name, color, text_color) VALUES (?, ?, ?)');
      for (const [name, color, textColor] of defaults) {
        ins.run(name, color, textColor);
      }
      console.log('[DB] Migration v20261205001: Ensured 4 default lead tags (Tiềm năng, Quan tâm, Cần tư vấn, Đã chốt).');
    }
  },
  {
    // 2026-12-10: Vá xung đột version 20261014001 (DB cũ đã ghi nhận
    // 'comment_lead_thread_after_send_only' ở version 20261014001 nên bỏ qua
    // 'add_messages_delivery_channel', gây lỗi "no such column: dm.delivery_channel"
    // khi tạo snapshot chiến dịch hoặc đọc chi tiết chiến dịch).
    version: 20261210001,
    name: 'ensure_messages_delivery_channel_column',
    up: (db) => {
      const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
      if (!cols.includes('delivery_channel')) {
        db.exec("ALTER TABLE messages ADD COLUMN delivery_channel TEXT NOT NULL DEFAULT 'graph';");
        console.log('[DB] Migration v20261210001: Added missing messages.delivery_channel column.');
      } else {
        console.log('[DB] Migration v20261210001: messages.delivery_channel already present.');
      }
    }
  },
  {
    // 2026-12-12: Xóa toàn bộ cache message_sender_avatars cũ (có thể đã lưu
    // nhầm emoji/sticker trước bản v1.0.101) để app đồng bộ lại đúng avatar
    // thật của từng người gửi khi mở hội thoại.
    version: 20261212001,
    name: 'purge_poisoned_sender_avatars',
    up: (db) => {
      try {
        const res = db.prepare('DELETE FROM message_sender_avatars').run();
        console.log(`[DB] Migration v20261212001: Purged ${res.changes || 0} cached message_sender_avatars rows for clean resync.`);
      } catch (e) {
        console.log('[DB] Migration v20261212001: message_sender_avatars cleanup skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-13: Tự động dọn các bản ghi trùng do multi-account ::threadId
    // (_media vs base::threadId và __bubble_N vs base::threadId cùng nội dung)
    // để người dùng cập nhật là sạch ngay mà không cần xóa tài khoản FB.
    version: 20261213001,
    name: 'heal_scoped_duplicates_and_resync_threads',
    up: (db) => {
      try {
        let collapsedMedia = 0;
        const mediaCompanions = db.prepare(`
          SELECT id, thread_id, fb_message_id, media_type, media_url, local_media_path
          FROM messages
          WHERE (fb_message_id LIKE '%_media' OR fb_message_id LIKE '%_media::%')
            AND client_message_id IS NULL AND attachment_id IS NULL AND latest_attempt_id IS NULL
        `).all();
        for (const m of mediaCompanions) {
          const cleanId = String(m.fb_message_id || '').replace(/::[^:]+(?::[^:]+)?$/, '');
          if (!cleanId.endsWith('_media')) continue;
          const baseId = cleanId.slice(0, -'_media'.length);
          const parent = db.prepare(`
            SELECT id, media_type, media_url, local_media_path FROM messages
            WHERE thread_id = ? AND fb_message_id IN (?, ?)
            LIMIT 1
          `).get(m.thread_id, baseId, `${baseId}::${m.thread_id}`);
          if (parent && Number(parent.id) !== Number(m.id)) {
            db.prepare(`
              UPDATE messages SET
                media_type = COALESCE(NULLIF(media_type, 'text'), ?),
                media_url = COALESCE(media_url, ?),
                local_media_path = COALESCE(local_media_path, ?)
              WHERE id = ?
            `).run(m.media_type || null, m.media_url || null, m.local_media_path || null, parent.id);
            db.prepare('DELETE FROM messages WHERE id = ?').run(m.id);
            collapsedMedia++;
          }
        }

        let collapsedBubbles = 0;
        const bubbleRows = db.prepare(`
          SELECT id, thread_id, fb_message_id, content
          FROM messages
          WHERE fb_message_id LIKE 'mid.$%__bubble_%'
            AND (media_type IS NULL OR media_type = 'text')
        `).all();
        for (const b of bubbleRows) {
          const cleanId = String(b.fb_message_id || '').replace(/::[^:]+(?::[^:]+)?$/, '');
          const baseId = cleanId.replace(/__bubble_\d+$/, '');
          if (!baseId || baseId === cleanId) continue;
          const baseRow = db.prepare(`
            SELECT id, content FROM messages
            WHERE thread_id = ? AND fb_message_id IN (?, ?)
            LIMIT 1
          `).get(b.thread_id, baseId, `${baseId}::${b.thread_id}`);
          if (baseRow && Number(baseRow.id) !== Number(b.id)
            && String(baseRow.content || '').trim() === String(b.content || '').trim()) {
            db.prepare('DELETE FROM messages WHERE id = ?').run(b.id);
            collapsedBubbles++;
          }
        }
        console.log(`[DB] Migration v20261213001: Collapsed ${collapsedMedia} media companions and ${collapsedBubbles} duplicate bubble rows.`);
      } catch (e) {
        console.log('[DB] Migration v20261213001 skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-13: Dọn sạch các bản ghi _media_N và __bubble_N::threadId còn sót
    // (như mid.$...__bubble_1::threadId trùng nội dung với mid.$... gốc).
    version: 20261213002,
    name: 'heal_scoped_bubble_and_media_n_duplicates',
    up: (db) => {
      try {
        let collapsed = 0;
        const bubbleRows = db.prepare(`
          SELECT id, thread_id, fb_message_id, content
          FROM messages
          WHERE fb_message_id LIKE 'mid.$%__bubble_%'
            AND (media_type IS NULL OR media_type = 'text')
        `).all();
        for (const b of bubbleRows) {
          const cleanId = String(b.fb_message_id || '').replace(/::[^:]+(?::[^:]+)?$/, '');
          const baseId = cleanId.replace(/__bubble_\d+$/, '');
          if (!baseId || baseId === cleanId) continue;
          const baseRow = db.prepare(`
            SELECT id, content FROM messages
            WHERE thread_id = ? AND fb_message_id IN (?, ?)
            LIMIT 1
          `).get(b.thread_id, baseId, `${baseId}::${b.thread_id}`);
          if (baseRow && Number(baseRow.id) !== Number(b.id)
            && String(baseRow.content || '').trim() === String(b.content || '').trim()) {
            db.prepare('DELETE FROM messages WHERE id = ?').run(b.id);
            collapsed++;
          }
        }
        const mediaNRows = db.prepare(`
          SELECT id, thread_id, fb_message_id, media_type, media_url, local_media_path
          FROM messages
          WHERE fb_message_id GLOB '*_media_[0-9]*'
            AND client_message_id IS NULL AND attachment_id IS NULL AND latest_attempt_id IS NULL
        `).all();
        for (const m of mediaNRows) {
          const cleanId = String(m.fb_message_id || '').replace(/::[^:]+(?::[^:]+)?$/, '');
          const match = cleanId.match(/^(.+?)_media_(\d+)$/);
          if (!match) continue;
          const bubbleId = `${match[1]}__bubble_${match[2]}`;
          const parent = db.prepare(`
            SELECT id FROM messages
            WHERE thread_id = ? AND fb_message_id IN (?, ?, ?, ?)
            LIMIT 1
          `).get(m.thread_id, bubbleId, `${bubbleId}::${m.thread_id}`, match[1], `${match[1]}::${m.thread_id}`);
          if (parent && Number(parent.id) !== Number(m.id)) {
            db.prepare('DELETE FROM messages WHERE id = ?').run(m.id);
            collapsed++;
          }
        }
        console.log(`[DB] Migration v20261213002: Collapsed ${collapsed} remaining scoped bubble/_media_N duplicates.`);
      } catch (e) {
        console.log('[DB] Migration v20261213002 skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-13: Dọn nốt bản ghi __bubble_N trùng sinh qua luồng realtime
    // khi bản gốc nằm ở dạng ::threadId.
    version: 20261213003,
    name: 'heal_realtime_bubble_duplicates',
    up: (db) => {
      try {
        let removed = 0;
        const bubbleRows = db.prepare(`
          SELECT id, thread_id, fb_message_id, content
          FROM messages
          WHERE fb_message_id LIKE 'mid.$%__bubble_%'
            AND (media_type IS NULL OR media_type = 'text')
        `).all();
        for (const b of bubbleRows) {
          const cleanId = String(b.fb_message_id || '').replace(/::[^:]+(?::[^:]+)?$/, '');
          const baseId = cleanId.replace(/__bubble_\d+$/, '');
          if (!baseId || baseId === cleanId) continue;
          const baseRow = db.prepare(`
            SELECT id, content FROM messages
            WHERE thread_id = ? AND fb_message_id IN (?, ?)
            LIMIT 1
          `).get(b.thread_id, baseId, `${baseId}::${b.thread_id}`);
          if (baseRow && Number(baseRow.id) !== Number(b.id)
            && String(baseRow.content || '').trim() === String(b.content || '').trim()) {
            db.prepare('DELETE FROM messages WHERE id = ?').run(b.id);
            removed++;
          }
        }
        console.log(`[DB] Migration v20261213003: Removed ${removed} realtime __bubble_N duplicates.`);
      } catch (e) {
        console.log('[DB] Migration v20261213003 skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-13: Dọn cặp trùng giữa fb_message_id gốc và fb_message_id::thread_id
    // trong cùng 1 thread (khi acc khác từng giữ bản gốc rồi xóa/đồng bộ lại),
    // và sửa các thread bị lệch thứ tự > 5 phút (như ảnh 14:18 rơi xuống sau 14:51).
    version: 20261213004,
    name: 'heal_unscoped_vs_scoped_same_thread_duplicates',
    up: (db) => {
      try {
        const ConversationRepository = require('../../repositories/ConversationRepository');
        const scopedRows = db.prepare(`
          SELECT id, thread_id, fb_message_id, media_type, media_url, local_media_path, content
          FROM messages
          WHERE fb_message_id LIKE '%::%'
        `).all();
        let merged = 0;
        const touchedThreads = new Set();
        for (const s of scopedRows) {
          const suffix = `::${s.thread_id}`;
          if (!String(s.fb_message_id || '').endsWith(suffix)) continue;
          const unscopedId = String(s.fb_message_id).slice(0, -suffix.length);
          const u = db.prepare(`
            SELECT id, media_type, media_url, local_media_path, content
            FROM messages WHERE thread_id = ? AND fb_message_id = ? LIMIT 1
          `).get(s.thread_id, unscopedId);
          if (u && Number(u.id) !== Number(s.id)) {
            db.prepare(`
              UPDATE messages SET
                media_type = COALESCE(NULLIF(media_type, 'text'), ?),
                media_url = COALESCE(media_url, ?),
                local_media_path = COALESCE(local_media_path, ?),
                content = CASE WHEN TRIM(COALESCE(content, '')) = '' THEN ? ELSE content END
              WHERE id = ?
            `).run(u.media_type || null, u.media_url || null, u.local_media_path || null, u.content || '', s.id);
            db.prepare('DELETE FROM messages WHERE id = ?').run(u.id);
            merged++;
            touchedThreads.add(s.thread_id);
          }
        }
        const invertedThreads = db.prepare(`
          SELECT DISTINCT m1.thread_id
          FROM messages m1
          JOIN messages m2 ON m2.thread_id = m1.thread_id
          WHERE m1.timestamp_source = 'facebook_payload' AND m2.timestamp_source = 'facebook_payload'
            AND m1.timestamp_ms > 0 AND m2.timestamp_ms > 0
            AND COALESCE(m1.sequence_order, m1.id) < COALESCE(m2.sequence_order, m2.id)
            AND m1.timestamp_ms > m2.timestamp_ms + 300000
        `).all();
        for (const r of invertedThreads) touchedThreads.add(r.thread_id);
        for (const tid of touchedThreads) {
          ConversationRepository.normalizeMessageSequence(tid, db);
        }
        console.log(`[DB] Migration v20261213004: Merged ${merged} scoped/unscoped duplicates and normalized ${touchedThreads.size} inverted threads.`);
      } catch (e) {
        console.log('[DB] Migration v20261213004 skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-13: Chạy lại chuẩn hóa cho mọi thread còn tin facebook_payload
    // bị đảo vị trí > 5 phút (ví dụ ảnh 14:55 kẹt trước 14:18).
    version: 20261213005,
    name: 'heal_inverted_payload_threads_v2',
    up: (db) => {
      try {
        const ConversationRepository = require('../../repositories/ConversationRepository');
        const inverted = db.prepare(`
          SELECT DISTINCT m1.thread_id
          FROM messages m1
          JOIN messages m2 ON m2.thread_id = m1.thread_id
          WHERE m1.timestamp_source = 'facebook_payload' AND m2.timestamp_source = 'facebook_payload'
            AND m1.timestamp_ms > 0 AND m2.timestamp_ms > 0
            AND COALESCE(m1.sequence_order, m1.id) < COALESCE(m2.sequence_order, m2.id)
            AND m1.timestamp_ms > m2.timestamp_ms + 300000
        `).all();
        for (const r of inverted) {
          ConversationRepository.normalizeMessageSequence(r.thread_id, db);
        }
        console.log(`[DB] Migration v20261213005: Normalized ${inverted.length} inverted threads.`);
      } catch (e) {
        console.log('[DB] Migration v20261213005 skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-14: Đổi khóa duy nhất của bảng messages từ fb_message_id toàn cục
    // sang UNIQUE(thread_id, fb_message_id) theo từng hội thoại để chấm dứt
    // hoàn toàn lỗi nhân đôi ảnh/👍 khi nhiều tài khoản cùng ở 1 nhóm, đồng thời
    // thêm threads.last_read_ts làm mốc đã đọc chuẩn xác.
    version: 20261214001,
    name: 'per_thread_fb_message_id_and_last_read_ts',
    up: (db) => {
      const threadCols = db.prepare('PRAGMA table_info(threads)').all().map((c) => c.name);
      if (!threadCols.includes('last_read_ts')) {
        db.exec('ALTER TABLE threads ADD COLUMN last_read_ts INTEGER DEFAULT 0;');
      }
      db.exec(`
        UPDATE threads
        SET last_read_ts = COALESCE(
          (SELECT MAX(m.timestamp_ms) FROM messages m WHERE m.thread_id = threads.id AND m.timestamp_ms > 0),
          CAST(strftime('%s', COALESCE(threads.last_activity, CURRENT_TIMESTAMP)) AS INTEGER) * 1000,
          0
        )
        WHERE COALESCE(unread_manual, 0) = -1 AND COALESCE(last_read_ts, 0) = 0;
      `);

      const msgTbl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
      const tblSql = String(msgTbl?.sql || '');
      if (!/UNIQUE\s*\(\s*thread_id\s*,\s*fb_message_id\s*\)/i.test(tblSql)) {
        const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
        const colList = cols.join(', ');
        const colDefs = db.prepare('PRAGMA table_info(messages)').all().map((c) => {
          if (c.name === 'id') return 'id INTEGER PRIMARY KEY AUTOINCREMENT';
          const type = c.type || 'TEXT';
          const notNull = c.notnull ? ' NOT NULL' : '';
          const dflt = c.dflt_value != null ? ` DEFAULT ${c.dflt_value}` : '';
          return `${c.name} ${type}${notNull}${dflt}`;
        });
        colDefs.push('UNIQUE(thread_id, fb_message_id)');
        colDefs.push('FOREIGN KEY(thread_id) REFERENCES threads(id) ON DELETE CASCADE');

        db.pragma('foreign_keys = OFF');
        try {
          db.exec(`
            CREATE TABLE messages_v20261214001 (
              ${colDefs.join(',\n              ')}
            );
            INSERT INTO messages_v20261214001 (${colList})
            SELECT ${colList} FROM messages;
            DROP TABLE messages;
            ALTER TABLE messages_v20261214001 RENAME TO messages;
            CREATE INDEX IF NOT EXISTS idx_messages_thread_sequence ON messages(thread_id, sequence_order, id);
            ${cols.includes('latest_attempt_id') ? 'CREATE INDEX IF NOT EXISTS idx_messages_latest_attempt ON messages(latest_attempt_id) WHERE latest_attempt_id IS NOT NULL;' : ''}
            CREATE INDEX IF NOT EXISTS idx_messages_fb_message_id ON messages(fb_message_id);
            DROP TRIGGER IF EXISTS messages_ai_insert;
            DROP TRIGGER IF EXISTS messages_ai_update;
            DROP TRIGGER IF EXISTS messages_ai_delete;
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
          `);
        } finally {
          db.pragma('foreign_keys = ON');
        }
      }

      // Gỡ hậu tố ::thread_id cũ để toàn bộ tin nhắn dùng đúng fb_message_id gốc
      const scoped = db.prepare("SELECT id, thread_id, fb_message_id, media_type, media_url, local_media_path, content FROM messages WHERE fb_message_id LIKE '%::%'").all();
      let unscopedCount = 0;
      for (const s of scoped) {
        const suffix = `::${s.thread_id}`;
        if (!String(s.fb_message_id || '').endsWith(suffix)) continue;
        const cleanMid = String(s.fb_message_id).slice(0, -suffix.length);
        const dup = db.prepare('SELECT id, media_type, media_url, local_media_path, content FROM messages WHERE thread_id = ? AND fb_message_id = ? LIMIT 1').get(s.thread_id, cleanMid);
        if (dup && Number(dup.id) !== Number(s.id)) {
          db.prepare(`
            UPDATE messages SET
              media_type = COALESCE(NULLIF(media_type, 'text'), ?),
              media_url = COALESCE(media_url, ?),
              local_media_path = COALESCE(local_media_path, ?),
              content = CASE WHEN LENGTH(TRIM(COALESCE(?, ''))) > LENGTH(TRIM(COALESCE(content, ''))) THEN ? ELSE content END
            WHERE id = ?
          `).run(s.media_type || null, s.media_url || null, s.local_media_path || null, s.content || '', s.content || '', dup.id);
          db.prepare('DELETE FROM messages WHERE id = ?').run(s.id);
        } else {
          db.prepare('UPDATE messages SET fb_message_id = ? WHERE id = ?').run(cleanMid, s.id);
        }
        unscopedCount++;
      }
      console.log(`[DB] Migration v20261214001: Switched to UNIQUE(thread_id, fb_message_id), added last_read_ts, and cleaned ${unscopedCount} scoped IDs.`);
    }
  },
  {
    // 2026-12-14: Tự động khôi phục chiều gửi đi (is_outgoing = 1) cho các tin
    // nhắn bị history sync lật nhầm thành incoming do aria-label chứa tên
    // chính tài khoản Facebook đang kết nối.
    version: 20261214002,
    name: 'heal_self_named_outgoing_messages',
    up: (db) => {
      try {
        const res = db.prepare(`
          UPDATE messages
          SET is_outgoing = 1, sender_role = 'operator', sender_name = NULL, direction_status = 'confirmed'
          WHERE is_outgoing = 0
            AND TRIM(COALESCE(sender_name, '')) != ''
            AND EXISTS (
              SELECT 1 FROM threads t
              JOIN accounts a ON a.id = t.account_id
              WHERE t.id = messages.thread_id
                AND LOWER(TRIM(a.name)) = LOWER(TRIM(messages.sender_name))
            )
        `).run();
        console.log(`[DB] Migration v20261214002: Restored ${res.changes || 0} self-named outgoing messages.`);
      } catch (e) {
        console.log('[DB] Migration v20261214002 skipped:', e.message);
      }
    }
  },
  {
    version: 20261215001,
    name: 'purge_avatar_scraped_as_message_image',
    up: (db) => {
      try {
        const purged = db.prepare(`
          DELETE FROM messages
          WHERE media_type = 'image'
            AND COALESCE(TRIM(content), '') = ''
            AND media_url IS NOT NULL
            AND TRIM(media_url) <> ''
            AND EXISTS (
              SELECT 1 FROM threads t
              WHERE t.id = messages.thread_id
                AND t.avatar_url IS NOT NULL
                AND TRIM(t.avatar_url) <> ''
                AND t.avatar_url = messages.media_url
            )
        `).run();
        console.log(`[DB] Migration v20261215001: Purged ${purged.changes || 0} avatar-as-image message rows.`);
      } catch (e) {
        console.log('[DB] Migration v20261215001 skipped:', e.message);
      }
    }
  },
  {
    version: 20261215002,
    name: 'reset_bare_you_thread_contact_names',
    up: (db) => {
      try {
        const res = db.prepare(`
          UPDATE threads
          SET contact_name = 'Khách hàng'
          WHERE LOWER(TRIM(COALESCE(contact_name, ''))) IN ('bạn:', 'bạn', 'you:', 'you', 'tôi:', 'tôi')
        `).run();
        db.prepare(`
          UPDATE contacts
          SET name = 'Khách hàng'
          WHERE LOWER(TRIM(COALESCE(name, ''))) IN ('bạn:', 'bạn', 'you:', 'you', 'tôi:', 'tôi')
        `).run();
        console.log(`[DB] Migration v20261215002: Reset ${res.changes || 0} bare "Bạn:" thread names.`);
      } catch (e) {
        console.log('[DB] Migration v20261215002 skipped:', e.message);
      }
    }
  },
  {
    version: 20261215003,
    name: 'purge_sender_name_header_junk_messages',
    up: (db) => {
      try {
        const res = db.prepare(`
          DELETE FROM messages
          WHERE is_outgoing = 0
            AND COALESCE(media_type, 'text') = 'text'
            AND TRIM(COALESCE(sender_name, '')) <> ''
            AND LOWER(TRIM(COALESCE(content, ''))) = LOWER(TRIM(sender_name))
        `).run();
        console.log(`[DB] Migration v20261215003: Purged ${res.changes || 0} sender-name header junk messages.`);
      } catch (e) {
        console.log('[DB] Migration v20261215003 skipped:', e.message);
      }
    }
  },
  {
    version: 20261215004,
    name: 'purge_avatar_video_poster_urls',
    up: (db) => {
      try {
        const res = db.prepare(`
          UPDATE messages
          SET media_url = NULL, local_media_path = NULL
          WHERE media_type IN ('image', 'video')
            AND media_url LIKE '%t39.30808-1%'
            AND (
              media_url LIKE '%s100x100%'
              OR media_url LIKE '%s80x80%'
              OR media_url LIKE '%s64x64%'
              OR media_url LIKE '%s60x60%'
              OR media_url LIKE '%s50x50%'
              OR media_url LIKE '%s48x48%'
              OR media_url LIKE '%s40x40%'
              OR media_url LIKE '%s36x36%'
              OR media_url LIKE '%s32x32%'
              OR media_url LIKE '%s24x24%'
              OR media_url LIKE '%ctp=s%'
            )
        `).run();
        console.log(`[DB] Migration v20261215004: Cleared ${res.changes || 0} avatar URLs mis-stamped as message media.`);
      } catch (e) {
        console.log('[DB] Migration v20261215004 skipped:', e.message);
      }
    }
  },
  {
    version: 20261215005,
    name: 'add_accounts_e2ee_pin',
    up: (db) => {
      try {
        const cols = db.prepare('PRAGMA table_info(accounts)').all().map((c) => c.name);
        if (!cols.includes('fb_e2ee_pin_encrypted')) {
          db.exec('ALTER TABLE accounts ADD COLUMN fb_e2ee_pin_encrypted TEXT');
        }
        console.log('[DB] Migration v20261215005: Ensured accounts.fb_e2ee_pin_encrypted column.');
      } catch (e) {
        console.log('[DB] Migration v20261215005 skipped:', e.message);
      }
    }
  },
  {
    version: 20261215006,
    name: 'purge_orphan_avatar_local_media_paths',
    up: (db) => {
      try {
        const res1 = db.prepare(`
          UPDATE messages
          SET media_url = NULL, local_media_path = NULL
          WHERE media_type IN ('image', 'video')
            AND media_url LIKE '%t39.30808-1%'
            AND (
              media_url LIKE '%s100x100%'
              OR media_url LIKE '%s80x80%'
              OR media_url LIKE '%s64x64%'
              OR media_url LIKE '%s60x60%'
              OR media_url LIKE '%s50x50%'
              OR media_url LIKE '%s48x48%'
              OR media_url LIKE '%s40x40%'
              OR media_url LIKE '%s36x36%'
              OR media_url LIKE '%s32x32%'
              OR media_url LIKE '%s24x24%'
              OR media_url LIKE '%ctp=s%'
            )
        `).run();
        const res2 = db.prepare(`
          UPDATE messages
          SET local_media_path = NULL
          WHERE media_type = 'video'
            AND (media_url IS NULL OR TRIM(media_url) = '')
            AND local_media_path IS NOT NULL
            AND (
              LOWER(local_media_path) LIKE '%.jpg'
              OR LOWER(local_media_path) LIKE '%.jpeg'
              OR LOWER(local_media_path) LIKE '%.png'
              OR LOWER(local_media_path) LIKE '%.webp'
            )
        `).run();
        console.log(`[DB] Migration v20261215006: Cleared ${(res1.changes || 0) + (res2.changes || 0)} orphaned avatar local_media_path row(s).`);
      } catch (e) {
        console.log('[DB] Migration v20261215006 skipped:', e.message);
      }
    }
  },
  {
    version: 20261216001,
    name: 'add_messages_is_edited_and_heal_edited_headers',
    up: (db) => {
      try {
        try {
          db.exec('ALTER TABLE messages ADD COLUMN is_edited INTEGER DEFAULT 0;');
        } catch (_) {
          // Column already exists
        }
        const candidates = db.prepare(`
          SELECT id, thread_id, fb_message_id, sender_name, content
          FROM messages
          WHERE fb_message_id IS NOT NULL
            AND fb_message_id NOT LIKE '%__bubble_%'
            AND content IS NOT NULL
            AND (
              content LIKE '%chỉnh sửa'
              OR content LIKE '%CHỈNH SỬA'
              OR LOWER(TRIM(content)) LIKE '%edited'
            )
        `).all();
        const findBubble1 = db.prepare('SELECT id, content FROM messages WHERE thread_id = ? AND fb_message_id = ? LIMIT 1');
        const deleteRow = db.prepare('DELETE FROM messages WHERE id = ?');
        const promoteEdited = db.prepare('UPDATE messages SET fb_message_id = ?, is_edited = 1 WHERE id = ?');
        let healed = 0;
        for (const row of candidates) {
          const text = String(row.content || '').trim();
          const m = text.match(/^(.*?)\s*(?:Đã chỉnh sửa|Edited)$/iu);
          if (!m) continue;
          const prefix = String(m[1] || '').trim();
          const sender = String(row.sender_name || '').trim();
          const looksLikeEditedHeader = !prefix
            || /^(?:Bạn|Tôi|You)$/i.test(prefix)
            || (sender && prefix.toLowerCase() === sender.toLowerCase())
            || (prefix.length <= 40 && !/[?!.,:]/.test(prefix) && text.endsWith('Đã chỉnh sửa') && !/\sĐã chỉnh sửa$/i.test(text));
          if (!looksLikeEditedHeader) continue;
          const sibling = findBubble1.get(row.thread_id, `${row.fb_message_id}__bubble_1`);
          if (!sibling) continue;
          deleteRow.run(row.id);
          promoteEdited.run(row.fb_message_id, sibling.id);
          healed += 1;
        }
        console.log(`[DB] Migration v20261216001: Added messages.is_edited and healed ${healed} edited-header bubble pair(s).`);
      } catch (e) {
        console.log('[DB] Migration v20261216001 skipped:', e.message);
      }
    }
  },
  {
    version: 20261216002,
    name: 'purge_stale_sidebar_preview_rows',
    up: (db) => {
      try {
        const res = db.prepare(`
          DELETE FROM messages
          WHERE fb_message_id LIKE 'sidebar_preview_%'
            AND (
              EXISTS (
                SELECT 1 FROM messages real_m
                WHERE real_m.thread_id = messages.thread_id
                  AND real_m.fb_message_id NOT LIKE 'sidebar_preview_%'
              )
              OR COALESCE(timestamp_ms, 0) < ?
            )
        `).run(Date.now() - 5 * 60 * 1000);
        console.log(`[DB] Migration v20261216002: Purged ${res.changes || 0} stale/phantom sidebar_preview row(s).`);
      } catch (e) {
        console.log('[DB] Migration v20261216002 skipped:', e.message);
      }
    }
  },
  {
    version: 20261216003,
    name: 'strip_group_chat_prefix_from_names',
    up: (db) => {
      try {
        const PREFIX_RE = /^(?:Nhóm chat|Group chat)\s*:\s*/iu;
        const threadRows = db.prepare(`
          SELECT id, contact_name FROM threads
          WHERE contact_name LIKE 'Nhóm chat:%' OR contact_name LIKE 'Group chat:%' OR contact_name LIKE '%:%'
        `).all();
        const updThread = db.prepare('UPDATE threads SET contact_name = ? WHERE id = ?');
        let tCount = 0;
        for (const r of threadRows) {
          const orig = String(r.contact_name || '');
          if (!PREFIX_RE.test(orig)) continue;
          const next = orig.replace(PREFIX_RE, '').trim();
          if (next) {
            updThread.run(next, r.id);
            tCount += 1;
          }
        }
        const contactRows = db.prepare(`
          SELECT thread_id, name FROM contacts
          WHERE name LIKE 'Nhóm chat:%' OR name LIKE 'Group chat:%' OR name LIKE '%:%'
        `).all();
        const updContact = db.prepare('UPDATE contacts SET name = ? WHERE thread_id = ?');
        let cCount = 0;
        for (const r of contactRows) {
          const orig = String(r.name || '');
          if (!PREFIX_RE.test(orig)) continue;
          const next = orig.replace(PREFIX_RE, '').trim();
          if (next) {
            updContact.run(next, r.thread_id);
            cCount += 1;
          }
        }
        console.log(`[DB] Migration v20261216003: Stripped "Nhóm chat:" prefix from ${tCount} thread(s) and ${cCount} contact(s).`);
      } catch (e) {
        console.log('[DB] Migration v20261216003 skipped:', e.message);
      }
    }
  },
  {
    version: 20261216004,
    name: 'heal_href_spoof_ghost_threads_and_avatars',
    allowsRowCountReduction: true,
    allowsMessageRowReduction: true,
    up: (db) => {
      try {
        const fs = require('fs');
        const path = require('path');
        const crypto = require('crypto');
        const { APP_DATA_ROOT } = require('../../utils/appDataRoot');

        // 1. Delete ghost doubled-name threads (e.g. "CfgghCfggh") created by href_spoof_click that have 0 real messages
        const allThreads = db.prepare('SELECT id, contact_name FROM threads').all();
        let removedGhosts = 0;
        for (const t of allThreads) {
          const nm = String(t.contact_name || '').trim();
          if (nm.length >= 6 && nm.length % 2 === 0 && nm.slice(0, nm.length / 2) === nm.slice(nm.length / 2)) {
            const realMsgCount = db.prepare(`
              SELECT COUNT(*) AS cnt FROM messages
              WHERE thread_id = ? AND fb_message_id NOT LIKE 'sidebar_preview_%'
            `).get(t.id)?.cnt || 0;
            if (realMsgCount === 0) {
              db.prepare('DELETE FROM messages WHERE thread_id = ?').run(t.id);
              db.prepare('DELETE FROM contacts WHERE thread_id = ?').run(t.id);
              db.prepare('DELETE FROM threads WHERE id = ?').run(t.id);
              removedGhosts += 1;
            }
          }
        }

        // 2. Remove leaked sidebar_preview_% rows on threads where no real message matches and reset poisoned last_message/avatar
        const previewOnlyThreads = db.prepare(`
          SELECT DISTINCT m.thread_id
          FROM messages m
          WHERE m.fb_message_id LIKE 'sidebar_preview_%'
            AND NOT EXISTS (
              SELECT 1 FROM messages r
              WHERE r.thread_id = m.thread_id AND r.fb_message_id NOT LIKE 'sidebar_preview_%'
            )
        `).all();
        let cleanedPreviewVictims = 0;
        for (const row of previewOnlyThreads) {
          db.prepare("DELETE FROM messages WHERE thread_id = ? AND fb_message_id LIKE 'sidebar_preview_%'").run(row.thread_id);
          db.prepare('UPDATE threads SET last_message = NULL, is_unread = 0 WHERE id = ?').run(row.thread_id);
          db.prepare('UPDATE contacts SET avatar_url = NULL WHERE thread_id = ?').run(row.thread_id);
          cleanedPreviewVictims += 1;
        }

        // 3. Detect duplicate local avatar files shared across distinct threads (caused by href_spoof_click copying row #1 avatar)
        const avatarsDir = path.join(APP_DATA_ROOT, 'avatars');
        let resetDupAvatars = 0;
        if (fs.existsSync(avatarsDir)) {
          const contactAvatars = db.prepare(`
            SELECT c.thread_id, c.avatar_url, t.last_activity
            FROM contacts c
            JOIN threads t ON t.id = c.thread_id
            WHERE c.avatar_url IS NOT NULL AND TRIM(c.avatar_url) <> ''
              AND c.avatar_url NOT LIKE 'http%' AND c.avatar_url NOT LIKE 'data:%'
            ORDER BY t.last_activity ASC
          `).all();
          const byHash = new Map();
          for (const c of contactAvatars) {
            const base = path.basename(String(c.avatar_url));
            const fullPath = path.join(avatarsDir, base);
            if (!fs.existsSync(fullPath)) continue;
            try {
              const md5 = crypto.createHash('md5').update(fs.readFileSync(fullPath)).digest('hex');
              if (!byHash.has(md5)) byHash.set(md5, []);
              byHash.get(md5).push(c.thread_id);
            } catch (_) {}
          }
          for (const [, tids] of byHash.entries()) {
            if (tids.length > 1) {
              for (const tid of tids) {
                db.prepare('UPDATE contacts SET avatar_url = NULL WHERE thread_id = ?').run(tid);
                resetDupAvatars += 1;
              }
            }
          }
        }
        console.log(`[DB] Migration v20261216004: Removed ${removedGhosts} ghost doubled thread(s), healed ${cleanedPreviewVictims} preview-poisoned thread(s), reset ${resetDupAvatars} duplicate avatar(s).`);
      } catch (e) {
        console.log('[DB] Migration v20261216004 skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-17: Dọn sạch các bản ghi tin nhắn giả `sidebar_preview_*` còn sót lại
    // (từng gây lỗi hiển thị sai/cụt chữ tạm thời trước khi sync thật về) và reset
    // bảng `message_sender_avatars` cũ (từng lưu nhầm avatar "Đã xem" ở mép phải)
    // để đồng bộ lại avatar đúng của từng thành viên từ mép trái khung chat.
    version: 20261217001,
    name: 'purge_sidebar_preview_rows_and_reset_member_avatars',
    allowsMessageRowReduction: true,
    up: (db) => {
      try {
        const delPreviews = db.prepare("DELETE FROM messages WHERE fb_message_id LIKE 'sidebar_preview_%'").run().changes;
        let clearedMemberAvatars = 0;
        const hasMemberAvatars = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='message_sender_avatars'").get();
        if (hasMemberAvatars) {
          clearedMemberAvatars = db.prepare('DELETE FROM message_sender_avatars').run().changes;
        }
        console.log(`[DB] Migration v20261217001: Purged ${delPreviews} sidebar_preview row(s) and reset ${clearedMemberAvatars} cached member avatar(s).`);
      } catch (e) {
        console.log('[DB] Migration v20261217001 skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-18: Dọn các bản ghi `pending_client_*` bị trùng với tin nhắn thật
    // (`mid.$` hoặc `@msgr.`) khi Facebook đổi emoticon ASCII (vd `:(` -> `😞`)
    // làm lệch chuỗi so khớp tuyệt đối.
    version: 20261218001,
    name: 'dedup_orphaned_pending_client_emoticon_duplicates',
    allowsMessageRowReduction: true,
    up: (db) => {
      try {
        const norm = (v) => String(v || '')
          .replace(/(?:^|\s)(?::-\)|:-\(|:\)|:\(|:-D|:D|<3|;-\)|;\)|:-P|:P|:-p|:p|:-\/|:\||:\/|:-O|:O|:o|:-\*|:\*|:'\(|:'-\(|\^_\^|\^\^|=\)+|=\(+|:v|:3|T_T|-_-)(?=\s|$)/gi, ' ')
          .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase();
        const pendings = db.prepare(`
          SELECT id, thread_id, content, timestamp_ms
          FROM messages
          WHERE is_outgoing = 1 AND fb_message_id LIKE 'pending_%'
        `).all();
        let removed = 0;
        for (const p of pendings) {
          const pNorm = norm(p.content);
          if (!pNorm) continue;
          const siblings = db.prepare(`
            SELECT id, content, timestamp_ms FROM messages
            WHERE thread_id = ? AND is_outgoing = 1
              AND (fb_message_id LIKE 'mid.%' OR fb_message_id LIKE '%@msgr.%')
              AND ABS(COALESCE(timestamp_ms, 0) - ?) <= 15000
          `).all(p.thread_id, Number(p.timestamp_ms || 0));
          const dup = siblings.find((s) => {
            const sNorm = norm(s.content);
            return sNorm && (sNorm === pNorm || sNorm.startsWith(pNorm) || pNorm.startsWith(sNorm));
          });
          if (dup) {
            db.prepare('DELETE FROM messages WHERE id = ?').run(p.id);
            removed += 1;
          }
        }
        console.log(`[DB] Migration v20261218001: Removed ${removed} orphaned pending_client_* emoticon duplicate(s).`);
      } catch (e) {
        console.log('[DB] Migration v20261218001 skipped:', e.message);
      }
    }
  },
  {
    // 2026-12-18: Lưu trạng thái hoạt động thật từ thanh tiêu đề Messenger
    // (vd: "Đang hoạt động", "Hoạt động 37 phút trước") để hiển thị chính xác trên ChatHeader.
    version: 20261218002,
    name: 'add_threads_presence_text',
    up: (db) => {
      try {
        db.exec('ALTER TABLE threads ADD COLUMN presence_text TEXT;');
        console.log('[DB] Migration v20261218002: Added threads.presence_text.');
      } catch (e) {
        console.log('[DB] Migration v20261218002: threads.presence_text already exists, skipped.');
      }
    }
  }
];
