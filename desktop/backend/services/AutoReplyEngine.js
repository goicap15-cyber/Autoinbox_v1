/**
 * AutoReplyEngine.js
 * Tự động trả lời theo từ khóa kích hoạt (trigger keyword) cho Messenger cá nhân.
 * - Nhiều cụm từ khóa cho mỗi quy tắc; khi cùng khớp, cụm DÀI hơn thắng
 *   ("giá sản phẩm A" > "giá") để phân biệt sản phẩm/chủ đề.
 * - Hai tầng bật/tắt: toàn quy tắc (auto_replies.is_active) + từng cụm
 *   (auto_reply_keywords.is_active).
 * - Khớp thông minh (spec 062): bỏ dấu tiếng Việt (accent_insensitive) +
 *   khớp ranh giới từ (match_mode: 'word' | 'contains').
 * - Chống spam linh hoạt: cooldown_hours = 0 (1 lần vĩnh viễn) hoặc > 0 (lặp lại sau N giờ).
 * - Độ trễ tự nhiên (delay_seconds) tự hủy nếu nhân viên trả lời trước trong lúc chờ.
 * - Khung giờ hoạt động (active_from → active_to, hỗ trợ xuyên đêm 22:00 → 08:00).
 * - Biến cá nhân hóa: {ten_khach_hang}, {account_name}, {keyword}
 */
let db = require('../database/db');

function _setDbForTests(testDb) { db = testDb; }

function stripVietnameseAccents(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeForMatch(str, accentInsensitive = true) {
  const base = String(str || '').toLowerCase().trim();
  return accentInsensitive ? stripVietnameseAccents(base) : base;
}

function matchesKeyword(content, keyword, { matchMode = 'word', accentInsensitive = true } = {}) {
  const haystack = normalizeForMatch(content, accentInsensitive);
  const needle = normalizeForMatch(keyword, accentInsensitive);
  if (!haystack || !needle) return false;
  if (matchMode === 'contains') {
    return haystack.includes(needle);
  }
  // Word-boundary match: prevents "gia" from matching inside "giáo viên", "giai đoạn", etc.
  const re = new RegExp(`(?<![A-Za-z0-9À-ỹ])${escapeRegex(needle)}(?![A-Za-z0-9À-ỹ])`, 'i');
  return re.test(haystack);
}

function parseTimeToMinutes(hhmm) {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function isWithinActiveWindow(activeFrom, activeTo, now = new Date()) {
  const fromMins = parseTimeToMinutes(activeFrom);
  const toMins = parseTimeToMinutes(activeTo);
  if (fromMins === null || toMins === null) return true; // 24/7
  const curMins = now.getHours() * 60 + now.getMinutes();
  if (fromMins <= toMins) {
    return curMins >= fromMins && curMins <= toMins;
  }
  // Overnight window, e.g. 22:00 -> 08:00
  return curMins >= fromMins || curMins <= toMins;
}

function parseSqliteTimestampMs(ts) {
  if (!ts) return 0;
  const raw = String(ts).trim();
  if (!raw) return 0;
  // SQLite CURRENT_TIMESTAMP is UTC "YYYY-MM-DD HH:MM:SS"
  const iso = raw.includes('T') ? raw : (raw.replace(' ', 'T') + (raw.endsWith('Z') ? '' : 'Z'));
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeRuleConfig(input = {}) {
  const match_mode = input.match_mode === 'contains' ? 'contains' : 'word';
  const accent_insensitive = input.accent_insensitive === false || input.accent_insensitive === 0 ? 0 : 1;
  const rawCooldown = Number(input.cooldown_hours);
  const cooldown_hours = Number.isFinite(rawCooldown) && rawCooldown > 0 ? Math.min(8760, rawCooldown) : 0;
  const rawDelay = Number(input.delay_seconds);
  const delay_seconds = Number.isFinite(rawDelay) && rawDelay > 0 ? Math.min(60, Math.round(rawDelay)) : 0;
  const formatCanonical24h = (val) => {
    const mins = parseTimeToMinutes(val);
    if (mins === null) return null;
    const h = String(Math.floor(mins / 60)).padStart(2, '0');
    const m = String(mins % 60).padStart(2, '0');
    return `${h}:${m}`;
  };
  const active_from = formatCanonical24h(input.active_from);
  const active_to = formatCanonical24h(input.active_to);
  return {
    match_mode,
    accent_insensitive,
    cooldown_hours,
    delay_seconds,
    active_from: active_from && active_to ? active_from : null,
    active_to: active_from && active_to ? active_to : null,
  };
}

class AutoReplyEngine {
  _hasFiredWithinCooldown(rule, threadId, nowMs = Date.now()) {
    const fired = db.prepare(
      'SELECT id, fired_at FROM auto_reply_fired WHERE auto_reply_id = ? AND thread_id = ?'
    ).get(rule.id, threadId);
    if (!fired) return false;
    const cooldownHours = Number(rule.cooldown_hours || 0);
    if (cooldownHours <= 0) return true; // fire once forever
    const firedMs = parseSqliteTimestampMs(fired.fired_at);
    if (!firedMs) return true;
    return (nowMs - firedMs) < cooldownHours * 3600 * 1000;
  }

  _collectMatchingCandidates(accountId, content, now = new Date()) {
    const rules = db.prepare(`
      SELECT * FROM auto_replies
      WHERE account_id = ? AND is_active = 1
    `).all(accountId);

    const candidates = [];
    for (const rule of rules) {
      if (!isWithinActiveWindow(rule.active_from, rule.active_to, now)) continue;
      const matchMode = rule.match_mode || 'word';
      const accentInsensitive = rule.accent_insensitive !== 0;

      const keywords = db.prepare(`
        SELECT * FROM auto_reply_keywords
        WHERE auto_reply_id = ? AND is_active = 1
      `).all(rule.id);

      for (const kw of keywords) {
        const needle = String(kw.keyword || '').trim();
        if (!needle) continue;
        if (!matchesKeyword(content, needle, { matchMode, accentInsensitive })) continue;
        candidates.push({ rule, kw, needle: normalizeForMatch(needle, accentInsensitive) });
      }
    }

    // Longest matched phrase wins; tie-breaker: older rule (smaller id) wins.
    candidates.sort((a, b) => b.needle.length - a.needle.length || a.rule.id - b.rule.id);
    return candidates;
  }

  /**
   * Kiểm tra và gửi auto-reply nếu nội dung tin nhắn khớp từ khóa.
   * @param {object} msg - Tin nhắn vừa nhận được
   * @param {function} sendFn - Hàm gửi tin nhắn: sendFn(thread_id, text)
   * @param {object} [options] - Optional { now } for testing
   * @returns {Promise<boolean>} true nếu đã tự động trả lời
   */
  async processIncoming(msg, sendFn, options = {}) {
    if (msg.is_outgoing) return false;
    if (!msg.content || !String(msg.content).trim()) return false;

    const thread = db.prepare('SELECT * FROM threads WHERE id = ?').get(msg.thread_id);
    if (!thread) return false;

    const now = options.now instanceof Date ? options.now : new Date();
    if (thread.ai_paused_until && new Date(thread.ai_paused_until) > now) {
      console.log(`[AutoReply] Thread ${msg.thread_id} - AI tạm dừng đến ${thread.ai_paused_until}`);
      return false;
    }

    const candidates = this._collectMatchingCandidates(thread.account_id, msg.content, now);
    if (candidates.length === 0) return false;

    for (const { rule, kw } of candidates) {
      if (this._hasFiredWithinCooldown(rule, msg.thread_id, now.getTime())) continue;

      const response = this._interpolate(rule.response_template, {
        ten_khach_hang: thread.contact_name || 'bạn',
        account_name: this._accountName(thread.account_id),
        keyword: kw.keyword
      });

      const delaySec = Math.min(60, Math.max(0, Number(rule.delay_seconds || 0)));
      if (delaySec > 0 && !options.skipDelay) {
        await new Promise((resolve) => setTimeout(resolve, delaySec * 1000));
        // Re-check if staff replied manually during the delay window
        const freshThread = db.prepare('SELECT ai_paused_until FROM threads WHERE id = ?').get(msg.thread_id);
        if (freshThread?.ai_paused_until && new Date(freshThread.ai_paused_until) > new Date()) {
          console.log(`[AutoReply] Hủy gửi sau delay ${delaySec}s vì nhân viên đã trả lời thread ${msg.thread_id}`);
          return false;
        }
        // Re-check cooldown in case a concurrent message fired this rule while waiting
        if (this._hasFiredWithinCooldown(rule, msg.thread_id, Date.now())) continue;
      }

      await sendFn(msg.thread_id, response);
      db.prepare(`
        INSERT INTO auto_reply_fired (auto_reply_id, thread_id, fired_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(auto_reply_id, thread_id) DO UPDATE SET fired_at = CURRENT_TIMESTAMP
      `).run(rule.id, msg.thread_id);

      console.log(`[AutoReply] Matched keyword "${kw.keyword}" → gửi tự động cho thread ${msg.thread_id}`);
      return true;
    }

    return false;
  }

  /**
   * Mô phỏng thử nghiệm khớp từ khóa (không gửi tin, không ghi auto_reply_fired).
   */
  testMatch(account_id, sampleText, { contact_name = 'Khách hàng', now = new Date() } = {}) {
    const text = String(sampleText || '').trim();
    if (!text) return { matched: false, reason: 'Chưa nhập tin nhắn thử nghiệm.' };

    const candidates = this._collectMatchingCandidates(account_id, text, now);
    if (candidates.length === 0) {
      return { matched: false, reason: 'Không có quy tắc đang bật nào khớp (hoặc đang ngoài khung giờ hoạt động).' };
    }

    const best = candidates[0];
    const response = this._interpolate(best.rule.response_template, {
      ten_khach_hang: contact_name || 'bạn',
      account_name: this._accountName(account_id),
      keyword: best.kw.keyword,
    });
    return {
      matched: true,
      rule_id: best.rule.id,
      keyword: best.kw.keyword,
      match_mode: best.rule.match_mode || 'word',
      accent_insensitive: best.rule.accent_insensitive !== 0,
      delay_seconds: Number(best.rule.delay_seconds || 0),
      cooldown_hours: Number(best.rule.cooldown_hours || 0),
      response,
    };
  }

  _accountName(account_id) {
    const acc = db.prepare('SELECT name FROM accounts WHERE id = ?').get(account_id);
    return (acc && acc.name) || account_id;
  }

  _interpolate(template, vars) {
    return template.replace(/\{(\w+)\}/g, (_, key) => vars[key] || `{${key}}`);
  }

  // ── CRUD Quản lý quy tắc Auto Reply ──

  _splitKeywords(rawList) {
    const seen = new Set();
    const list = [];
    for (const raw of rawList) {
      for (const part of String(raw || '').split(',')) {
        const k = part.trim();
        if (!k) continue;
        const lower = k.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        list.push(k);
      }
    }
    return list;
  }

  createRule({
    account_id,
    keywords = [],
    trigger_keyword = null,
    response_template,
    created_by_staff_id = null,
    match_mode = 'word',
    accent_insensitive = 1,
    cooldown_hours = 0,
    delay_seconds = 0,
    active_from = null,
    active_to = null,
  }) {
    const rawList = Array.isArray(keywords) ? [...keywords] : [];
    if (rawList.length === 0 && trigger_keyword) rawList.push(trigger_keyword);
    const list = this._splitKeywords(rawList);

    if (list.length === 0) return { success: false, error: 'Cần ít nhất 1 cụm từ khóa' };
    if (!String(response_template || '').trim()) return { success: false, error: 'Nội dung phản hồi không được để trống' };
    const acc = db.prepare('SELECT id FROM accounts WHERE id = ?').get(account_id);
    if (!acc) return { success: false, error: 'Tài khoản không tồn tại hoặc đã bị xóa' };

    const cfg = normalizeRuleConfig({
      match_mode,
      accent_insensitive,
      cooldown_hours,
      delay_seconds,
      active_from,
      active_to,
    });

    const info = db.prepare(`
      INSERT INTO auto_replies (
        account_id, trigger_keyword, response_template, created_by_staff_id,
        match_mode, accent_insensitive, cooldown_hours, delay_seconds, active_from, active_to
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      account_id,
      list[0] || '',
      response_template,
      created_by_staff_id,
      cfg.match_mode,
      cfg.accent_insensitive,
      cfg.cooldown_hours,
      cfg.delay_seconds,
      cfg.active_from,
      cfg.active_to
    );

    const insertKw = db.prepare(
      'INSERT OR IGNORE INTO auto_reply_keywords (auto_reply_id, keyword) VALUES (?, ?)'
    );
    for (const kw of list) insertKw.run(info.lastInsertRowid, kw);

    return { id: info.lastInsertRowid, success: true };
  }

  updateRule(id, patch = {}) {
    const existing = db.prepare('SELECT * FROM auto_replies WHERE id = ?').get(id);
    if (!existing) return { success: false, error: 'Quy tắc không tồn tại' };

    const response_template = patch.response_template !== undefined
      ? String(patch.response_template)
      : existing.response_template;
    if (!String(response_template || '').trim()) {
      return { success: false, error: 'Nội dung phản hồi không được để trống' };
    }

    const cfg = normalizeRuleConfig({
      match_mode: patch.match_mode !== undefined ? patch.match_mode : existing.match_mode,
      accent_insensitive: patch.accent_insensitive !== undefined ? patch.accent_insensitive : existing.accent_insensitive,
      cooldown_hours: patch.cooldown_hours !== undefined ? patch.cooldown_hours : existing.cooldown_hours,
      delay_seconds: patch.delay_seconds !== undefined ? patch.delay_seconds : existing.delay_seconds,
      active_from: patch.active_from !== undefined ? patch.active_from : existing.active_from,
      active_to: patch.active_to !== undefined ? patch.active_to : existing.active_to,
    });

    db.prepare(`
      UPDATE auto_replies
      SET response_template = ?, match_mode = ?, accent_insensitive = ?,
          cooldown_hours = ?, delay_seconds = ?, active_from = ?, active_to = ?
      WHERE id = ?
    `).run(
      response_template,
      cfg.match_mode,
      cfg.accent_insensitive,
      cfg.cooldown_hours,
      cfg.delay_seconds,
      cfg.active_from,
      cfg.active_to,
      id
    );

    return { success: true };
  }

  resetRuleFired(id) {
    const res = db.prepare('DELETE FROM auto_reply_fired WHERE auto_reply_id = ?').run(id);
    return { success: true, cleared: res.changes };
  }

  getRules(account_id) {
    const rules = db.prepare('SELECT * FROM auto_replies WHERE account_id = ? ORDER BY id DESC').all(account_id);
    const keywordStmt = db.prepare(
      'SELECT id, keyword, is_active FROM auto_reply_keywords WHERE auto_reply_id = ? ORDER BY id ASC'
    );
    const firedCountStmt = db.prepare(
      'SELECT COUNT(*) AS count FROM auto_reply_fired WHERE auto_reply_id = ?'
    );
    for (const rule of rules) {
      rule.keywords = keywordStmt.all(rule.id);
      rule.fired_count = firedCountStmt.get(rule.id)?.count || 0;
    }
    return rules;
  }

  toggleRule(id, is_active) {
    db.prepare('UPDATE auto_replies SET is_active = ? WHERE id = ?').run(is_active ? 1 : 0, id);
    return { success: true };
  }

  deleteRule(id) {
    db.prepare('DELETE FROM auto_replies WHERE id = ?').run(id);
    return { success: true };
  }

  // ── CRUD từng cụm từ khóa ──

  addKeyword(auto_reply_id, keyword) {
    const rule = db.prepare('SELECT id FROM auto_replies WHERE id = ?').get(auto_reply_id);
    if (!rule) return { success: false, error: 'Quy tắc không tồn tại' };
    let list = this._splitKeywords([keyword]);
    if (list.length === 0) return { success: false, error: 'Cụm từ khóa không được để trống' };

    const existingLower = new Set(
      db.prepare('SELECT keyword FROM auto_reply_keywords WHERE auto_reply_id = ?')
        .all(auto_reply_id)
        .map((r) => String(r.keyword).toLowerCase())
    );
    list = list.filter((k) => !existingLower.has(k.toLowerCase()));

    const insertStmt = db.prepare(
      'INSERT OR IGNORE INTO auto_reply_keywords (auto_reply_id, keyword) VALUES (?, ?)'
    );
    const selectStmt = db.prepare(
      'SELECT id, keyword, is_active FROM auto_reply_keywords WHERE auto_reply_id = ? AND keyword = ?'
    );
    const rows = [];
    for (const k of list) {
      insertStmt.run(auto_reply_id, k);
      const row = selectStmt.get(auto_reply_id, k);
      if (row) rows.push(row);
    }
    return { success: true, keywords: rows };
  }

  toggleKeyword(id, is_active) {
    db.prepare('UPDATE auto_reply_keywords SET is_active = ? WHERE id = ?').run(is_active ? 1 : 0, id);
    return { success: true };
  }

  deleteKeyword(id) {
    db.prepare('DELETE FROM auto_reply_keywords WHERE id = ?').run(id);
    return { success: true };
  }
}

module.exports = new AutoReplyEngine();
module.exports._setDbForTests = _setDbForTests;
module.exports.stripVietnameseAccents = stripVietnameseAccents;
module.exports.matchesKeyword = matchesKeyword;
module.exports.isWithinActiveWindow = isWithinActiveWindow;
