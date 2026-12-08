const crypto = require('crypto');
const path = require('path');
const {
  state,
  DEPS,
  UA,
  PAGE_FIELDS,
  jobs,
  gc,
  getActive,
  setStatus,
  failSoft,
  closeBrowser,
  errorShot,
  launchAutomationChrome,
  ensureAccountCookies,
  getPrimaryAutomationPage,
  ensureLoggedInDevelopersPage,
  injectSession,
  waitRegisterInput,
  sleep,
} = require('./chromeRunner');
const {
  CONFIRM_SUBSCRIBE_RE,
  clickMatching,
  passwordVisible,
  dismissPopups,
  askPassword,
  askPasswordOnce,
  clickWhenEnabled,
} = require('./domHelpers');
const {
  setupMessenger,
  connectPagesFlow,
  extractPageRows,
  syncPageTable,
  expandCard,
  subscribeWebhookFieldsInCard,
  subscribeAppToPageObject,
  pollAndFillWebhook,
} = require('./messengerWebhookFlow');

function startPageSetup(appId, pageIds, uid, webhookUrl) {
  if (getActive()) return { error: 'Đã có tác vụ đang chạy. Hãy hủy hoặc chờ xong.' };

  const id = crypto.randomUUID();
  const job = {
    id,
    uid,
    kind: 'pages',
    status: 'opening_browser',
    message: 'Đang mở cửa sổ Chrome…',
    error: null,
    browser: null,
    page: null,
    waitPwd: null,
    appId: String(appId),
    pageIds: pageIds.map(String),
    webhookUrl: webhookUrl || null,
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  state.activeId = id;
  runPageSetup(job, uid).catch((e) => failSoft(job, (e && e.message) || 'Lỗi không xác định'));
  return { job };
}

const MAX_PARALLEL_TOKEN_TABS = 3;

async function enableTabFocusEmulation(tab) {
  try {
    const cdp = await tab.createCDPSession();
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  } catch (_) {}
}

async function openPageSetupWorkerTab(job, browser, cookies, staggerMs = 0) {
  if (staggerMs > 0) await sleep(staggerMs);
  const wp = await browser.newPage();
  await enableTabFocusEmulation(wp);
  await wp.setUserAgent(UA);
  await wp.setExtraHTTPHeaders({ 'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7' });
  if (Array.isArray(cookies) && cookies.length) {
    await injectSession(wp, { cookies });
  }
  await wp.goto(`https://developers.facebook.com/apps/${job.appId}/messenger/messenger_api_settings/`, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
  if (/log_in|login\.php/.test(wp.url() || '')) {
    throw new Error('Phiên Facebook đã hết hạn — hãy đăng nhập lại trong CRM.');
  }
  for (let i = 0; i < 16; i++) {
    const st = await expandCard(wp, 'tạo mã truy cập|generate access token');
    const hasRows = await wp.evaluate(() => document.querySelectorAll('tbody tr[role="row"]').length > 0).catch(() => false);
    if (hasRows || (st !== 'no-heading' && i >= 2)) break;
    await sleep(500);
  }
  return wp;
}

async function scanPageTokenTable(page, targetPageIds = [], timeoutMs = 25000) {
  const tableDeadline = Date.now() + timeoutMs;
  const tableRows = [];
  let tableStable = 0;
  while (Date.now() < tableDeadline) {
    const found = await extractPageRows(page);
    let grown = false;
    for (const r of found) {
      const prev = tableRows.find((x) => String(x.pageId) === String(r.pageId));
      if (prev) {
        if (!prev.token && r.token) prev.token = r.token;
        if (!prev.name && r.name) prev.name = r.name;
      } else {
        tableRows.push(r);
        grown = true;
      }
    }
    if (tableRows.length) {
      const allTargetsVisible =
        targetPageIds.length > 0 &&
        targetPageIds.every((pid) => tableRows.some((x) => String(x.pageId) === String(pid)));
      if (allTargetsVisible) break;
      tableStable = grown ? 0 : tableStable + 1;
      if (tableStable >= 2) break;
    }
    await expandCard(page, 'tạo mã truy cập|generate access token');
    await sleep(800);
  }
  return tableRows;
}

async function waitPageSetupRow(tab, pageId, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const has = await tab
      .evaluate((pid) => {
        const rows = [...document.querySelectorAll('tbody tr[role="row"]')];
        const match = rows.find((r) => {
          const s = r.querySelector('span[label]');
          return s && s.getAttribute('label') === pid;
        });
        if (match) {
          match.scrollIntoView({ block: 'center' });
          return true;
        }
        return false;
      }, String(pageId))
      .catch(() => false);
    if (has) return true;
    await expandCard(tab, 'tạo mã truy cập|generate access token').catch(() => {});
    await tab.evaluate(() => {
      const tbody = document.querySelector('tbody[role="rowgroup"], tbody');
      let el = tbody ? tbody.parentElement : null;
      let scrolled = false;
      while (el) {
        const st = getComputedStyle(el);
        if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight) {
          el.scrollTop = Math.min(el.scrollTop + 900, el.scrollHeight);
          scrolled = true;
          break;
        }
        el = el.parentElement;
      }
      if (!scrolled) window.scrollBy(0, 900);
    }).catch(() => {});
    await sleep(600);
  }
  return false;
}

async function runPageSetup(job, uid) {
  const sessionCookies = await ensureAccountCookies(job, uid);
  const browser = await launchAutomationChrome(job.uid);
  job.browser = browser;
  browser.on('disconnected', () => {
    job.browser = null;
    if (job.waitPwd) { const w = job.waitPwd; job.waitPwd = null; w.reject(new Error('Cửa sổ Chrome đã bị đóng.')); }
    if (!['success', 'error'].includes(job.status)) failSoft(job, 'Cửa sổ Chrome đã bị đóng.');
  });

  const page = await getPrimaryAutomationPage(browser);
  job.page = page;
  await enableTabFocusEmulation(page);
  await page.setUserAgent(UA);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7' });

  if (sessionCookies.length) {
    await injectSession(page, { cookies: sessionCookies });
  }

  const settingsUrl = `https://developers.facebook.com/apps/${job.appId}/messenger/messenger_api_settings/`;
  setStatus(job, 'loading_apps', 'Đang mở trang Cài đặt API Messenger (chỗ lấy token)…');
  await page.goto(settingsUrl, { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(() => {});
  await ensureLoggedInDevelopersPage(job, page, uid, settingsUrl, sessionCookies);

  // Đảm bảo đang ở đúng trang messenger_api_settings (không nhảy sang /webhooks/?view=page)
  if (!/messenger_api_settings/.test(page.url() || '')) {
    await page.goto(`https://developers.facebook.com/apps/${job.appId}/messenger/messenger_api_settings/`, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }
  await sleep(800);

  // Mở rộng thẳng card "2. Tạo mã truy cập / Generate access tokens"
  setStatus(job, 'scanning', 'Đang mở mục Tạo mã truy cập (Generate access tokens)…');
  for (let i = 0; i < 10; i++) {
    const st = await expandCard(page, 'tạo mã truy cập|generate access token');
    if (st !== 'no-heading') break;
    await sleep(600);
  }
  await sleep(700);

  // CÀO DANH SÁCH TRANG trong bảng (cập nhật pages.json — kể cả khi CRM đang rỗng)
  let tableRows = await scanPageTokenTable(page, job.pageIds, 25000);

  // Nếu có trang yêu cầu chưa nằm trong bảng của Meta App này (hoặc bảng đang rỗng),
  // tự động bấm "Thêm hoặc gỡ trang / Kết nối" (OAuth) để gắn trang vào App rồi quét lại.
  const missingIds = job.pageIds.filter(
    (pid) => !tableRows.some((x) => String(x.pageId) === String(pid))
  );
  if (missingIds.length > 0 || tableRows.length === 0) {
    try {
      DEPS.log(
        `[pages] Phát hiện ${missingIds.length || 'toàn bộ'} trang chưa có trong bảng token của App ${job.appId} (${missingIds.join(', ') || 'trống'}) — tự động kết nối trang vào App…`
      );
    } catch (_) {}
    setStatus(
      job,
      'connecting_pages',
      `Fanpage chưa gắn vào Meta App — đang tự động bấm "Thêm hoặc gỡ trang" để kết nối…`
    );
    try {
      await connectPagesFlow(job, page, { forceReconnect: true });
      await sleep(2000);
      for (let i = 0; i < 6; i++) {
        const st = await expandCard(page, 'tạo mã truy cập|generate access token');
        if (st !== 'no-heading') break;
        await sleep(500);
      }
      const rescanned = await scanPageTokenTable(page, job.pageIds, 20000);
      for (const r of rescanned) {
        if (!tableRows.some((x) => String(x.pageId) === String(r.pageId))) {
          tableRows.push(r);
        }
      }
    } catch (connErr) {
      try { DEPS.log('[pages] Tự động kết nối trang vào App gặp lỗi: ' + ((connErr && connErr.message) || connErr)); } catch (_) {}
    }
  }
  if (tableRows.length) {
    const clean = tableRows.map((r) => ({
      pageId: r.pageId,
      name: r.name || 'Trang ' + r.pageId,
      token: null,
      connectedAt: new Date().toISOString(),
    }));
    DEPS.upsertPages(job.uid, clean);
    const latest = DEPS.appGetLatest(job.uid);
    if (latest && latest.appId === job.appId) DEPS.appUpdate(job.uid, job.appId, { pages: clean });
  }

  // Trang cần xử lý: được tích chọn — hoặc TẤT CẢ trang tìm thấy (khi CRM chưa có data)
  const targets = job.pageIds.length ? job.pageIds : tableRows.map((r) => r.pageId);
  if (!targets.length) {
    await errorShot(page, 'sync-error.png');
    throw new Error('App chưa kết nối trang Facebook nào. Hãy bấm "Connect" trong Chrome (mục 2. Generate access tokens) để kết nối trang, rồi chạy lại.');
  }

  // Mở song song tối đa 3 tab (chọn tất cả page -> chỉ chạy cuốn chiếu 3 tab một lần để tránh nặng/văng Chrome)
  const desiredTabs = Math.min(MAX_PARALLEL_TOKEN_TABS, targets.length);
  const workerTabs = [page];
  if (desiredTabs > 1 && job.browser) {
    setStatus(job, 'opening_tabs', `Đang mở ${desiredTabs} tab song song để lấy token cuốn chiếu cho ${targets.length} trang…`);
    const liveCookies = await page.cookies('https://www.facebook.com', 'https://developers.facebook.com').catch(() => []);
    const workerCookies = liveCookies.length ? liveCookies : sessionCookies;
    const extraTabs = await Promise.all(
      Array.from({ length: desiredTabs - 1 }, (_, i) =>
        openPageSetupWorkerTab(job, browser, workerCookies, (i + 1) * 350).catch((e) => {
          try { DEPS.log(`[pages] Không mở được tab phụ #${i + 2}: ${e?.message || e}`); } catch (_) {}
          return null;
        })
      )
    );
    for (const t of extraTabs) {
      if (t) workerTabs.push(t);
    }
  }

  const results = new Array(targets.length);
  let nextIdx = 0;
  let doneCount = 0;
  const activeTabCount = workerTabs.length;

  const persistSinglePageToken = (pageId, token) => {
    if (!token) return;
    try {
      const curPages = DEPS.listPages(job.uid);
      const existing = curPages.find((x) => String(x.pageId) === String(pageId));
      if (existing) existing.token = token;
      else curPages.push({ pageId: String(pageId), name: 'Trang ' + pageId, token, connectedAt: new Date().toISOString() });
      DEPS.savePages(job.uid, curPages);
      const latestApp = DEPS.appGetLatest(job.uid);
      if (latestApp && latestApp.appId === job.appId) {
        DEPS.appUpdate(job.uid, job.appId, { pages: curPages });
      }
      if (typeof DEPS.onPageTokenSaved === 'function') {
        DEPS.onPageTokenSaved({ accountId: job.uid, pageId: String(pageId), reason: 'page_token_saved' });
      }
    } catch (_) {}
  };

  setStatus(job, 'generating_token', `Đang chạy ${activeTabCount} tab song song lấy token cho ${targets.length} trang…`);

  await Promise.all(
    workerTabs.map(async (tab) => {
      while (job.browser && !['success', 'error'].includes(job.status)) {
        const myIdx = nextIdx;
        nextIdx += 1;
        if (myIdx >= targets.length) break;
        const pageId = targets[myIdx];
        try {
          if (!await waitPageSetupRow(tab, pageId)) {
            try { DEPS.log('[pages] Không thấy hàng của trang ' + pageId + ' trong bảng token — bỏ qua.'); } catch (_) {}
            results[myIdx] = { pageId, token: null };
            doneCount += 1;
            continue;
          }
          setStatus(job, 'subscribing', `Đang cấu hình & lấy token (${activeTabCount} tab song song — đang xử lý trang ${pageId}, xong ${doneCount}/${targets.length})…`);
          await subscribePageFields(job, tab, pageId);

          const token = await generatePageToken(job, tab, pageId);
          results[myIdx] = { pageId, token: token || null };
          if (token) persistSinglePageToken(pageId, token);
          doneCount += 1;
          setStatus(job, 'generating_token', `Đang lấy token (${activeTabCount} tab song song): xong ${doneCount}/${targets.length} trang…`);
        } catch (e) {
          if (!job.browser) throw e;
          try { DEPS.log('[pages] Lỗi xử lý trang ' + pageId + ': ' + ((e && e.message) || e)); } catch (_) {}
          results[myIdx] = { pageId, token: null };
          doneCount += 1;
        }
      }
    })
  );

  // Đóng các tab worker phụ sau khi hoàn tất
  for (let i = 1; i < workerTabs.length; i++) {
    try { await workerTabs[i].close(); } catch (_) {}
  }

  const finalResults = results.filter(Boolean);

  // Cập nhật token vào pages.json + bản ghi app mới nhất
  const allPages = DEPS.listPages(job.uid);
  for (const r of finalResults) {
    if (!r.token) continue;
    const p = allPages.find((x) => x.pageId === r.pageId);
    if (p) p.token = r.token;
    else allPages.push({ pageId: r.pageId, name: 'Trang ' + r.pageId, token: r.token, connectedAt: new Date().toISOString() });
  }
  DEPS.savePages(job.uid, allPages);
  const latest = DEPS.appGetLatest(job.uid);
  if (latest && latest.appId === job.appId) {
    DEPS.appUpdate(job.uid, job.appId, { pages: allPages });
  }

  // Đăng ký webhook qua Graph ngay với token vừa lấy — chạy 10 luồng song song
  const subResults = [];
  const tokenResults = finalResults.filter((r) => r.token);
  let subCursor = 0;
  setStatus(job, 'subscribing', `Đang đăng ký webhook qua Graph cho ${tokenResults.length} trang…`);
  await Promise.all(Array.from({ length: Math.min(10, Math.max(1, tokenResults.length)) }, async () => {
    while (subCursor < tokenResults.length && job.browser) {
      const r = tokenResults[subCursor];
      subCursor += 1;
      const sub = await graphSubscribePage(r.pageId, r.token);
      subResults.push({ pageId: r.pageId, ...sub });
      try { DEPS.log(`[subscribe] Graph ${r.pageId}: ${sub.ok ? 'OK' : 'FAIL - ' + sub.reason}`); } catch (_) {}
    }
  }));

  const okCount = finalResults.filter((r) => r.token).length;
  if (okCount === 0) {
    throw new Error(
      `Không lấy được token cho Fanpage (${targets.join(', ')}). Trang chưa có trong bảng token của App ${job.appId} hoặc tài khoản không còn quyền quản trị trang này.`
    );
  }
  const summary = finalResults.map((r) => {
    const p = allPages.find((x) => x.pageId === r.pageId);
    const nm = p ? p.name : r.pageId;
    return `${nm}${r.token ? ' ✓' : ' (không lấy được token)'}`;
  }).join(', ');
  let successMsg = `Đã cấu hình ${targets.length} trang — lấy được token cho ${okCount}/${targets.length}: ${summary}.`;
  const subFail = subResults.filter((s) => !s.ok);
  if (subFail.length) {
    successMsg += ` ⚠️ KHÔNG đăng ký được webhook qua Graph cho: ${subFail.map((s) => `${s.pageId} (${s.reason})`).join('; ')}. `
      + 'Token thiếu quyền pages_manage_metadata — Meta sẽ không đẩy tin khách realtime. '
      + 'Tin vẫn về qua watcher 10s; nếu cần realtime, chạy lại và đảm bảo tick quyền pages_manage_metadata khi dialog token hiện ra.';
  } else if (subResults.length) {
    successMsg += ' Webhook Graph đã đăng ký cho tất cả page có token ✓';
  }
  setStatus(job, 'success', successMsg);
  DEPS.recordRun('success', successMsg);
  closeBrowser(job);
}

async function subscribePageFields(job, page, pageId) {
  const log = (m) => { try { DEPS.log('[subscribe] ' + m); } catch (_) {} };
  const clicked = await page
    .evaluate((pageId) => {
      const visible = (el) => el && el.offsetParent !== null;
      const rows = [...document.querySelectorAll('tbody tr[role="row"]')];
      const row = rows.find((r) => {
        const s = r.querySelector('span[label]');
        return s && s.getAttribute('label') === pageId;
      });
      if (!row) return 'no-row';
      const btn = [...row.querySelectorAll('[role="button"], button')]
        .find((b) => /(?:thêm đăng ký|add subscription|đăng ký|subscribe)/i.test((b.innerText || '').trim())
          && !/(?:đã đăng ký|subscribed$)/i.test((b.innerText || '').trim()));
      if (!btn) return 'no-button'; // đã đăng ký hết hoặc nút không còn
      btn.scrollIntoView({ block: 'center' });
      const o = { bubbles: true, cancelable: true, view: window };
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        btn.dispatchEvent(new MouseEvent(t, o));
      }
      return 'clicked';
    }, pageId)
    .catch(() => 'error');
  log('nút Add subscription: ' + clicked + ' (page ' + pageId + ')');
  if (clicked !== 'clicked') return; // không có nút → có thể đã đăng ký, bỏ qua

  // Đợi hộp thoại Edit Page Subscriptions xuất hiện (poll mỗi 250ms, tối đa 3s thay vì sleep cứng 2.5s)
  for (let w = 0; w < 12; w++) {
    await sleep(250);
    const hasBoxes = await page.evaluate(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
      return [...document.querySelectorAll('[role="checkbox"], input[type="checkbox"]')].filter(vis).length >= 3;
    }).catch(() => false);
    if (hasBoxes) break;
  }

  // Tick theo DOM thật của dialog "Edit Page Subscriptions": checkbox là
  // div[role=checkbox] (aria-checked), KHÔNG phải <input> — và text của hàng
  // là tên field kỹ thuật (messages, message_reads...). Quét mọi checkbox,
  // khớp CHÍNH XÁC text hàng rồi click đúng phần tử checkbox.
  // Tick bằng CLICK CHUỘT THẬT qua CDP (page.mouse.click theo tọa độ) —
  // dispatch MouseEvent bị React của dialog mới bỏ qua komplett (báo lỗi
  // 2026-10-06: không tick, không Confirm). Trusted click thì không chối được.
  const layout = await page
    .evaluate((fields) => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
      const center = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; };
      // Container dialog: đi lên từ nút Confirm tới tổ tiên chứa >= 10 checkbox
      // (không phụ thuộc role=dialog — dialog mới của FB có khi không có role).
      let scope = null;
      const btns = [...document.querySelectorAll('[role="button"], button')].filter(vis);
      const confirmBtn = btns.find((b) => /^(?:confirm|xác nhận)$/i.test((b.innerText || '').trim()));
      if (confirmBtn) {
        let node = confirmBtn;
        for (let i = 0; i < 14 && node; i++) {
          if (node.querySelectorAll('[role="checkbox"], input[type="checkbox"]').length >= 10) { scope = node; break; }
          node = node.parentElement;
        }
      }
      if (!scope) scope = [...document.querySelectorAll('[role="dialog"]')].find(vis) || document;
      const boxes = [...scope.querySelectorAll('[role="checkbox"], input[type="checkbox"]')].filter(vis);
      const rowTextOf = (b) => {
        const lab = b.closest('label');
        if (lab && (lab.innerText || '').trim()) return (lab.innerText || '').trim();
        for (const up of [b.parentElement, b.parentElement?.parentElement, b.parentElement?.parentElement?.parentElement]) {
          if (!up) continue;
          const t = (up.innerText || '').trim().split('\n')[0].trim();
          if (t) return t;
        }
        return '';
      };
      const isOn = (b) => (b.tagName === 'INPUT') ? b.checked : b.getAttribute('aria-checked') === 'true';
      const targets = [];
      for (const f of fields) {
        const b = boxes.find((x) => rowTextOf(x) === f);
        if (b) targets.push({ field: f, ...center(b), on: isOn(b) });
      }
      return { targets, confirm: confirmBtn ? center(confirmBtn) : null, boxCount: boxes.length };
    }, PAGE_FIELDS.slice())
    .catch(() => ({ targets: [], confirm: null, boxCount: 0 }));
  log('layout dialog: boxCount=' + layout.boxCount + ', targets=' + layout.targets.map((t) => t.field + (t.on ? '(on)' : '')).join(', ') + ', coConfirm=' + Boolean(layout.confirm));

  for (const t of layout.targets.filter((x) => !x.on)) {
    await page.mouse.click(t.x, t.y).catch(() => {});
    await sleep(220);
  }

  // Xác minh trạng thái THẬT sau khi click
  await sleep(450);
  const verified = await page
    .evaluate((fields) => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
      const dlg = [...document.querySelectorAll('[role="dialog"]')].find(vis);
      const scope = dlg || document;
      const boxes = [...scope.querySelectorAll('[role="checkbox"], input[type="checkbox"]')].filter(vis);
      const rowTextOf = (b) => {
        const lab = b.closest('label');
        if (lab && (lab.innerText || '').trim()) return (lab.innerText || '').trim();
        for (const up of [b.parentElement, b.parentElement?.parentElement, b.parentElement?.parentElement?.parentElement]) {
          if (!up) continue;
          const t = (up.innerText || '').trim().split('\n')[0].trim();
          if (t) return t;
        }
        return '';
      };
      const isOn = (b) => (b.tagName === 'INPUT') ? b.checked : b.getAttribute('aria-checked') === 'true';
      const result = {};
      for (const f of fields) {
        const box = boxes.find((b) => rowTextOf(b) === f);
        if (box) result[f] = isOn(box);
      }
      return result;
    }, PAGE_FIELDS.slice())
    .catch(() => ({}));
  log('trạng thái sau tick: ' + JSON.stringify(verified));

  // Còn trường chưa bật thật sự → nhờ user tick tay trong Chrome rồi bấm Xong trong CRM
  const missingFields = PAGE_FIELDS.filter((f) => verified[f] === false);
  if (missingFields.length) {
    setStatus(job, 'subscribe_manual',
      'Không tự tick được các trường: ' + missingFields.join(', ') + '. Hãy tick trong Chrome rồi bấm "Xong" bên dưới.');
    await waitRegisterInput(job, 'subscribeDone', 600000, 'Không nhận được xác nhận tick webhook trong 10 phút.');
    log('user xác nhận đã tick tay cho: ' + missingFields.join(', '));
  }

  // Bấm Confirm bằng chuột thật (tọa độ mới nhất — dialog có thể render lại)
  const confirmPos = await page
    .evaluate(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
      const btn = [...document.querySelectorAll('[role="button"], button')].filter(vis)
        .find((b) => /^(?:confirm|xác nhận)$/i.test((b.innerText || '').trim()));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })
    .catch(() => null);
  if (confirmPos) {
    await page.mouse.click(confirmPos.x, confirmPos.y).catch(() => {});
    log('đã click Confirm tại ' + confirmPos.x + ',' + confirmPos.y);
  } else {
    await clickWhenEnabled(page, CONFIRM_SUBSCRIBE_RE, 20000);
  }
  await sleep(900);
  // Đóng dialog nếu còn
  await clickMatching(page, '^(?:đóng|close|x)$', '[role="button"], button');
  await sleep(350);
}

const TOKEN_LIKE = /^[A-Za-z0-9_-]{40,}$/;

const TOKEN_REQUIRED_PERMISSIONS = ['pages_manage_metadata'];

async function tickTokenPermissions(page) {
  const layout = await page
    .evaluate((permissions) => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
      const dlg = [...document.querySelectorAll('[role="dialog"]')].find(vis);
      const scope = dlg || document;
      const boxes = [...scope.querySelectorAll('[role="checkbox"], input[type="checkbox"]')].filter(vis);
      const rowTextOf = (b) => {
        const lab = b.closest('label');
        if (lab && (lab.innerText || '').trim()) return (lab.innerText || '').trim();
        for (const up of [b.parentElement, b.parentElement?.parentElement, b.parentElement?.parentElement?.parentElement]) {
          if (!up) continue;
          const t = (up.innerText || '').trim().split('\n')[0].trim();
          if (t) return t;
        }
        return '';
      };
      const isOn = (b) => (b.tagName === 'INPUT') ? b.checked : b.getAttribute('aria-checked') === 'true';
      const targets = [];
      for (const f of permissions) {
        const b = boxes.find((x) => /pages_manage_metadata/i.test(rowTextOf(x)));
        if (b) {
          const r = b.getBoundingClientRect();
          targets.push({ field: f, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), on: isOn(b) });
        }
      }
      return targets;
    }, TOKEN_REQUIRED_PERMISSIONS.slice())
    .catch(() => []);
  for (const t of layout.filter((x) => !x.on)) {
    await page.mouse.click(t.x, t.y).catch(() => {});
    await sleep(400);
  }
  return layout;
}

async function graphSubscribePage(pageId, token) {
  try {
    const res = await fetch(`https://graph.facebook.com/v21.0/${pageId}/subscribed_apps`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subscribed_fields: 'messages,messaging_postbacks,message_reads,message_deliveries,message_reactions,messaging_referrals',
        access_token: token,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (data.error) return { ok: false, reason: (data.error.error_data?.message || data.error.message || 'Graph lỗi không rõ') };
    return { ok: true, reason: '' };
  } catch (e) {
    return { ok: false, reason: (e && e.message) || 'fetch lỗi' };
  }
}

async function generatePageToken(job, page, pageId) {
  const log = (m) => { try { DEPS.log('[token] ' + m); } catch (_) {} };
  const valid = (t) => !!t && TOKEN_LIKE.test((t || '').trim());

  // Cài bẫy clipboard + copy TRƯỚC khi mở dialog
  await page
    .evaluate(() => {
      window.__capturedToken = null;
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText = async (t) => {
            window.__capturedToken = (t || '').trim();
          };
          if (navigator.clipboard.write) {
            navigator.clipboard.write = async (data) => {
              try {
                const blob = data && data[0];
                if (blob) window.__capturedToken = (await blob.text()).trim();
              } catch { /* bỏ qua */ }
            };
          }
        }
      } catch { /* bỏ qua */ }
      if (!window.__crmCopyHooked) {
        window.__crmCopyHooked = true;
        document.addEventListener('copy', (e) => {
          try {
            const t = e.clipboardData ? e.clipboardData.getData('text') : '';
            if (t && t.trim().length > 20) window.__capturedToken = t.trim();
          } catch { /* bỏ qua */ }
        });
      }
    })
    .catch(() => {});

  const genPos = await page
    .evaluate((pageId) => {
      const rows = [...document.querySelectorAll('tbody tr[role="row"]')];
      const row = rows.find((r) => {
        const s = r.querySelector('span[label]');
        return s && s.getAttribute('label') === pageId;
      });
      if (!row) return null;
      const btn = [...row.querySelectorAll('[role="button"], button')]
        .find((b) => /^(tạo|generate|create)$/i.test((b.innerText || '').trim()));
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      const o = { bubbles: true, cancelable: true, view: window };
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        btn.dispatchEvent(new MouseEvent(t, o));
      }
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    }, pageId)
    .catch(() => null);
  if (!genPos) {
    log('Không tìm thấy nút Tạo/Generate cho trang ' + pageId);
    return null;
  }
  await sleep(450);

  // Chờ dialog xuất hiện; nếu cú click DOM chưa mở dialog thì click chuột thật qua CDP
  const hasDialogNow = await page.evaluate(() => {
    return [...document.querySelectorAll('[role="dialog"]')].some((d) => d.offsetParent !== null || d.getClientRects().length > 0);
  }).catch(() => false);
  if (!hasDialogNow) {
    await page.mouse.click(genPos.x, genPos.y).catch(() => {});
    for (let w = 0; w < 8; w++) {
      await sleep(250);
      const okDlg = await page.evaluate(() => {
        return [...document.querySelectorAll('[role="dialog"]')].some((d) => d.offsetParent !== null || d.getClientRects().length > 0);
      }).catch(() => false);
      if (okDlg) break;
    }
  }

  // Vòng lặp chờ dialog Token Generation, tick quyền (nếu có), tick "Tôi hiểu / I understand" và đọc token
  let token = null;
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline && !valid(token)) {
    if (await passwordVisible(page)) {
      await askPassword(job, page);
      continue;
    }

    // 1. Nếu có dialog chọn quyền (pages_manage_metadata + nút Generate Token)
    await tickTokenPermissions(page);
    const permGenBtn = await page
      .evaluate(() => {
        const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
        const btn = [...document.querySelectorAll('[role="button"], button')].filter(vis)
          .find((b) => /^(?:generate token|generate access token|tạo mã truy cập|tạo mã)$/i.test((b.innerText || '').trim()));
        if (!btn) return null;
        try { btn.click(); } catch (_) {}
        const r = btn.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })
      .catch(() => null);
    if (permGenBtn) {
      await page.mouse.click(permGenBtn.x, permGenBtn.y).catch(() => {});
      await sleep(750);
    }

    // 2. Tick "Tôi hiểu / I understand" bằng cả DOM click lẫn click chuột thật qua CDP
    const understandTarget = await page
      .evaluate(() => {
        if (!document.body) return null;
        const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
        const center = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; };
        const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter(vis);
        const scope = dlgs.length ? dlgs[dlgs.length - 1] : document.body;
        if (!scope || typeof scope.querySelectorAll !== 'function') return null;

        // Tìm label hoặc phần tử chứa "Tôi hiểu" / "I understand"
        const cands = [...scope.querySelectorAll('label, span, div')]
          .filter((el) => vis(el) && /^(?:tôi hiểu|i understand)$/i.test((el.innerText || '').trim()));
        for (const el of cands) {
          const lb = el.closest('label') || el;
          const input = lb.querySelector('input[type="checkbox"], [role="checkbox"]')
            || (lb.getAttribute && lb.getAttribute('for') ? document.getElementById(lb.getAttribute('for')) : null)
            || scope.querySelector('input[type="checkbox"], [role="checkbox"]');
          const alreadyChecked = input
            ? (input.checked === true || input.getAttribute('aria-checked') === 'true')
            : false;
          if (!alreadyChecked) {
            try { if (input) input.click(); } catch (_) {}
            try { lb.click(); } catch (_) {}
            return { needMouse: true, pos: center(input && vis(input) ? input : lb) };
          }
          return { needMouse: false, alreadyChecked: true };
        }
        return null;
      })
      .catch(() => null);

    if (understandTarget && understandTarget.needMouse && understandTarget.pos) {
      await page.mouse.click(understandTarget.pos.x, understandTarget.pos.y).catch(() => {});
      await sleep(350);
    }

    // 3. Bấm "Sao chép / Copy" nếu đã mở khóa
    const copyPos = await page
      .evaluate(() => {
        if (!document.body) return null;
        const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
        const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter(vis);
        const scope = dlgs.length ? dlgs[dlgs.length - 1] : document.body;
        if (!scope || typeof scope.querySelectorAll !== 'function') return null;
        const btn = [...scope.querySelectorAll('[role="button"], button')].filter(vis)
          .find((b) => /^(?:sao chép|copy)$/i.test((b.innerText || '').trim())
            && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
        if (!btn) return null;
        try { btn.click(); } catch (_) {}
        const r = btn.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })
      .catch(() => null);
    if (copyPos) {
      await page.mouse.click(copyPos.x, copyPos.y).catch(() => {});
      await sleep(300);
    }

    // 4. Đọc token từ clipboard hook hoặc trực tiếp từ input/DOM của dialog
    token = await page
      .evaluate(() => {
        if (window.__capturedToken && /^EA[A-Za-z0-9_-]{30,}$/.test(window.__capturedToken.trim())) {
          return window.__capturedToken.trim();
        }
        const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter((x) => x.offsetParent || x.getClientRects().length > 0);
        const scopes = (dlgs.length ? [...dlgs.reverse(), document.body] : [document.body]).filter(Boolean);
        for (const scope of scopes) {
          const inputs = [...scope.querySelectorAll('input, textarea')]
            .map((i) => (i.value || '').trim())
            .filter((v) => v.length > 40 && /^[A-Za-z0-9_-]+$/.test(v));
          if (inputs.length) return inputs[0];
          const m = (scope.innerText || '').match(/EA[A-Za-z0-9_-]{80,}/);
          if (m) return m[0];
        }
        return null;
      })
      .catch(() => null);

    if (valid(token)) {
      token = token.trim();
      break;
    }
    await sleep(400);
  }

  if (!valid(token)) {
    await page.screenshot({ path: path.join(DEPS.dataDir, `token-debug-${pageId}.png`) }).catch(() => {});
  }

  // Đóng dialog ("Done / Xong / Đóng / Close")
  const closePos = await page
    .evaluate(() => {
      if (!document.body) return null;
      const vis = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
      const dlgs = [...document.querySelectorAll('[role="dialog"]')].filter(vis);
      const scope = dlgs.length ? dlgs[dlgs.length - 1] : document.body;
      if (!scope || typeof scope.querySelectorAll !== 'function') return null;
      const btn = [...scope.querySelectorAll('[role="button"], button')].filter(vis)
        .find((b) => /^(?:done|xong|đóng|close|đã hiểu|got it|ok)$/i.test((b.innerText || '').trim()));
      if (!btn) return null;
      try { btn.click(); } catch (_) {}
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })
    .catch(() => null);
  if (closePos) {
    await page.mouse.click(closePos.x, closePos.y).catch(() => {});
  } else {
    await clickMatching(page, '^(?:đóng|close|đã hiểu|got it|ok|x|done|xong)$', '[role="button"], button');
  }
  await sleep(350);
  log('Kết quả lấy token trang ' + pageId + ': ' + (valid(token) ? 'OK' : 'FAIL'));
  return valid(token) ? token.trim() : null;
}

module.exports = {
  PAGE_FIELDS,
  startPageSetup,
  runPageSetup,
  subscribePageFields,
  graphSubscribePage,
  generatePageToken,
};
