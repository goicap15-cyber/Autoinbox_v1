const PAGE_TOKEN_GRAPH_BASE = 'https://graph.facebook.com/v21.0';

async function pageTokenGraphGet(graphPath, params) {
  const qs = new URLSearchParams(params).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(`${PAGE_TOKEN_GRAPH_BASE}/${String(graphPath).replace(/^\/+/, '')}?${qs}`, { signal: controller.signal });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || data.error) throw new Error(data.error?.message || `Graph HTTP ${resp.status}`);
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function createPageApiController(ctx) {
  const {
    db,
    io,
    enterpriseAccess,
    InboxSourceService,
    pageApiService,
    setupAutomation,
  } = ctx;

  function getConfig(req, res) {
    const verifyToken = pageApiService.getOrCreateVerifyToken();
    const g = pageApiService.getGlobalConfig();
    res.json({
      success: true,
      bridge_url: g.bridge_url || null,
      verify_token: verifyToken,
      webhook_url: g.bridge_url || null,
    });
  }

  function saveConfig(req, res) {
    const url = String((req.body || {}).bridge_url || '').trim();
    if (url && !/^https:\/\//.test(url)) {
      return res.status(400).json({ success: false, error: 'URL cầu nối phải là https (webhook.php trên hosting của bạn).' });
    }
    pageApiService.setBridgeUrl(url);
    res.json({ success: true, bridge_url: pageApiService.getGlobalConfig().bridge_url });
  }

  async function listAccountPages(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    const initialRows = db.prepare(`
      SELECT id, external_id, access_token_encrypted
      FROM inbox_sources WHERE source_type = 'page_messenger' AND owner_account_id = ? AND access_token_encrypted IS NOT NULL
    `).all(accountId);
    if (initialRows.length > 0) {
      await Promise.all(initialRows.map(async (r) => {
        const token = InboxSourceService.getDecryptedToken(r.id);
        if (!token) {
          db.prepare("UPDATE inbox_sources SET status = 'TOKEN_EXPIRED' WHERE id = ?").run(r.id);
          return;
        }
        try {
          const url = new URL(`${PAGE_TOKEN_GRAPH_BASE}/${r.external_id}/conversations`);
          url.searchParams.set('limit', '1');
          url.searchParams.set('fields', 'id');
          url.searchParams.set('access_token', token);
          const resp = await fetch(url, { method: 'GET', signal: AbortSignal.timeout(4000) });
          const data = await resp.json().catch(() => ({}));
          if (data?.error) {
            const code = Number(data.error.code);
            if ([190, 102].includes(code)) {
              db.prepare("UPDATE inbox_sources SET status = 'TOKEN_EXPIRED' WHERE id = ?").run(r.id);
            }
          } else {
            db.prepare("UPDATE inbox_sources SET status = 'ACTIVE' WHERE id = ?").run(r.id);
          }
        } catch (_) {}
      })).catch(() => {});
    }
    const rows = db.prepare(`
      SELECT id, external_id, display_name, avatar_url, status, access_token_encrypted, created_at
      FROM inbox_sources WHERE source_type = 'page_messenger' AND owner_account_id = ?
      ORDER BY created_at ASC
    `).all(accountId);
    const pages = rows.map((r) => ({
      page_id: String(r.external_id),
      name: r.display_name,
      avatar_url: r.avatar_url || `https://graph.facebook.com/${r.external_id}/picture?type=normal`,
      category: 'Trang Facebook',
      has_token: Boolean(r.access_token_encrypted),
      token: r.access_token_encrypted ? (InboxSourceService.getDecryptedToken(r.id) || '') : '',
      status: r.status || 'ACTIVE',
      is_connected: r.status === 'ACTIVE',
      connected_at: r.created_at,
    }));
    const latestApp = pageApiService.appGetLatest(accountId);
    const allApps = pageApiService.appList(accountId);
    res.json({
      success: true,
      account_id: accountId,
      pages,
      app: latestApp ? {
        app_id: latestApp.appId,
        name: latestApp.name,
        status: latestApp.status,
        note: latestApp.note || '',
        webhook_url: latestApp.webhookUrl || null,
        created_at: latestApp.createdAt,
      } : null,
      apps: allApps.map((a) => ({
        app_id: a.appId,
        name: a.name,
        status: a.status,
        note: a.note || '',
        webhook_url: a.webhookUrl || null,
        created_at: a.createdAt,
        mode: a.mode || null,
        type: a.type || null,
        source: a.source || null,
        last_page_sync_at: a.lastPageSyncAt || null,
      })),
    });
  }

  async function createApp(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    const g = pageApiService.getGlobalConfig();
    if (!g.bridge_url) {
      return res.status(400).json({ success: false, error: 'Hãy cấu hình URL cầu nối hosting (webhook.php) trước khi tạo app.' });
    }
    const body = req.body || {};
    const appName = String(body.appName || '').trim() || ('CRM Page ' + Date.now().toString().slice(-6));
    const email = String(body.email || '').trim();
    const webhookUrl = g.bridge_url;
    const r = setupAutomation.startAppCreation(appName, email, webhookUrl, accountId);
    if (r.error) return res.status(409).json({ success: false, error: r.error });
    res.json({ success: true, sync_id: r.job.id });
  }

  async function deleteApp(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    const latest = pageApiService.appGetLatest(accountId);
    const appId = String((req.body || {}).appId || (latest ? latest.appId : '') || '').trim();
    if (!/^\d+$/.test(appId)) {
      return res.status(400).json({ success: false, error: 'Chưa có app nào để xóa.' });
    }
    const r = setupAutomation.startDeleteApp(appId, accountId);
    if (r.error) return res.status(409).json({ success: false, error: r.error });
    res.json({ success: true, sync_id: r.job.id });
  }

  async function syncPages(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const appId = String((req.body || {}).appId || '').trim();
    const r = setupAutomation.startPageSync(String(req.params.id), appId);
    if (r.error) return res.status(409).json({ success: false, error: r.error });
    res.json({ success: true, sync_id: r.job.id });
  }

  async function syncApps(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const r = setupAutomation.startAppsScan(String(req.params.id));
    if (r.error) return res.status(409).json({ success: false, error: r.error });
    res.json({ success: true, sync_id: r.job.id });
  }

  async function pageSetup(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    const g = pageApiService.getGlobalConfig();
    if (!g.bridge_url) {
      return res.status(400).json({ success: false, error: 'Hãy cấu hình URL cầu nối hosting (webhook.php) trước.' });
    }
    const body = req.body || {};
    const latest = pageApiService.appGetLatest(accountId);
    const appId = String(body.appId || (latest ? latest.appId : '') || '').trim();
    if (!/^\d+$/.test(appId)) {
      return res.status(400).json({ success: false, error: 'Chưa có app nào. Hãy bấm "Tạo app & Webhook" trước.' });
    }
    const pageIds = Array.isArray(body.pageIds) ? body.pageIds.map(String) : [];
    const r = setupAutomation.startPageSetup(appId, pageIds, accountId, g.bridge_url);
    if (r.error) return res.status(409).json({ success: false, error: r.error });
    res.json({ success: true, sync_id: r.job.id });
  }

  function getSyncStatus(req, res) {
    const active = setupAutomation.getActive();
    const id = String(req.query.sync_id || '');
    const job = active || (id ? setupAutomation.getJob(id) : null);
    res.json({
      success: true,
      active: Boolean(active),
      job: job ? {
        sync_id: job.id,
        kind: job.kind || 'create',
        account_id: job.uid,
        app_id: job.appId || null,
        status: job.status,
        message: job.message || '',
        error: job.error || null,
      } : null,
    });
  }

  function cancelSync(req, res) {
    const id = String((req.body || {}).sync_id || '');
    const ok = setupAutomation.cancelSync(id);
    res.json({ success: ok });
  }

  function setChromeVisibility(req, res) {
    const visible = !!(req.body || {}).visible;
    const r = setupAutomation.setAutomationChromeVisible(visible);
    if (r.error) return res.status(400).json({ success: false, error: r.error });
    res.json({ success: true });
  }

  function submitPassword(req, res) {
    const { sync_id, password } = req.body || {};
    const ok = setupAutomation.submitPassword(String(sync_id || ''), String(password || ''));
    res.json({ success: ok });
  }

  let lastExpiredCheckAt = 0;
  let inFlightHealthCheck = null;

  async function listExpiredPages(req, res) {
    try {
      const now = Date.now();
      if (now - lastExpiredCheckAt > 60 * 1000 && typeof pageApiService.verifyAllPageTokensHealth === 'function') {
        if (!inFlightHealthCheck) {
          inFlightHealthCheck = pageApiService.verifyAllPageTokensHealth(io, db)
            .catch(() => {})
            .finally(() => {
              lastExpiredCheckAt = Date.now();
              inFlightHealthCheck = null;
            });
        }
        await inFlightHealthCheck;
      }
      const allowedAccountIds = enterpriseAccess.listAccounts(req.user).map((a) => String(a.id));
      if (!allowedAccountIds.length) {
        return res.json({ success: true, expired_pages: [] });
      }
      const placeholders = allowedAccountIds.map(() => '?').join(',');
      const expiredPages = db.prepare(`
        SELECT s.id AS source_id, s.external_id AS page_id, s.display_name, s.avatar_url,
               s.owner_account_id, s.status, a.name AS owner_account_name
        FROM inbox_sources s
        LEFT JOIN accounts a ON a.id = s.owner_account_id
        WHERE s.source_type = 'page_messenger'
          AND s.status = 'TOKEN_EXPIRED'
          AND s.owner_account_id IN (${placeholders})
        ORDER BY COALESCE(a.name, s.owner_account_id, '') ASC, COALESCE(s.display_name, s.external_id) ASC
      `).all(...allowedAccountIds);
      return res.json({ success: true, expired_pages: expiredPages });
    } catch (err) {
      return res.status(500).json({ success: false, error: err?.message || 'Không thể kiểm tra trạng thái token Fanpage' });
    }
  }

  function listPageTokens(req, res) {
    const rows = db.prepare(`
      SELECT id, external_id, display_name, avatar_url, status, access_token_encrypted
      FROM inbox_sources
      WHERE source_type = 'page_messenger' AND access_token_encrypted IS NOT NULL
      ORDER BY display_name COLLATE NOCASE ASC
    `).all();
    const pages = rows.map((r) => {
      let token = '';
      try { token = InboxSourceService.getDecryptedToken(r.id) || ''; } catch (_) {}
      return {
        page_id: String(r.external_id),
        name: r.display_name,
        avatar_url: r.avatar_url || `https://graph.facebook.com/${r.external_id}/picture?type=normal`,
        status: r.status,
        token,
      };
    });
    res.json({ success: true, pages });
  }

  async function importTokens(req, res) {
    const raw = Array.isArray(req.body?.tokens) ? req.body.tokens.join('\n') : String(req.body?.tokens || '');
    const tokens = [...new Set(raw.split(/[\s,;]+/).map((t) => t.trim()).filter((t) => t.length >= 20))];
    if (!tokens.length) return res.status(400).json({ success: false, error: 'Chưa có token hợp lệ nào (token thường dài hơn 20 ký tự)' });
    if (tokens.length > 50) return res.status(400).json({ success: false, error: 'Tối đa 50 token mỗi lần dán' });
    let importAccountId = req.body?.account_id ? String(req.body.account_id) : null;
    if (importAccountId && !enterpriseAccess.canAccessAccount(req.user, importAccountId)) {
      importAccountId = null;
    }
    const mask = (t) => `${String(t).slice(0, 8)}…${String(t).slice(-6)}`;

    const importOnePage = (pageId, pageName, pageToken) => {
      pageApiService.savePages(importAccountId, [{ pageId: String(pageId), name: String(pageName || 'Facebook Page'), token: pageToken }], db);
      const src = db.prepare("SELECT id FROM inbox_sources WHERE source_type = 'page_messenger' AND external_id = ?").get(String(pageId));
      if (io && typeof io.emit === 'function') {
        io.emit('INBOX_SOURCES_UPDATED', {
          source_id: src?.id || null,
          account_id: importAccountId || null,
          page_id: String(pageId),
          status: 'ACTIVE',
          reason: 'page_token_imported',
        });
      }
      if (src) {
        pageApiService.backfillConversations(src.id, io, { convLimit: 250, deepHistory: true })
          .then((r) => {
            console.log(`[PAGE_TOKEN] Backfill page ${pageId}: ${JSON.stringify(r).slice(0, 200)}`);
            return pageApiService.backfillHistoricalContactLeads(io, db);
          })
          .catch((e) => console.warn(`[PAGE_TOKEN] Backfill page ${pageId} lỗi: ${e.message}`));
      }
      return src?.id || null;
    };

    const results = [];
    for (const token of tokens) {
      try {
        const me = await pageTokenGraphGet('me', {
          fields: 'id,name',
          metadata: '1',
          metadata_fields: 'type',
          access_token: token,
        });
        const tokenType = String(me?.metadata?.type || 'Page');
        if (tokenType === 'User') {
          let accounts;
          try {
            accounts = await pageTokenGraphGet('me/accounts', { fields: 'id,name,access_token', limit: 100, access_token: token });
          } catch (e) {
            results.push({ token: mask(token), type: 'User', status: 'error', error: `User token không liệt kê được page (${e.message}) — cần quyền pages_show_list` });
            continue;
          }
          const list = (accounts?.data || []).map((p) => ({ id: String(p.id), name: p.name || 'Facebook Page', token: p.access_token }));
          if (!list.length) {
            results.push({ token: mask(token), type: 'User', status: 'error', error: 'User này không quản lý Fanpage nào' });
            continue;
          }
          for (const p of list) importOnePage(p.id, p.name, p.token);
          results.push({ token: mask(token), type: 'User', status: 'imported', pages: list.map((p) => p.name) });
        } else {
          importOnePage(me.id, me.name, token);
          results.push({ token: mask(token), type: 'Page', status: 'imported', page_id: String(me.id), pageName: me.name || '' });
        }
      } catch (e) {
        results.push({ token: mask(token), status: 'error', error: e.message });
      }
    }
    res.json({ success: true, results, note: 'Hội thoại đang được kéo về nền — danh sách page/tin nhắn sẽ cập nhật dần.' });
  }

  function registerInput(req, res) {
    const { sync_id, type, value } = req.body || {};
    const ok = setupAutomation.resolveRegisterInput(String(sync_id || ''), String(type || ''), value);
    res.json({ success: ok });
  }

  function resendSms(req, res) {
    const { sync_id } = req.body || {};
    const ok = setupAutomation.resendRegisterSms(String(sync_id || ''));
    res.json({ success: ok });
  }

  async function backfillAccountPages(req, res) {
    if (!enterpriseAccess.canAccessAccount(req.user, req.params.id)) {
      return res.status(404).json({ success: false, error: 'Không tìm thấy tài khoản Facebook' });
    }
    const accountId = String(req.params.id);
    const sources = db.prepare(`
      SELECT id, external_id, display_name FROM inbox_sources
      WHERE source_type = 'page_messenger' AND owner_account_id = ? AND status = 'ACTIVE'
        AND access_token_encrypted IS NOT NULL
    `).all(accountId);
    if (!sources.length) {
      return res.json({ success: false, error: 'Chưa có page nào có Page Access Token.' });
    }
    const results = [];
    for (const s of sources) {
      const r = await pageApiService.backfillConversations(s.id, io, { convLimit: 250, deepHistory: true });
      results.push({ page_id: s.external_id, name: s.display_name, ...r });
    }
    pageApiService.backfillHistoricalContactLeads(io, db).catch(() => {});
    res.json({ success: true, results });
  }

  function verifyWebhook(req, res) {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];
    const g = pageApiService.getGlobalConfig();
    const expected = g.verify_token || pageApiService.getOrCreateVerifyToken();
    if (mode === 'subscribe' && token === expected) {
      res.type('text/plain').send(String(challenge || ''));
    } else {
      res.status(403).json({ error: 'Verify token mismatch' });
    }
  }

  function handleWebhook(req, res) {
    try {
      pageApiService.handleWebhookBody(req.body, io);
    } catch (e) {
      console.warn('[PageApi] Lỗi xử lý webhook POST:', e.message);
    }
    res.status(200).send('OK');
  }

  return {
    getConfig,
    saveConfig,
    listAccountPages,
    createApp,
    deleteApp,
    syncPages,
    syncApps,
    pageSetup,
    getSyncStatus,
    cancelSync,
    setChromeVisibility,
    submitPassword,
    listPageTokens,
    listExpiredPages,
    importTokens,
    registerInput,
    resendSms,
    backfillAccountPages,
    verifyWebhook,
    handleWebhook,
  };
}

module.exports = { createPageApiController };
