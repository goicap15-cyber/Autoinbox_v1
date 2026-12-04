const fs = require('fs');
const path = require('path');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');

class InboundMediaHydrationService {
  constructor({ database, downloader, onHydrated = null, refreshMediaUrl = null, logger = console, maxConcurrency = 2, failedCooldownMs = 120000, batchLimit = 32, dataRoot = APP_DATA_ROOT }) {
    this.database = database;
    this.downloader = downloader;
    this.onHydrated = onHydrated;
    this.refreshMediaUrl = refreshMediaUrl;
    this.logger = logger;
    this.dataRoot = dataRoot;
    this.inFlight = new Map();
    this.failedUntil = new Map();
    this.queue = [];
    this.activeCount = 0;
    this.maxConcurrency = Math.max(1, Number(maxConcurrency) || 2);
    this.failedCooldownMs = Math.max(1000, Number(failedCooldownMs) || 120000);
    this.batchLimit = Math.max(1, Number(batchLimit) || 32);
  }

  localFileExists(localMediaPath) {
    const raw = String(localMediaPath || '').trim();
    if (!raw || !raw.startsWith('/data/media/')) return false;
    try {
      const rel = raw.replace(/^\/data\//, '');
      const full = path.join(this.dataRoot, rel);
      return fs.existsSync(full) && fs.statSync(full).size > 0;
    } catch (_) {
      return false;
    }
  }

  findMissingMedia(threadId, limit = this.batchLimit) {
    return this.database.prepare(`
      SELECT id, thread_id, fb_message_id, media_type, media_url
      FROM messages
      WHERE thread_id = ?
        AND media_type IN ('image', 'video', 'voice', 'file')
        AND media_url LIKE 'http%'
        AND (local_media_path IS NULL OR local_media_path = '')
      ORDER BY id DESC
      LIMIT ?
    `).all(String(threadId), Math.max(1, Number(limit) || this.batchLimit));
  }

  hydrateThread(threadId) {
    const rows = this.findMissingMedia(threadId);
    for (const row of rows) this.hydrateRow(row);
    return rows.length;
  }

  async hydrateThreadAndWait(threadId) {
    const rows = this.findMissingMedia(threadId);
    await Promise.all(rows.map((row) => this.hydrateRow(row)));
    return rows.length;
  }

  mediaKey(row) {
    return `${String(row.thread_id)}:${String(row.media_type || 'file')}:${String(row.media_url)}`;
  }

  notifyHydratedRows(rows) {
    if (typeof this.onHydrated !== 'function') return;
    for (const stored of rows) this.onHydrated(stored);
  }

  applyLocalPath(row, localPath) {
    this.database.prepare(`
      UPDATE messages SET local_media_path = ?
      WHERE thread_id = ? AND media_url = ?
        AND (local_media_path IS NULL OR local_media_path = '')
    `).run(localPath, String(row.thread_id), String(row.media_url));
    const storedRows = this.database.prepare(`
      SELECT * FROM messages
      WHERE thread_id = ? AND media_url = ? AND local_media_path = ?
      ORDER BY id ASC
    `).all(String(row.thread_id), String(row.media_url), localPath);
    this.notifyHydratedRows(storedRows);
    return storedRows.find((stored) => String(stored.id) === String(row.id)) || storedRows[0] || null;
  }

  reuseExistingLocalPath(row) {
    const existing = this.database.prepare(`
      SELECT local_media_path FROM messages
      WHERE thread_id = ? AND media_url = ?
        AND local_media_path IS NOT NULL AND local_media_path <> ''
      ORDER BY id DESC LIMIT 1
    `).get(String(row.thread_id), String(row.media_url));
    return existing?.local_media_path ? this.applyLocalPath(row, existing.local_media_path) : null;
  }

  drainQueue() {
    while (this.activeCount < this.maxConcurrency && this.queue.length > 0) {
      const queued = this.queue.shift();
      this.activeCount += 1;
      this.runQueuedHydration(queued);
    }
  }

  updateRefreshedMediaUrl(row, freshUrl) {
    if (!freshUrl) return null;
    if (row.fb_message_id) {
      this.database.prepare(`
        UPDATE messages SET media_url = ?
        WHERE thread_id = ? AND fb_message_id = ?
      `).run(String(freshUrl), String(row.thread_id), String(row.fb_message_id));
    } else if (row.id) {
      this.database.prepare(`
        UPDATE messages SET media_url = ?
        WHERE id = ? AND thread_id = ?
      `).run(String(freshUrl), row.id, String(row.thread_id));
    }
    return this.database.prepare('SELECT * FROM messages WHERE id = ?').get(row.id) || null;
  }

  async tryRefreshMediaUrl(row) {
    if (typeof this.refreshMediaUrl !== 'function') {
      return { url: null, code: 'REFRESH_NOT_CONFIGURED', error: 'Chưa cấu hình làm mới link media.' };
    }
    try {
      const res = await this.refreshMediaUrl(row);
      if (typeof res === 'string') return { url: res, code: null, error: null };
      return {
        url: res?.url || null,
        code: res?.code || null,
        error: res?.error || null,
      };
    } catch (err) {
      return { url: null, code: 'REFRESH_EXCEPTION', error: err?.message || String(err) };
    }
  }

  async runQueuedHydration({ row, key, resolve }) {
    const startedAt = Date.now();
    try {
      let activeRow = row;
      let localPath = await this.downloader.downloadNewMessageMedia(row.thread_id, row.media_url, row.media_type);
      if (!localPath && typeof this.refreshMediaUrl === 'function' && row.fb_message_id) {
        const refreshed = await this.tryRefreshMediaUrl(row);
        if (refreshed.url) {
          const updated = this.updateRefreshedMediaUrl(row, refreshed.url);
          activeRow = { ...row, media_url: refreshed.url };
          localPath = await this.downloader.downloadNewMessageMedia(row.thread_id, refreshed.url, row.media_type);
          if (!localPath && updated) {
            this.notifyHydratedRows([updated]);
          }
        }
      }
      if (!localPath) {
        this.failedUntil.set(key, Date.now() + this.failedCooldownMs);
        resolve(null);
        return;
      }
      this.failedUntil.delete(key);
      const stored = this.applyLocalPath(activeRow, localPath);
      this.logger.log?.('[INBOUND_MEDIA] Hydrated:', {
        message_id: row.id, thread_id: row.thread_id, media_type: row.media_type,
        duration_ms: Date.now() - startedAt
      });
      resolve(stored);
    } catch (error) {
      this.failedUntil.set(key, Date.now() + this.failedCooldownMs);
      this.logger.warn?.('[INBOUND_MEDIA] Hydration failed:', {
        message_id: row.id, thread_id: row.thread_id, media_type: row.media_type,
        duration_ms: Date.now() - startedAt, error: error?.message || String(error)
      });
      resolve(null);
    } finally {
      this.inFlight.delete(key);
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.drainQueue();
    }
  }

  async refreshSingleMessage(threadId, messageId) {
    const row = this.database.prepare(
      'SELECT * FROM messages WHERE id = ? AND thread_id = ? LIMIT 1'
    ).get(messageId, String(threadId));
    if (!row) {
      return { success: false, code: 'NOT_FOUND', error: 'Không tìm thấy tin nhắn.' };
    }
    if (row.local_media_path && this.localFileExists(row.local_media_path)) {
      return { success: true, message: row };
    }
    if (row.local_media_path) {
      this.database.prepare('UPDATE messages SET local_media_path = NULL WHERE id = ?').run(row.id);
      row.local_media_path = null;
    }
    if (row.media_url) {
      this.failedUntil.delete(this.mediaKey(row));
    }

    let lastCode = null;
    let lastError = null;
    let candidateUrl = row.media_url || null;
    let refreshedUrlSucceeded = false;

    if (typeof this.refreshMediaUrl === 'function' && row.fb_message_id) {
      const refreshed = await this.tryRefreshMediaUrl(row);
      if (refreshed.url) {
        candidateUrl = refreshed.url;
        this.updateRefreshedMediaUrl(row, refreshed.url);
        row.media_url = refreshed.url;
        refreshedUrlSucceeded = true;
      } else {
        lastCode = refreshed.code;
        lastError = refreshed.error;
      }
    }

    if (candidateUrl && /^https?:\/\//i.test(String(candidateUrl))) {
      const localPath = await this.downloader.downloadNewMessageMedia(row.thread_id, candidateUrl, row.media_type || 'image');
      if (localPath) {
        const stored = this.applyLocalPath(row, localPath);
        return { success: true, message: stored || { ...row, local_media_path: localPath } };
      }
    }

    // Nếu không tải được về đĩa nhưng Graph API vừa cấp URL mới, vẫn trả về để trình duyệt thử hiển thị
    if (refreshedUrlSucceeded && row.media_url) {
      const freshRow = this.database.prepare('SELECT * FROM messages WHERE id = ?').get(row.id) || row;
      this.notifyHydratedRows([freshRow]);
      return { success: true, message: freshRow };
    }

    return {
      success: false,
      code: lastCode || 'MEDIA_DOWNLOAD_FAILED',
      error: lastError || 'Không thể tải lại ảnh từ Facebook (link đã hết hạn hoặc ảnh đã bị xóa).',
    };
  }

  hydrateRow(row) {
    if (!row?.id || !row?.thread_id || !row?.media_url) return Promise.resolve(null);
    const reused = this.reuseExistingLocalPath(row);
    if (reused) return Promise.resolve(reused);

    const key = this.mediaKey(row);
    if (this.inFlight.has(key)) return this.inFlight.get(key);
    if ((this.failedUntil.get(key) || 0) > Date.now()) return Promise.resolve(null);

    let resolveTask;
    const task = new Promise((resolve) => { resolveTask = resolve; });
    this.inFlight.set(key, task);
    this.queue.push({ row, key, resolve: resolveTask });
    this.drainQueue();
    return task;
  }
}

module.exports = InboundMediaHydrationService;
