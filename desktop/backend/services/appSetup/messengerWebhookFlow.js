const path = require('path');
const {
  DEPS,
  PAGE_FIELDS,
  setStatus,
  errorShot,
  ensureLoggedInDevelopersPage,
  waitRegisterInput,
  sleep,
} = require('./chromeRunner');
const {
  SAVE_WEBHOOK_RE,
  CONFIRM_SUBSCRIBE_RE,
  typeIntoTaggedInput,
  clickMatching,
  passwordVisible,
  dismissPopups,
  askPassword,
  askPasswordOnce,
  clickWhenEnabled,
} = require('./domHelpers');

async function setupMessenger(job, page, appId) {
  const webhookUrl = job.webhookUrl || 'http://localhost:3000/webhook';
  const verifyToken = DEPS.getOrCreateVerifyToken();

  setStatus(job, 'adding_messenger', 'Đang mở dashboard và thêm sản phẩm Messenger…');
  if (!new RegExp(`/apps/${appId}(/|$|\\?)`).test(page.url() || '')) {
    await page.goto(`https://developers.facebook.com/apps/${appId}/dashboard/`, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  }

  // Bấm "Thiết lập / Set up" của Messenger ngay khi xuất hiện (không chờ 8s selector cũ,
  // không sleep 6s + waitForNavigation 90s gây treo sau khi bấm Set up).
  const setupDeadline = Date.now() + 18000;
  let clickedSetUp = false;
  while (Date.now() < setupDeadline) {
    if (/\/messenger(\/|$|\?)/i.test(page.url() || '')) break;
    await dismissPopups(page);
    const step = await page
      .evaluate(() => {
        if (!document.body) return { state: 'waiting' };
        const vis = (el) => el && (el.offsetParent !== null || el.getClientRects().length > 0);
        const fireClick = (el) => {
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          const o = { bubbles: true, cancelable: true, view: window };
          for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            el.dispatchEvent(new MouseEvent(t, o));
          }
          try { el.click(); } catch (_) {}
          return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
        };

        // Đã sang màn cài đặt Messenger (có heading Đặt cấu hình webhook / Configure webhooks)
        const hasWebhookHeading = [...document.querySelectorAll('[role="heading"], h1, h2, h3')]
          .some((h) => vis(h) && /đặt cấu hình webhook|configure webhooks|tạo mã truy cập|generate access token/i.test((h.innerText || '').trim()));
        if (hasWebhookHeading) return { state: 'ready' };

        const directLink = document.querySelector('a[href*="product_route=messenger"], a[href*="/messenger/"]');
        if (directLink && vis(directLink)) {
          const pos = fireClick(directLink);
          return { state: 'clicked', ...pos };
        }

        const btns = [...document.querySelectorAll('[role="button"], button, a')]
          .filter((b) => vis(b) && /^(set up|thiết lập)$/i.test(String(b.innerText || '').replace(/[\u200b\ufeff]/g, '').trim()));
        for (const b of btns) {
          let anc = b;
          for (let up = 0; up < 10 && anc && anc !== document.body; up++) {
            anc = anc.parentElement;
            if (!anc) break;
            const text = anc.innerText || '';
            if (/instagram|whatsapp/i.test(text)) break; // đi quá phạm vi card
            if (/messenger/i.test(text)) {
              const pos = fireClick(b);
              return { state: 'clicked', ...pos };
            }
          }
        }
        return { state: 'waiting' };
      })
      .catch(() => ({ state: 'waiting' }));

    if (step.state === 'ready') break;
    if (step.state === 'clicked') {
      clickedSetUp = true;
      setStatus(job, 'adding_messenger', 'Đã bấm Thiết lập Messenger — chuyển ngay sang cấu hình Webhook…');
      // Chờ Meta thêm sản phẩm & tự chuyển sang /messenger (poll mỗi 250ms, tối đa 6.5s):
      // Hễ URL đổi sang /messenger hoặc hiện mục webhook là điền ngay lập tức!
      const transitionDeadline = Date.now() + 6500;
      let retryMouseClicked = false;
      const clickedAt = Date.now();
      while (Date.now() < transitionDeadline) {
        if (/\/messenger(\/|$|\?)/i.test(page.url() || '')) break;
        const readyNow = await page.evaluate(() => {
          if (!document.body) return false;
          return /đặt cấu hình webhook|configure webhooks|url gọi lại|callback url/i.test(document.body.innerText || '');
        }).catch(() => false);
        if (readyNow) break;
        if (!retryMouseClicked && Date.now() - clickedAt > 1400 && step.x && step.y && !/\/messenger(\/|$|\?)/i.test(page.url() || '')) {
          retryMouseClicked = true;
          await page.mouse.click(step.x, step.y).catch(() => {});
        }
        await sleep(250);
      }
      break;
    }
    await sleep(300);
  }

  // Đảm bảo đang ở trang cấu hình Messenger (URL thật: messenger_api_settings)
  if (!/\/messenger(\/|$|\?)/i.test(page.url() || '')) {
    await page.goto(`https://developers.facebook.com/apps/${appId}/messenger/messenger_api_settings/`, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  }

  setStatus(job, 'filling_webhook', 'Đang điền URL gọi lại & mã xác minh webhook…');
  const r = await pollAndFillWebhook(page, webhookUrl, verifyToken);
  if (!r.done) {
    await errorShot(page, 'sync-error.png');
    throw new Error('Không điền được webhook: ' + (r.reason || 'không rõ') + '. Hãy kiểm tra cửa sổ Chrome.');
  }

  // Nếu URL trùng giá trị cũ, nút "Xác minh và lưu" sẽ bị khóa — webhook đã lưu từ trước
  const canSave = await page
    .evaluate(() => {
      const btns = [...document.querySelectorAll('[role="button"], button')]
        .filter((b) => /^(xác minh và lưu|verify and save)$/i.test((b.innerText || '').trim()));
      const b = btns[btns.length - 1];
      return !!b && b.getAttribute('aria-disabled') !== 'true'
        && (b.offsetParent !== null || b.getClientRects().length > 0);
    })
    .catch(() => false);

  let saveNote = 'Webhook đã được lưu từ trước (URL trùng khớp) — không cần lưu lại. ';
  let errDialog = null;
  if (canSave) {
    setStatus(job, 'saving_webhook', 'Đang bấm "Xác minh và lưu"…');
    const saved = await clickWhenEnabled(page, SAVE_WEBHOOK_RE, 20000);
    if (!saved) {
      await errorShot(page, 'sync-error.png');
      throw new Error('Nút "Xác minh và lưu" không bật được — Facebook có thể yêu cầu URL https public. Hãy kiểm tra Chrome.');
    }

    // Đợi Facebook xác minh webhook thông minh (poll mỗi 400ms thay vì sleep cứng 20s):
    // Hễ nút "Xác minh và lưu" biến mất/khóa lại (đã lưu xong) hoặc báo lỗi là đi tiếp ngay!
    await sleep(1200);
    const verifyDeadline = Date.now() + 9000;
    while (Date.now() < verifyDeadline) {
      const verifyState = await page
        .evaluate(() => {
          const vis = (el) => el && (el.offsetParent !== null || el.getClientRects().length > 0);
          const d = [...document.querySelectorAll('[role="dialog"]')].find(vis);
          const dt = d ? d.innerText || '' : '';
          if (/không thể|could not|unable to|failed|không xác minh/i.test(dt)) {
            return { done: true, err: dt.slice(0, 150) };
          }
          const saveBtns = [...document.querySelectorAll('[role="button"], button')]
            .filter((b) => vis(b) && /^(xác minh và lưu|verify and save)$/i.test((b.innerText || '').trim()));
          const activeSave = saveBtns.find((b) => b.getAttribute('aria-disabled') !== 'true' && !b.disabled);
          if (!activeSave) {
            return { done: true, err: null };
          }
          return { done: false, err: null };
        })
        .catch(() => ({ done: false, err: null }));
      if (verifyState.done) {
        errDialog = verifyState.err;
        break;
      }
      await sleep(400);
    }
    saveNote = errDialog
      ? `Facebook chưa xác minh được webhook (${errDialog.replace(/\n/g, ' ').slice(0, 120)}…) — kiểm tra URL public. `
      : 'Đã bấm "Xác minh và lưu" — Facebook xác minh thành công. ';
  }
  await page.screenshot({ path: path.join(DEPS.dataDir, 'sync-last.png') }).catch(() => {});

  /* ---- Giai đoạn 3: kết nối trang & đồng bộ danh sách fanpage ---- */
  setStatus(job, 'connecting_pages', 'Đang kết nối trang Facebook (mục "Tạo mã truy cập")…');
  // Mở rộng card "Tạo mã truy cập" nếu đang thu gọn (nút "Xem thêm")
  for (let i = 0; i < 6; i++) {
    const st = await expandCard(page, 'tạo mã truy cập|generate access token');
    if (st !== 'no-heading') break;
    await sleep(450);
  }
  await connectPagesFlow(job, page);

  setStatus(job, 'syncing_pages', 'Đang đồng bộ danh sách trang về CRM…');
  const pages = await syncPageTable(job, page);
  const pageSummary = pages.map((p) => `${p.name} (${p.pageId})`).join(', ');

  const successMsg =
    saveNote +
    (pages.length
      ? `Đã đồng bộ ${pages.length} trang: ${pageSummary}. `
      : 'Không có trang nào được kết nối. ') +
    `Webhook: ${webhookUrl} • Mã xác minh ${verifyToken}.`;
  DEPS.recordRun('success', successMsg);
  return { pages, note: saveNote };
}

const OAUTH_STEP_RES = [
  '^(?:tiếp tục|continue)$',
  '^(?:cho phép|allow|ok|đồng ý)$',
  '^(?:lưu|save)$',
  '^(?:xong|done|finish)$',
  '^(?:đã hiểu|got it)$',
];

async function connectPagesFlow(job, page, options = {}) {
  const forceReconnect = Boolean(options && options.forceReconnect);
  // Bảng trang đã hiện → đã kết nối từ trước, bỏ qua OAuth (trừ khi forceReconnect để thêm trang bị thiếu)
  if (!forceReconnect) {
    const hasTable = await page
      .evaluate(() => !!document.querySelector('tbody tr[role="row"] span[label]'))
      .catch(() => false);
    if (hasTable) return;
  }

  // Bấm "Kết nối" hoặc "Thêm hoặc gỡ trang" (mục 2. Tạo mã truy cập) — có thể cần cuộn xuống nên poll
  const buttonPattern = forceReconnect
    ? '^(?:thêm hoặc gỡ trang|thêm trang|chỉnh sửa trang|kết nối|add or remove pages|add pages|edit access|connect)$'
    : '^(?:kết nối|connect)$';
  const deadline = Date.now() + 45000;
  let clicked = false;
  while (Date.now() < deadline && !clicked) {
    clicked = await clickMatching(page, buttonPattern, '[role="button"], button, a[role="button"]');
    if (!clicked) await sleep(1500);
  }
  if (!clicked) {
    await errorShot(page, 'sync-error.png');
    throw new Error(
      forceReconnect
        ? 'Không thấy nút "Thêm hoặc gỡ trang" / "Kết nối" trong mục "Tạo mã truy cập". Hãy kiểm tra Chrome.'
        : 'Không thấy nút "Kết nối" trong mục "Tạo mã truy cập". Hãy kiểm tra Chrome.'
    );
  }

  // Chờ popup OAuth (thường mở cửa sổ mới; nếu điều hướng tại chỗ thì dùng chính trang đó)
  const popup = await waitOAuthPopup(job, page, 25000);
  const dlg = popup || page;
  await driveOAuthSteps(job, dlg);

  // Popup có thể hiện "Đã hiểu" trên trang chính sau khi đóng — bấm nếu còn
  await clickMatching(page, '^(?:đã hiểu|got it)$', '[role="button"], button');
  await sleep(2000);
}

async function waitOAuthPopup(job, mainPage, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = (job.popups || []).find(
      (x) => !x.isClosed() && /dialog\/oauth|facebook\.com\/v\d+\.\d+\/dialog|dialog\/oauth/.test(x.url() || ''),
    );
    if (p) return p;
    if (/dialog\/oauth/.test(mainPage.url() || '')) return null; // dialog mở ngay trên trang chính
    await sleep(800);
  }
  return null;
}

async function driveOAuthSteps(job, dlg) {
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    if (dlg.isClosed()) return; // popup tự đóng khi xong
    if (await passwordVisible(dlg)) {
      await askPassword(job, dlg);
      continue;
    }
    let clicked = false;
    for (const re of OAUTH_STEP_RES) {
      if (await clickMatching(dlg, re, '[role="button"], button')) { clicked = true; break; }
    }
    if (clicked) { await sleep(2500); continue; }
    await sleep(1500);
  }
}

async function extractPageRows(page) {
  return page
    .evaluate(() => {
      const rows = [...document.querySelectorAll('tbody tr[role="row"]')];
      return rows.map((r) => {
        const idEl = r.querySelector('span[label]');
        const pageId = idEl ? idEl.getAttribute('label') : null;
        const firstCell = r.querySelector('td');
        let name = null;
        if (firstCell) {
          for (const d of firstCell.querySelectorAll('div')) {
            const t = (d.innerText || '').trim().split('\n')[0];
            if (t && !/^\d+$/.test(t)) { name = t; break; }
          }
        }
        const tokenMatch = (r.innerText || '').match(/EA[A-Za-z0-9_-]{30,}/);
        return { pageId, name, token: tokenMatch ? tokenMatch[0] : null };
      }).filter((p) => p.pageId);
    })
    .catch(() => []);
}

async function syncPageTable(job, page) {
  // Chờ bảng trang xuất hiện (card đã mở rộng từ trước)
  const deadline = Date.now() + 90000;
  const rows = [];
  let noPagesSeen = 0;
  let stable = 0; // số vòng liên tiếp không thêm trang mới — đủ 2 vòng mới kết luận
  while (Date.now() < deadline) {
    // Nếu bị văng khỏi trang settings (bấm nhầm link/điều hướng) → quay lại
    const onSettings = await page
      .evaluate(() => /messenger_api_settings|\/messenger\//.test(location.href) && !/developers\.facebook\.com\/apps\/?$/.test(location.href))
      .catch(() => false);
    if (!onSettings) {
      await page.goto(`https://developers.facebook.com/apps/${job.appId}/messenger/messenger_api_settings/`, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
      await expandCard(page, 'tạo mã truy cập|generate access token');
      await sleep(2000);
    }

    // Gộp dần: bảng có thể render lười từng dòng — thấy 1 dòng mà dừng ngay
    // là mất các page còn lại (báo lỗi 2026-10-05: 2 page chỉ thấy 1).
    const found = await extractPageRows(page);
    let grown = false;
    for (const r of found) {
      const prev = rows.find((x) => x.pageId === r.pageId);
      if (prev) {
        if (!prev.token && r.token) prev.token = r.token;
        if (!prev.name && r.name) prev.name = r.name;
      } else { rows.push(r); grown = true; }
    }
    if (rows.length) {
      stable = grown ? 0 : stable + 1;
      if (stable >= 2) break;
      await expandCard(page, 'tạo mã truy cập|generate access token');
      await sleep(2500);
      continue;
    }

    // App chưa kết nối trang nào → nút "Kết nối / Connect" hiển thị
    // (thấy ổn định 2 lần liên tiếp = chắc chắn chưa có trang → báo ngay, không chờ phí)
    const hasConnect = await page
      .evaluate(() => {
        const vis = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
        return [...document.querySelectorAll('[role="button"], button, a')]
          .some((b) => /^(?:kết nối|connect)$/i.test((b.innerText || '').trim()) && vis(b));
      })
      .catch(() => false);
    noPagesSeen = hasConnect ? noPagesSeen + 1 : 0;
    if (noPagesSeen >= 2) break;

    // có thể card lại thu gọn sau khi tải lại — mở lại nếu cần
    await expandCard(page, 'tạo mã truy cập|generate access token');
    await sleep(2500);
  }
  if (!rows.length) {
    await errorShot(page, 'sync-error.png');
    const msg = noPagesSeen >= 2
      ? 'App chưa kết nối trang Facebook nào. Hãy bấm nút "Connect" trong Chrome (mục 2. Generate access tokens) để kết nối các trang — xong chạy lại "Lấy token & Đăng ký".'
      : 'Không thấy danh sách trang sau khi kết nối. Hãy kiểm tra Chrome.';
    throw new Error(msg);
  }

  // Chỉ cào danh sách: pageId + tên trang (token sẽ làm ở bước sau)
  const clean = rows.map((r) => ({
    pageId: r.pageId,
    name: r.name || ('Trang ' + r.pageId),
    token: null,
    connectedAt: new Date().toISOString(),
  }));
  DEPS.upsertPages(job.uid, clean);
  return clean;
}

async function expandCard(page, headingSource) {
  return page
    .evaluate((headingSource) => {
      const re = new RegExp(headingSource, 'i');
      const h = [...document.querySelectorAll('[role="heading"], h1, h2, h3')]
        .find((x) => re.test((x.innerText || '').trim()));
      if (!h) return 'no-heading';
      let node = h;
      for (let i = 0; i < 10 && node; i++) {
        node = node.parentElement;
        if (!node) break;
        const btn = [...node.querySelectorAll('[role="button"][aria-controls]')]
          .find((b) => b.getAttribute('aria-expanded') === 'false');
        if (btn) {
          btn.scrollIntoView({ block: 'center' });
          const o = { bubbles: true, cancelable: true, view: window };
          for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            btn.dispatchEvent(new MouseEvent(t, o));
          }
          return 'expanded';
        }
      }
      return 'already-expanded';
    }, headingSource)
    .catch(() => 'error');
}

async function subscribeWebhookFieldsInCard(job, page) {
  const log = (m) => { try { DEPS.log('[fields-in-card] ' + m); } catch (_) {} };
  setStatus(job, 'subscribing_object', 'Đang mở rộng mục Webhooks (nút See more)…');
  for (let i = 0; i < 6; i++) {
    const st = await expandCard(page, 'đặt cấu hình webhook|configure webhooks');
    if (st !== 'no-heading') break;
    await sleep(1500);
  }
  await sleep(1500);
  // Tìm nút Đăng ký cho từng trưủng trong card (row nhỏ nhất chứa text field + nút Đăng ký)
  const targets = await page
    .evaluate((fields) => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
      const center = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; };
      const out = [];
      for (const f of fields) {
        const rows = [...document.querySelectorAll('tr, [role="row"], li, div')]
          .filter(vis)
          .filter((el) => (el.innerText || '').split('\n').some((l) => l.trim() === f));
        let pick = null;
        for (const row of rows) {
          const btn = [...row.querySelectorAll('[role="button"], button, a')].filter(vis)
            .find((b) => /^(?:đăng ký|subscribe)$/i.test((b.innerText || '').trim()));
          if (btn && (!pick || row.innerText.length < pick.row.innerText.length)) pick = { row, btn };
        }
        if (pick) out.push({ field: f, ...center(pick.btn) });
      }
      return out;
    }, PAGE_FIELDS.slice())
    .catch(() => []);
  log('nút Đăng ký tìm thấy: ' + (targets.map((t) => t.field).join(', ') || 'không có'));
  for (const t of targets) {
    await page.mouse.click(t.x, t.y).catch(() => {});
    await sleep(900);
  }
  // Xác minh: sau khi đăng ký, row chuyển sang nút “Hủy đăng ký”
  await sleep(1500);
  const done = await page
    .evaluate((fields) => {
      const vis = (el) => el && el.offsetParent !== null;
      const res = {};
      for (const f of fields) {
        const rows = [...document.querySelectorAll('tr, [role="row"], li, div')].filter(vis)
          .filter((el) => (el.innerText || '').split('\n').some((l) => l.trim() === f));
        const row = rows[rows.length - 1];
        if (!row) { res[f] = null; continue; }
        const unsub = [...row.querySelectorAll('[role="button"], button, a')].filter(vis)
          .find((b) => /^(?:hủy đăng ký|unsubscribe)$/i.test((b.innerText || '').trim()));
        res[f] = Boolean(unsub);
      }
      return res;
    }, PAGE_FIELDS.slice())
    .catch(() => ({}));
  log('trạng thái sau đăng ký: ' + JSON.stringify(done));
  const missing = PAGE_FIELDS.filter((f) => done[f] !== true);
  if (missing.length) {
    setStatus(job, 'subscribing_object', 'Chưa tự đăng ký được các trường: ' + missing.join(', ') + ' — có thể đăng ký tay trong Chrome mục Webhooks (nút Đăng ký của từng trưủng).');
  }
  return;
}

async function subscribeAppToPageObject(job, page) {
  const log = (m) => { try { DEPS.log('[webhooks] ' + m); } catch (_) {} };
  setStatus(job, 'subscribing_object', 'Đang đăng ký app với đối tượng Page (trang Webhooks)…');
  // Deep link ?view=page — vào THẲNG object Page (không có param là rơi object
  // khác → "vào sai trang", báo lỗi 2026-10-06).
  const webhooksUrl = 'https://developers.facebook.com/apps/' + job.appId + '/webhooks/?view=page';
  await page.goto(webhooksUrl, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
  await ensureLoggedInDevelopersPage(job, page, job.uid, webhooksUrl, null);
  await sleep(4000);

  // Trang hay tự mở dialog "Đặt cấu hình webhook" đè lên bảng trường → đóng nó
  // (bấm X trong dialog, nếu không được thì phím Escape)
  const closeConfigDialog = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const st = await page
        .evaluate(() => {
          const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
          const headings = [...document.querySelectorAll('h1, h2, h3, span, div')].filter(vis)
            .find((h) => /^đặt cấu hình webhook$/i.test((h.innerText || '').trim()));
          if (!headings) return 'no-dialog';
          // nút đóng: [aria-label*=đóng/Close] hoặc nút X đầu tiên trong dialog
          let node = headings;
          for (let i = 0; i < 12 && node; i++) {
            const x = [...node.querySelectorAll('[role="button"], button')].filter(vis)
              .find((b) => /(?:đóng|close)/i.test(b.getAttribute('aria-label') || '') || (b.innerText || '').trim() === '✕');
            if (x) { const r = x.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; }
            node = node.parentElement;
          }
          return 'no-close-btn';
        })
        .catch(() => 'error');
      if (st === 'no-dialog') { log('dialog Đặt cấu hình webhook: không có/đã đóng'); return true; }
      if (st === 'no-close-btn' || st === 'error') {
        await page.keyboard.press('Escape').catch(() => {});
        await sleep(1200);
        continue;
      }
      await page.mouse.click(st.x, st.y).catch(() => {});
      log('đã đóng dialog Đặt cấu hình webhook');
      await sleep(1500);
    }
    // chốt: Escape lần cuối rồi đo lại
    await page.keyboard.press('Escape').catch(() => {});
    await sleep(1000);
    const gone = await page.evaluate(() => ![...document.querySelectorAll('h1, h2, h3, span, div')]
      .some((h) => { const r = h.getBoundingClientRect(); return r.width > 1 && /^đặt cấu hình webhook$/i.test((h.innerText || '').trim()); })).catch(() => true);
    log('dialog Đặt cấu hình webhook sau khi đóng: ' + (gone ? 'đã tắt' : 'VẪN CÒN'));
    return gone;
  };
  await closeConfigDialog();

  const clickAt = async (pos, label) => {
    if (!pos) return false;
    await page.mouse.click(pos.x, pos.y).catch(() => {});
    log('click ' + label + ' tại ' + pos.x + ',' + pos.y);
    return true;
  };
  // Hỏi DOM: tọa độ phần tử object "Page" + trạng thái toggle + tọa độ nút toggle + số dòng trường hiển thị
  const scan = () => page
    .evaluate(() => {
      const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1; };
      const center = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }; };
      const out = { pageItem: null, unsubscribed: false, togglePos: null, fieldRows: [] };
      // 1) mục object "Page": nằm gần các object khác quen thuộc (User/Instagram/Permissions) để tránh trùng tên nơi khác
      const items = [...document.querySelectorAll('[role="menuitem"], [role="option"], [role="tab"], li, a, div')]
        .filter(vis)
        .filter((el) => /^(?:page|trang)$/i.test((el.innerText || '').trim()));
      const NAMES = /(?:user|instagram|permission|whatsapp|application|người dùng)/i;
      const item = items.find((el) => {
        let node = el.parentElement;
        for (let i = 0; i < 6 && node; i++) {
          if (NAMES.test(node.innerText || '')) return true;
          node = node.parentElement;
        }
        return false;
      }) || items[items.length - 1];
      if (item) out.pageItem = center(item);
      // 2) trạng thái đăng ký object: text "Đã hủy đăng ký"/"Đã đăng ký" + công tắc gần nó
      const body = document.body.innerText || '';
      const unsub = body.match(/đã hủy đăng ký|unsubscribed/i);
      const sub = body.match(/đã đăng ký|subscribed/i);
      out.unsubscribed = unsub ? true : (!sub && true);
      const sw = [...document.querySelectorAll('[role="switch"], [aria-checked]')]
        .filter(vis)
        .find((el) => {
          let node = el.parentElement;
          for (let i = 0; i < 5 && node; i++) {
            if (/đã (?:hủy )?đăng ký|subscribed/i.test(node.innerText || '')) return true;
            node = node.parentElement;
          }
          return false;
        });
      if (sw) out.togglePos = center(sw);
      // 3) dòng trường + nút "Đăng ký" chưa đăng ký
      for (const f of ['messages', 'messaging_postbacks', 'message_reads', 'message_deliveries', 'message_reactions']) {
        const cands = [...document.querySelectorAll('tr, [role="row"], li, div')]
          .filter(vis)
          .filter((el) => (el.innerText || '').split('\n').some((l) => l.trim() === f));
        const row = cands[cands.length - 1];
        if (!row) continue;
        const btn = [...row.querySelectorAll('[role="button"], button, a')]
          .filter(vis)
          .find((b) => /^(?:đăng ký|subscribe)$/i.test((b.innerText || '').trim()));
        if (btn) out.fieldRows.push({ field: f, ...center(btn) });
      }
      return out;
    })
    .catch(() => ({ pageItem: null, unsubscribed: false, togglePos: null, fieldRows: [] }));

  let s = await scan();
  log('scan: pageItem=' + Boolean(s.pageItem) + ' togglePos=' + Boolean(s.togglePos) + ' fieldRows=' + s.fieldRows.map((r) => r.field).join(','));
  if (!s.pageItem && !s.togglePos && !s.fieldRows.length) {
    setStatus(job, 'webhooks_manual',
      'Không nhận diện được trang Webhooks. Trong Chrome: app → Webhooks → chọn Page → bật đăng ký + đăng ký các trường messages, messaging_postbacks, message_reads — xong bấm "Xong" bên dưới.');
    await waitRegisterInput(job, 'webhooksDone', 600000, 'Không nhận được xác nhận đăng ký webhook trong 10 phút.');
    log('user xác nhận đã đăng ký tay');
    return;
  }
  // Chọn object Page nếu chưa thấy bảng trường
  if (!s.fieldRows.length && s.pageItem) {
    await clickAt(s.pageItem, 'object Page');
    await sleep(3500);
    s = await scan();
    log('scan sau khi chọn Page: togglePos=' + Boolean(s.togglePos) + ' fieldRows=' + s.fieldRows.length);
  }
  // Bật đăng ký object nếu đang hủy đăng ký
  if (!s.fieldRows.length && s.togglePos && s.unsubscribed) {
    await clickAt(s.togglePos, 'toggle đăng ký object');
    await sleep(4000);
    s = await scan();
  }
  // Đăng ký từng trường
  for (const r of s.fieldRows) {
    await clickAt(r, 'field ' + r.field);
    await sleep(900);
  }
  await page.screenshot({ path: path.join(DEPS.dataDir, 'webhooks-debug.png') }).catch(() => {});

  // Xác minh cuối: mọi trường phải chuyển "Hủy đăng ký" (nghĩa là đã đăng ký)
  const done = await page
    .evaluate(() => {
      const vis = (el) => el && el.offsetParent !== null;
      let ok = 0, missing = [];
      for (const f of ['messages', 'messaging_postbacks', 'message_reads', 'message_deliveries', 'message_reactions']) {
        const cands = [...document.querySelectorAll('tr, [role="row"], li, div')]
          .filter(vis)
          .filter((el) => (el.innerText || '').split('\n').some((l) => l.trim() === f));
        const row = cands[cands.length - 1];
        if (!row) { missing.push(f); continue; }
        const unsub = [...row.querySelectorAll('[role="button"], button, a')]
          .filter(vis)
          .find((b) => /^(?:hủy đăng ký|unsubscribe)$/i.test((b.innerText || '').trim()));
        if (unsub) ok++; else missing.push(f);
      }
      return { ok, missing };
    })
    .catch(() => ({ ok: 0, missing: ['all'] }));
  log('xác minh: ' + done.ok + '/5 trường đã đăng ký' + (done.missing.length ? ' — thiếu: ' + done.missing.join(',') : ''));
  if (done.ok < 3) {
    setStatus(job, 'webhooks_manual',
      'Chưa đăng ký đủ trường webhook (' + (done.missing.join(', ') || 'không rõ') + '). Hãy làm trong Chrome: app → Webhooks → Page → đăng ký các trường, xong bấm "Xong" bên dưới.');
    await waitRegisterInput(job, 'webhooksDone', 600000, 'Không nhận được xác nhận đăng ký webhook trong 10 phút.');
    log('user xác nhận đã đăng ký tay');
  }

  // QUAN TRỌNG: quay lại messenger_api_settings — các bước sau (cào bảng page,
  // lấy token) chạy trên trang này; thiếu bước quay lại là wizard đứng nhầm trang
  // (báo lỗi 2026-10-06: phải bấm điều hướng thủ công).
  setStatus(job, 'subscribing_object', 'Đã xong mục Webhooks — quay lại trang Cài đặt API Messenger…');
  await page.goto('https://developers.facebook.com/apps/' + job.appId + '/messenger/messenger_api_settings/', { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
  await sleep(2500);
  return;
}

async function pollAndFillWebhook(page, cbUrl, vToken) {
  const deadline = Date.now() + 60000;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const state = await page.evaluate(() => {
        if (!document.body) return { found: false };
        const isWebhookInput = (el) => {
          if (!el || el.disabled || el.readOnly) return false;
          const r = el.getBoundingClientRect();
          if (r.width < 50 || r.height < 14 || r.top < 80) return false;
          if (el.closest('header, nav, [role="banner"], [role="navigation"], [role="search"]')) return false;
          const t = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
          if (!['text', 'url', ''].includes(t)) return false;
          const hint = [el.placeholder, el.getAttribute('aria-label'), el.name, el.id].filter(Boolean).join(' ').toLowerCase();
          if (/search|tìm kiếm|buscar|pesquisar|rechercher/.test(hint)) return false;
          return true;
        };
        const dlg = [...document.querySelectorAll('[role="dialog"], div[aria-modal="true"]')].find((d) => d.offsetParent !== null || d.getClientRects().length > 0);
        const scope = dlg || document.body || document.documentElement;
        if (!scope || typeof scope.querySelectorAll !== 'function') return { found: false };
        const inputs = [...scope.querySelectorAll('input')].filter(isWebhookInput)
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
        const byHeading = (re) => {
          for (const lb of [...scope.querySelectorAll('label')]) {
            const t = ((lb.innerText || lb.textContent) || '').trim().toLowerCase();
            if (re.test(t)) {
              const forId = lb.getAttribute('for');
              const el = (forId ? document.getElementById(forId) : null) || lb.querySelector('input');
              if (isWebhookInput(el)) return el;
            }
          }
          for (const el of inputs) {
            const lblIds = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
            const lblText = lblIds.map((id) => document.getElementById(id)?.innerText || '').join(' ').toLowerCase();
            if (lblText && re.test(lblText)) return el;
          }
          for (const node of [...scope.querySelectorAll('span, div, label, h2, h3, h4')]) {
            const txt = (node.innerText || '').trim();
            if (!txt || txt.length > 140 || !re.test(txt.toLowerCase())) continue;
            let anc = node.parentElement;
            for (let up = 0; up < 6 && anc && anc !== document.body; up++) {
              const cands = [...anc.querySelectorAll('input')].filter(isWebhookInput);
              if (cands.length === 1) return cands[0];
              if (cands.length > 1) break;
              anc = anc.parentElement;
            }
          }
          return null;
        };
        let urlEl = byHeading(/url gọi lại|callback url/i)
          || inputs.find((el) => String(el.getAttribute('type') || '').toLowerCase() === 'url');
        if (!urlEl && inputs.length >= 2) urlEl = inputs[0];
        if (!urlEl) {
          const vis = (el) => el && (el.offsetParent !== null || el.getClientRects().length > 0);
          const fireClick = (el) => {
            el.scrollIntoView({ block: 'center' });
            const o = { bubbles: true, cancelable: true, view: window };
            for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
              el.dispatchEvent(new MouseEvent(t, o));
            }
            try { el.click(); } catch (_) {}
          };
          const heads = [...document.querySelectorAll('[role="heading"], h1, h2, h3')];
          const h = heads.find((x) => /đặt cấu hình webhook|configure webhooks/i.test((x.innerText || '').trim()));
          if (h) {
            let node = h;
            for (let i = 0; i < 10 && node; i++) {
              node = node.parentElement;
              if (!node) break;
              const btn = [...node.querySelectorAll('[role="button"][aria-controls]')]
                .find((b) => b.getAttribute('aria-expanded') === 'false');
              if (btn) { fireClick(btn); break; }
              const addCbBtn = [...node.querySelectorAll('[role="button"], button')]
                .find((b) => vis(b) && /^(?:thêm url gọi lại|add callback url|chỉnh sửa url gọi lại|edit callback url)$/i.test((b.innerText || '').trim()));
              if (addCbBtn) { fireClick(addCbBtn); break; }
            }
          }
          return { found: false };
        }
        let tokenEl = byHeading(/xác minh mã|verify token|mã xác minh/i)
          || inputs.find((i) => i !== urlEl) || null;
        for (const old of document.querySelectorAll('[data-crm-auto-input]')) old.removeAttribute('data-crm-auto-input');
        urlEl.setAttribute('data-crm-auto-input', 'webhook-url');
        if (tokenEl) tokenEl.setAttribute('data-crm-auto-input', 'webhook-token');
        return {
          found: true,
          originalUrl: String(urlEl.value || ''),
          hasToken: Boolean(tokenEl)
        };
      });
      if (!state || !state.found) {
        await sleep(300);
        continue;
      }
      const okUrl = await typeIntoTaggedInput(page, 'webhook-url', cbUrl);
      if (!okUrl) {
        await sleep(300);
        continue;
      }
      if (state.hasToken) {
        await typeIntoTaggedInput(page, 'webhook-token', vToken);
      }
      return { done: true, tokenFilled: state.hasToken, unchanged: state.originalUrl === cbUrl };
    } catch (e) {
      const msg = String(e?.message || e);
      if (/target closed|session closed|browser has been closed/i.test(msg)) {
        return { done: false, reason: msg };
      }
      lastErr = msg;
      await sleep(300);
    }
  }
  return { done: false, reason: lastErr || 'timeout — không thấy ô URL gọi lại' };
}

module.exports = {
  setupMessenger,
  OAUTH_STEP_RES,
  connectPagesFlow,
  waitOAuthPopup,
  driveOAuthSteps,
  extractPageRows,
  syncPageTable,
  expandCard,
  subscribeWebhookFieldsInCard,
  subscribeAppToPageObject,
  pollAndFillWebhook,
};
