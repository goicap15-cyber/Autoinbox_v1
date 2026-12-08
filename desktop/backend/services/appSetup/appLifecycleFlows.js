const crypto = require('crypto');
const path = require('path');
const FbPageDiscovery = require('../../../extension/pageDiscovery');
const {
  state,
  DEPS,
  UA,
  APPS_URL,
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
  CONTINUE_RE,
  BUSINESS_RE,
  CREATE_RE,
  typeIntoTaggedInput,
  tagAppCreationInputs,
  fillContactEmail,
  clickMatching,
  passwordVisible,
  dismissPopups,
  clickWhenAvailableSoft,
  clickWhenAvailable,
  pickOtherOption,
  askPassword,
  askPasswordOnce,
  pollAndFill,
  clickWhenEnabled,
} = require('./domHelpers');
const {
  needsDeveloperRegistration,
  runDeveloperRegistration,
} = require('./developerRegistration');
const {
  setupMessenger,
  connectPagesFlow,
  extractPageRows,
  syncPageTable,
  expandCard,
} = require('./messengerWebhookFlow');
const {
  subscribePageFields,
  generatePageToken,
} = require('./pageTokenSetupFlow');

function startAppCreation(appName, email, webhookUrl, uid) {
  if (getActive()) return { error: 'Đã có tác vụ đang chạy. Hãy hủy hoặc chờ xong.' };

  // Đóng cửa sổ Chrome của các tác vụ cũ đã xong để không dồn cửa sổ
  for (const [, j] of jobs) {
    if (['success', 'error'].includes(j.status)) closeBrowser(j);
  }

  const id = crypto.randomUUID();
  const job = {
    id,
    uid,
    status: 'opening_browser',
    message: 'Đang mở cửa sổ Chrome…',
    error: null,
    browser: null,
    page: null,
    waitPwd: null,
    webhookUrl: webhookUrl || null,
    appId: null,
    appName,
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  state.activeId = id;
  run(job, uid, appName, email).catch((e) => failSoft(job, (e && e.message) || 'Lỗi không xác định'));
  return { job };
}

async function run(job, uid, appName, email) {
  const sessionCookies = await ensureAccountCookies(job, uid);
  const browser = await launchAutomationChrome(job.uid);
  job.browser = browser;
  job.popups = []; // các popup OAuth (Kết nối trang) sẽ được thu vào đây
  browser.on('targetcreated', (target) => {
    if (target.type() === 'page') {
      target.page().then((p) => { if (p && job.popups) job.popups.push(p); }).catch(() => {});
    }
  });
  browser.on('disconnected', () => {
    job.browser = null;
    if (job.waitPwd) { const w = job.waitPwd; job.waitPwd = null; w.reject(new Error('Cửa sổ Chrome đã bị đóng.')); }
    if (!['success', 'error'].includes(job.status)) {
      failSoft(job, 'Cửa sổ Chrome đã bị đóng.');
    }
  });

  const page = await getPrimaryAutomationPage(browser);
  job.page = page;
  await page.setUserAgent(UA);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7' });

  if (sessionCookies.length) {
    await injectSession(page, { cookies: sessionCookies });
  }

  // MỖI LẦN CHẠY = TẠO MỘT APP MỚI (không tái sử dụng app cũ)
  let appId = null;

  setStatus(job, 'loading_apps', 'Đang mở Developers Facebook…');
  await page.goto(APPS_URL, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
  await ensureLoggedInDevelopersPage(job, page, uid, APPS_URL, sessionCookies);

  // TRƯỜNG HỢP 1: tài khoản FB mới — chưa đăng ký developer → chạy luồng đăng ký trước
  if (await needsDeveloperRegistration(page)) {
    await runDeveloperRegistration(job, page);
    // Đăng ký xong → vào lại danh sách ứng dụng để tạo app
    setStatus(job, 'loading_apps', 'Đăng ký developer xong — đang mở danh sách ứng dụng…');
    await page.goto(APPS_URL, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
    await ensureLoggedInDevelopersPage(job, page, uid, APPS_URL, sessionCookies);
  }
  // TRƯỜNG HỢP 2: tài khoản đã đăng ký — đi thẳng vào wizard tạo app (phần dưới)

  setStatus(job, 'finding_create', 'Đang mở trang Tạo ứng dụng…');
  const link = await page
    .waitForSelector('a[href*="/apps/creation"]', { timeout: 12000 })
    .catch(() => null);
  if (link) {
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {}),
      link.click().catch(() => page.evaluate((el) => el.click(), link)),
    ]);
  } else {
    const clickedBtn = await clickMatching(page, '^(?:tạo ứng dụng|create app)$', '[role="button"], button, a');
    if (clickedBtn) await sleep(2500);
    if (!/\/apps\/creation/i.test(page.url() || '')) {
      await page.goto('https://developers.facebook.com/apps/creation/', { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
    }
  }

  setStatus(job, 'filling', 'Đang điền Tên ứng dụng & Email liên hệ…');
  const result = await pollAndFill(page, appName, email);
  if (!result.done) {
    throw new Error(result.reason === 'timeout'
      ? 'Không tìm thấy form "Tên ứng dụng" trong 90 giây — hãy kiểm tra cửa sổ Chrome.'
      : 'Không điền được form: ' + (result.reason || 'lỗi không rõ'));
  }
  // Facebook chưa có email liên hệ sẵn (và mình cũng không được cung cấp) → hỏi user
  if (result.needEmail) {
    setStatus(job, 'need_email', 'Facebook cần Email liên hệ cho ứng dụng — nhập email trong CRM rồi bấm Gửi.');
    const contactEmail = await waitRegisterInput(job, 'email', 600000,
      'Không nhận được email liên hệ trong 10 phút. Hãy chạy lại.');
    await fillContactEmail(page, String(contactEmail).trim());
    setStatus(job, 'filling', 'Đã điền email liên hệ — tiếp tục wizard…');
  }

  // Bước 1: Tiếp (App details)
  setStatus(job, 'wizard', 'Đang bấm "Tiếp / Next" (Chi tiết ứng dụng)…');
  await clickWhenAvailable(job, page, CONTINUE_RE, '[role="button"], button', 60000, 'Tiếp / Next (bước 1)');

  // Bước 2: chọn "Khác / Other" — tuỳ giao diện: radio lọc, card, gridcell
  setStatus(job, 'wizard', 'Đang chọn "Khác / Other" (use case)…');
  const pickedOther = await pickOtherOption(job, page);
  if (!pickedOther) {
    await errorShot(page, 'sync-error.png');
    throw new Error('Không chọn được "Khác / Other" trong bước Use cases. Hãy kiểm tra Chrome.');
  }

  // Bước 3: Tiếp
  setStatus(job, 'wizard', 'Đang bấm "Tiếp / Next"…');
  await clickWhenAvailable(job, page, CONTINUE_RE, '[role="button"], button', 60000, 'Tiếp / Next (bước 2)');

  // Bước 4: "Kinh doanh / Business" — tuỳ giao diện, không có thì bỏ qua
  setStatus(job, 'wizard', 'Đang chọn "Kinh doanh / Business" (nếu có)…');
  const hasBiz = await clickWhenAvailableSoft(job, page, BUSINESS_RE, '[role="button"]', 20000);
  if (hasBiz) {
    setStatus(job, 'wizard', 'Đang bấm "Tiếp / Next"…');
    await clickWhenAvailable(job, page, CONTINUE_RE, '[role="button"], button', 60000, 'Tiếp / Next (bước 3)');
  }

  // Bước 5: Tạo ứng dụng
  setStatus(job, 'wizard', 'Đang bấm "Tạo ứng dụng"…');
  await clickWhenAvailable(job, page, CREATE_RE, '[role="button"], button', 60000, 'Tạo ứng dụng (xác nhận)');

  /* ---- Chờ kết quả / mật khẩu xác nhận ----
   * Facebook có thể chen xác thực mật khẩu và HỦY action vừa bấm — vì vậy nếu
   * nút "Tạo ứng dụng" vẫn còn trên màn hình thì bấm lại (tối đa mỗi 8s). */
  const deadline = Date.now() + 180000;
  let lastReclick = 0;
  while (Date.now() < deadline) {
    const url = page.url() || '';
    const m = url.match(/\/apps\/(\d+)/);
    if (m) {
      appId = m[1];
      break;
    }
    if (await passwordVisible(page)) {
      await askPassword(job, page);
      continue; // sau khi gửi mật khẩu, tiếp tục chờ chuyển trang
    }
    // Facebook từ chối: giới hạn số app — dialog cũ "Không tạo được ứng dụng
    // này" (30 app) VÀ dialog mới "Unable to create this app" (15 app khi
    // chưa gắn Business Account xác minh — reproduce 2026-10-08: text mới
    // không khớp regex cũ nên automation không báo, job đứng chờ). Báo ngay,
    // đừng re-click.
    const refused = await page
      .evaluate(() => /không tạo được ứng dụng này|lên tới 30 ứng dụng|up to 30 apps|unable to create this app|up to 15 apps|verified business account/i.test(document.body.innerText || ''))
      .catch(() => false);
    if (refused) {
      await errorShot(page, 'sync-error.png');
      throw new Error('Facebook từ chối tạo app: tài khoản đã đạt giới hạn số ứng dụng (tối đa 15 app nếu chưa gắn Tài khoản Kinh doanh xác minh — 30 app nếu có). Hãy xóa bớt app cũ trên developers.facebook.com (Ứng dụng của tôi → chọn app → ⋯ → Gỡ ứng dụng) rồi chạy lại — hoặc bấm "Lấy token" để dùng app đã có.');
    }
    if (Date.now() - lastReclick > 8000) {
      if (await clickMatching(page, CREATE_RE, '[role="button"], button')) lastReclick = Date.now();
    }
    await sleep(1500);
  }
  if (!appId) {
    await errorShot(page, 'sync-error.png');
    throw new Error('Đã bấm "Tạo ứng dụng" nhưng 3 phút không thấy chuyển trang. Hãy kiểm tra cửa sổ Chrome — có thể còn một bước xác nhận.');
  }
  setStatus(job, 'wizard', `Đã tạo ứng dụng (App ID: ${appId}) — chuyển sang cấu hình Messenger…`);

  // Cấu hình Messenger/webhook/trang; lỗi vẫn ghi lịch sử app trước khi báo lỗi
  let pages = [];
  let setupNote = '';
  let setupErr = null;
  try {
    const result = await setupMessenger(job, page, appId);
    pages = result.pages;
    setupNote = result.note;
  } catch (e) {
    setupErr = e;
  }
  DEPS.appAdd(job.uid, {
    appId,
    name: appName,
    email,
    webhookUrl: job.webhookUrl || null,
    createdAt: new Date().toISOString(),
    status: setupErr ? 'error' : 'success',
    note: setupErr ? String(setupErr.message || setupErr).slice(0, 300) : setupNote,
    pages,
  });
  if (setupErr) throw setupErr;

  const successMsg =
    (pages.length
      ? `Đã tạo app mới (App ID: ${appId}) và đồng bộ ${pages.length} trang: ${pages.map((p) => p.name).join(', ')}. `
      : `Đã tạo app mới (App ID: ${appId}) nhưng chưa cào được trang nào. `) +
    `Webhook: ${job.webhookUrl}`;
  setStatus(job, 'success', successMsg);
  DEPS.recordRun('success', successMsg);
  closeBrowser(job); // xong việc là tự đóng Chrome
}

async function resumeSync(syncId) {
  const job = jobs.get(syncId);
  if (!job) return { error: 'Không tìm thấy tác vụ.' };
  if (!job.browser || !job.page) return { error: 'Cửa sổ Chrome đã đóng — hãy chạy Đồng bộ lại từ đầu.' };
  job.status = 'wizard';
  job.error = null;
  job.message = 'Đang bấm lại "Tạo ứng dụng"…';
  finishResume(job).catch((e) => failSoft(job, (e && e.message) || 'Lỗi không xác định'));
  return { job };
}

async function finishResume(job) {
  const page = job.page;
  const deadline = Date.now() + 180000;
  let lastReclick = 0;
  let appId = null;
  while (Date.now() < deadline) {
    if (!job.browser) throw new Error('Cửa sổ Chrome đã bị đóng.');
    const url = page.url() || '';
    const m = url.match(/\/apps\/(\d+)/);
    if (m) {
      appId = m[1];
      break;
    }
    if (await passwordVisible(page)) {
      await askPassword(job, page);
      continue;
    }
    if (Date.now() - lastReclick > 8000) {
      if (await clickMatching(page, CREATE_RE, '[role="button"], button')) lastReclick = Date.now();
    }
    await sleep(1500);
  }
  if (!appId) {
    await errorShot(page, 'sync-error.png');
    throw new Error('Vẫn không thấy chuyển trang — hãy bấm tay nút "Tạo ứng dụng" trong Chrome.');
  }
  let pages = [];
  let setupErr = null;
  try {
    const result = await setupMessenger(job, page, appId);
    pages = result.pages;
  } catch (e) {
    setupErr = e;
  }
  DEPS.appAdd(job.uid, {
    appId,
    name: job.appName || 'CRM app',
    email: null,
    webhookUrl: job.webhookUrl || null,
    createdAt: new Date().toISOString(),
    status: setupErr ? 'error' : 'success',
    note: setupErr ? String(setupErr.message || setupErr).slice(0, 300) : (job.message || ''),
    pages,
  });
  if (setupErr) throw setupErr;

  const successMsg = `Đã tạo app mới (App ID: ${appId})` +
    (pages.length ? ` và đồng bộ ${pages.length} trang: ${pages.map((p) => p.name).join(', ')}.` : '.');
  setStatus(job, 'success', successMsg);
  DEPS.recordRun('success', successMsg);
  closeBrowser(job); // xong việc là tự đóng Chrome
}

function startDeleteApp(appId, uid) {
  if (getActive()) return { error: 'Đã có tác vụ đang chạy. Hãy hủy hoặc chờ xong.' };

  const id = crypto.randomUUID();
  const job = {
    id,
    uid,
    kind: 'delete',
    status: 'opening_browser',
    message: 'Đang mở cửa sổ Chrome…',
    error: null,
    browser: null,
    page: null,
    waitPwd: null,
    appId: String(appId),
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  state.activeId = id;
  runDelete(job, uid, String(appId)).catch((e) => failSoft(job, (e && e.message) || 'Lỗi không xác định'));
  return { job };
}

async function runDelete(job, uid, appId) {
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
  await page.setUserAgent(UA);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7' });

  if (sessionCookies.length) {
    await injectSession(page, { cookies: sessionCookies });
  }

  // Vào trang DANH SÁCH ứng dụng — mỗi app có menu ⋯ riêng ở đó
  setStatus(job, 'loading_apps', 'Đang mở danh sách ứng dụng…');
  await page.goto('https://developers.facebook.com/apps/', { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
  await ensureLoggedInDevelopersPage(job, page, uid, 'https://developers.facebook.com/apps/', sessionCookies);

  // Tìm đúng card chứa App ID rồi lấy menu ⋯ của app đó
  setStatus(job, 'finding_menu', `Đang tìm ứng dụng ${appId} và mở menu ⋯…`);
  const menuIdx = await findMenuIndexForApp(page, appId, 60000);
  if (menuIdx < 0) {
    // Không thấy app trong danh sách → coi như đã xóa, dọn dữ liệu trong CRM
    DEPS.appRemove(job.uid, appId);
    const latest = DEPS.appGetLatest(job.uid);
    DEPS.savePages(job.uid, latest ? (latest.pages || []) : []);
    DEPS.clearPageTokens(job.uid);
    DEPS.removeAccountPages(job.uid);
    setStatus(job, 'success', `Ứng dụng ${appId} không có trong danh sách (đã xóa trước đó) — đã dọn dữ liệu trong CRM.`);
    closeBrowser(job);
    return;
  }

  await clickMenuByIndex(page, menuIdx);
  await sleep(1300);
  const opened = await clickMatching(page, '^(?:gỡ ứng dụng|remove app)$', '[role="menuitem"], [role="button"]');
  if (!opened) {
    await page.keyboard.press('Escape').catch(() => {});
    await errorShot(page, 'sync-error.png');
    throw new Error('Không tìm thấy mục "Gỡ ứng dụng" trong menu. Hãy kiểm tra Chrome.');
  }

  // An toàn: CHỜ nút "Gỡ" (confirm) xuất hiện — poll 15s (dialog FB có thể không dùng role=dialog)
  const rec = DEPS.appList(job.uid).find((x) => x.appId === appId);
  const delName = rec ? rec.name : '';
  await sleep(1000);
  const confirmDeadline = Date.now() + 15000;
  let confirmed = false;
  while (Date.now() < confirmDeadline && !confirmed) {
    if (await passwordVisible(page)) { await askPassword(job, page); continue; }
    confirmed = await page
      .evaluate(() => {
        const vis = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
        const btns = [...document.querySelectorAll('[role="button"], button')]
          .filter((b) => /^(?:gỡ|remove)$/i.test((b.innerText || '').trim()) && vis(b));
        if (!btns.length) return false;
        const b = btns[btns.length - 1];
        const o = { bubbles: true, cancelable: true, view: window };
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          b.dispatchEvent(new MouseEvent(t, o));
        }
        return true;
      })
      .catch(() => false);
    if (!confirmed) await sleep(1000);
  }
  if (!confirmed) {
    await page.keyboard.press('Escape').catch(() => {});
    await errorShot(page, 'sync-error.png');
    throw new Error(`Không thấy nút "Gỡ" trong hộp xác nhận cho "${delName || appId}" — đã hủy. Kiểm tra Chrome.`);
  }

  // Có thể hỏi mật khẩu — dùng mật khẩu đã lưu trong phiên hoặc hỏi user
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    if (!job.browser) throw new Error('Cửa sổ Chrome đã bị đóng.');
    if (await passwordVisible(page)) { await askPassword(job, page); continue; }
    // Bấm Đã hiểu nếu FB hiện thông báo
    await clickMatching(page, '^(?:đã hiểu|got it|ok)$', '[role="button"], button');
    // App biến mất khỏi danh sách = xóa xong
    const gone = await page
      .evaluate((id) => !(document.body.innerText || '').replace(/\s/g, '').includes(id), appId)
      .catch(() => false);
    if (gone) {
      DEPS.appRemove(job.uid, appId);
      const latest = DEPS.appGetLatest(job.uid);
      DEPS.savePages(job.uid, latest ? (latest.pages || []) : []);
    DEPS.clearPageTokens(job.uid);
    DEPS.removeAccountPages(job.uid);
      await page.screenshot({ path: path.join(DEPS.dataDir, 'delete-last.png') }).catch(() => {});
      setStatus(job, 'success', `Đã gỡ ứng dụng ${appId} khỏi Facebook và xóa dữ liệu trong CRM.`);
      closeBrowser(job);
      return;
    }
    await sleep(1500);
  }
  await errorShot(page, 'sync-error.png');
  throw new Error('Đã gỡ nhưng 2,5 phút không thấy app biến mất khỏi danh sách. Hãy kiểm tra thủ công.');
}

async function findMenuIndexForApp(page, appId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const idx = await page
      .evaluate((appId) => {
        const all = [...document.querySelectorAll('[role="button"][aria-haspopup="menu"]')]
          .filter((b) => b.offsetParent !== null || b.getClientRects().length > 0);
        if (!all.length) return -1;
        // phần tử nhỏ nhất (sâu nhất) chứa đúng text App ID
        const els = [...document.querySelectorAll('div, span, td, a')]
          .filter((el) => (el.textContent || '').replace(/\s/g, '').includes(appId))
          .sort((a, b) => (a.textContent || '').length - (b.textContent || '').length);
        if (!els.length) return -1;
        // đi lên: container đầu tiên có nút menu trong subtree = card của app này
        let node = els[0];
        for (let k = 0; k < 15 && node; k++) {
          node = node.parentElement;
          if (!node) break;
          const menus = [...node.querySelectorAll('[role="button"][aria-haspopup="menu"]')]
            .filter((b) => b.offsetParent !== null || b.getClientRects().length > 0);
          if (menus.length) return all.indexOf(menus[0]);
        }
        return -1;
      }, appId)
      .catch(() => -1);
    if (idx >= 0) return idx;
    await sleep(2000);
  }
  return -1;
}

async function clickMenuByIndex(page, idx) {
  return page
    .evaluate((idx) => {
      const btns = [...document.querySelectorAll('[role="button"][aria-haspopup="menu"]')]
        .filter((b) => b.offsetParent !== null || b.getClientRects().length > 0);
      const b = btns[idx];
      if (!b) return false;
      b.scrollIntoView({ block: 'center' });
      const o = { bubbles: true, cancelable: true, view: window };
      for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        b.dispatchEvent(new MouseEvent(t, o));
      }
      return true;
    }, idx)
    .catch(() => false);
}

function startPageSync(uid, appId = null) {
  if (getActive()) return { error: 'Đã có tác vụ đang chạy. Hãy hủy hoặc chờ xong.' };
  // User có thể chọn app cụ thể trong CRM (popup chọn app) — không chọn thì
  // dùng app mới nhất như trước.
  const requested = /^\d+$/.test(String(appId || '')) ? String(appId) : null;
  const latest = DEPS.appGetLatest(uid);
  const target = requested
    || (latest && /^\d+$/.test(String(latest.appId || '')) ? String(latest.appId) : null);
  if (!target) return { error: 'Chưa có app nào. Hãy bấm "Tạo app & Webhook" hoặc "Đồng bộ app" trước.' };
  const id = crypto.randomUUID();
  const job = {
    id,
    uid,
    kind: 'sync-pages',
    appId: target,
    status: 'opening_browser',
    message: 'Đang mở cửa sổ Chrome…',
    error: null,
    browser: null,
    page: null,
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  state.activeId = id;
  runPageSync(job, uid).catch((e) => failSoft(job, (e && e.message) || 'Lỗi không xác định'));
  return { job };
}

async function runPageSync(job, uid) {
  const sessionCookies = await ensureAccountCookies(job, uid);
  const browser = await launchAutomationChrome(job.uid);
  job.browser = browser;
  browser.on('disconnected', () => {
    job.browser = null;
    if (!['success', 'error'].includes(job.status)) failSoft(job, 'Cửa sổ Chrome đã bị đóng.');
  });
  const page = await getPrimaryAutomationPage(browser);
  job.page = page;
  await page.setUserAgent(UA);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7' });
  if (sessionCookies.length) {
    await injectSession(page, { cookies: sessionCookies });
  }

  // Vào messenger_api_settings của app — bảng "Tạo mã truy cập" liệt kê MỌI page
  const syncSettingsUrl = 'https://developers.facebook.com/apps/' + job.appId + '/messenger/messenger_api_settings/';
  setStatus(job, 'scanning', 'Đang mở Cài đặt API Messenger…');
  await page.goto(syncSettingsUrl, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
  await ensureLoggedInDevelopersPage(job, page, uid, syncSettingsUrl, sessionCookies);
  await sleep(3500);

  // Bấm nút "more"/"Xem thêm" mở rộng bảng page
  setStatus(job, 'scanning', 'Đang bấm nút mở rộng danh sách page (See more)…');
  for (let i = 0; i < 6; i++) {
    const st = await expandCard(page, 'tạo mã truy cập|generate access tokens');
    if (st !== 'no-heading') break;
    await sleep(1500);
  }
  await sleep(2000);

  // Cuộn + thu thập tới khi không còn page mới (3 vòng liền không thêm)
  const seen = new Map();
  let stable = 0;
  for (let round = 0; round < 120; round++) {
    const found = await extractPageRows(page);
    let added = 0;
    for (const r of found) {
      if (!r.pageId) continue;
      if (!seen.has(String(r.pageId))) { seen.set(String(r.pageId), r); added++; }
    }
    setStatus(job, 'scanning', 'Đang quét: đã thấy ' + seen.size + ' page' + (added ? ' (+' + added + ' mới)' : '') + ' — cuộn xuống tải thêm…');
    if (added === 0) {
      stable++;
      if (stable >= 3) break;
    } else stable = 0;
    // Cuộn trong container của bảng (nếu có overflow riêng) và cả cửa sổ
    await page.evaluate(() => {
      const tbody = document.querySelector('tbody[role="rowgroup"]');
      let el = tbody ? tbody.parentElement : null;
      let scrolled = false;
      while (el) {
        const st = getComputedStyle(el);
        if (/(auto|scroll)/.test(st.overflowY) && el.scrollHeight > el.clientHeight) {
          el.scrollTop = el.scrollHeight;
          scrolled = true;
          break;
        }
        el = el.parentElement;
      }
      if (!scrolled) window.scrollBy(0, 2500);
      else window.scrollBy(0, 600);
    }).catch(() => {});
    await sleep(1300);
  }

  const known = new Set(DEPS.knownPageIds());
  const all = [...seen.values()];
  const newOnes = all.filter((p) => !known.has(String(p.pageId)));
  if (newOnes.length) {
    DEPS.upsertPages(uid, newOnes.map((p) => ({ pageId: String(p.pageId), name: p.name || ('Page ' + p.pageId) })));
  }
  // Page đã known nhưng chủ là account khác/mồ côi (xóa tk rồi login lại là ca
  // chính) — gắn lại về account đang chạy Đồng bộ, không thì popup mãi trống.
  const reclaimed = DEPS.reclaimPages(
    uid,
    all.filter((p) => known.has(String(p.pageId))).map((p) => String(p.pageId))
  );
  const parts = [];
  if (newOnes.length) {
    parts.push('thêm ' + newOnes.length + ' page mới (' + newOnes.map((p) => p.name).slice(0, 5).join(', ') + (newOnes.length > 5 ? '…' : '') + ')');
  }
  if (reclaimed) parts.push('gắn lại ' + reclaimed + ' page về account này');
  const msg = 'Đã quét ' + all.length + ' page: '
    + (parts.length ? parts.join('; ') + '.' : 'không có gì thay đổi.')
    + ' Bấm "Lấy token" nếu page chưa có token.';
  // Đóng dấu app vừa được dùng để đồng bộ page — CRM UI vẽ viền nhận biết
  try { DEPS.appUpdate(uid, job.appId, { lastPageSyncAt: new Date().toISOString() }); } catch (_) {}
  setStatus(job, 'success', msg);
  DEPS.recordRun('success', msg);
  closeBrowser(job);
}

function startAppsScan(uid) {
  if (getActive()) return { error: 'Đã có tác vụ đang chạy. Hãy hủy hoặc chờ xong.' };
  const id = crypto.randomUUID();
  const job = {
    id,
    uid,
    kind: 'sync-apps',
    status: 'opening_browser',
    message: 'Đang mở cửa sổ Chrome…',
    error: null,
    browser: null,
    page: null,
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  state.activeId = id;
  runAppsScan(job, uid).catch((e) => failSoft(job, (e && e.message) || 'Lỗi không xác định'));
  return { job };
}

async function scrapeAppCards(page) {
  return page
    .evaluate(() => {
      const vis = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
      const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      const anchors = [...document.querySelectorAll('a[href*="/apps/"]')]
        .filter((a) => vis(a) && /\/apps\/\d+\/dashboard/.test(a.getAttribute('href') || ''));
      const out = [];
      const seen = new Set();
      for (const a of anchors) {
        const m = (a.getAttribute('href') || '').match(/\/apps\/(\d+)\/dashboard/);
        if (!m || seen.has(m[1])) continue;
        const appId = m[1];
        // Card = tổ tiên gần nhất chứa heading tên app + dòng "Chế độ";
        // fallback: tổ tiên gần nhất chứa heading (layout FB có thể khác).
        let card = null;
        let fallback = null;
        let node = a;
        for (let k = 0; k < 15 && node; k++) {
          node = node.parentElement;
          if (!node) break;
          const hasHeading = !!node.querySelector('[role="heading"]');
          if (!fallback && hasHeading) fallback = node;
          if (hasHeading && /(?:chế độ|mode)\s*:/i.test(node.textContent || '')) { card = node; break; }
        }
        seen.add(appId);
        if (!card && !fallback) {
          out.push({ appId, name: null, mode: null, type: null });
          continue;
        }
        const root = card || fallback;
        const text = root.textContent || '';
        const heading = root.querySelector('[role="heading"]');
        const modeM = text.match(/(?:chế độ|mode)\s*:\s*(.{2,60}?)(?=\s*(?:loại|type)\s*:|$)/i);
        const typeM = text.match(/(?:loại|type)\s*:\s*(.{2,60}?)(?=\s*(?:chế độ|mode)\s*:|$)/i);
        out.push({
          appId,
          name: heading ? clean(heading.textContent) : null,
          mode: modeM ? clean(modeM[1]) : null,
          type: typeM ? clean(typeM[1]) : null,
        });
      }
      return out;
    })
    .catch(() => []);
}

async function runAppsScan(job, uid) {
  const sessionCookies = await ensureAccountCookies(job, uid);
  const browser = await launchAutomationChrome(job.uid);
  job.browser = browser;
  browser.on('disconnected', () => {
    job.browser = null;
    if (!['success', 'error'].includes(job.status)) failSoft(job, 'Cửa sổ Chrome đã bị đóng.');
  });
  const page = await getPrimaryAutomationPage(browser);
  job.page = page;
  await page.setUserAgent(UA);
  await page.setExtraHTTPHeaders({ 'Accept-Language': 'vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7' });
  if (sessionCookies.length) {
    await injectSession(page, { cookies: sessionCookies });
  }

  setStatus(job, 'loading_apps', 'Đang mở danh sách ứng dụng…');
  await page.goto(APPS_URL, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
  await ensureLoggedInDevelopersPage(job, page, uid, APPS_URL, sessionCookies);
  await page
    .waitForSelector('a[href*="/apps/"]', { timeout: 30000 })
    .catch(() => {});
  await sleep(1500);

  // Cuộn + quét tới khi 3 vòng liền không thấy app mới (FB lazy-render danh sách)
  const seen = new Map();
  let stable = 0;
  for (let round = 0; round < 40; round++) {
    const found = await scrapeAppCards(page);
    let added = 0;
    for (const a of found) {
      if (!seen.has(a.appId)) { seen.set(a.appId, a); added++; }
    }
    setStatus(job, 'scanning', 'Đang quét: đã thấy ' + seen.size + ' ứng dụng' + (added ? ' (+' + added + ' mới)' : '') + '…');
    if (added === 0) {
      stable++;
      if (stable >= 3) break;
    } else stable = 0;
    await page.evaluate(() => { window.scrollBy(0, 2000); }).catch(() => {});
    await sleep(1200);
  }

  if (!seen.size) {
    await errorShot(page, 'sync-error.png');
    throw new Error('Không quét được ứng dụng nào trên trang Apps. Hãy kiểm tra cửa sổ Chrome.');
  }

  const all = [...seen.values()];
  const r = DEPS.appMergeScanned(uid, all);
  const names = all.map((a) => a.name).filter(Boolean);
  const msg = 'Đã đồng bộ ' + all.length + ' ứng dụng'
    + (names.length ? ': ' + names.slice(0, 4).join(', ') + (names.length > 4 ? '…' : '') : '')
    + ' — thêm mới ' + r.added + ', cập nhật ' + r.updated + '.';
  setStatus(job, 'success', msg);
  DEPS.recordRun('success', msg);
  closeBrowser(job);
}

module.exports = {
  startAppCreation,
  resumeSync,
  startDeleteApp,
  startPageSync,
  startAppsScan,
};
