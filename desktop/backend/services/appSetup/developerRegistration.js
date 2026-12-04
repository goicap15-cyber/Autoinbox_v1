const {
  DEPS,
  jobs,
  waitRegisterInput,
  setStatus,
  errorShot,
  sleep,
} = require('./chromeRunner');
const {
  dismissPopups,
  clickMatching,
  passwordVisible,
  askPassword,
} = require('./domHelpers');

async function needsDeveloperRegistration(page) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const r = await page
      .evaluate(() => {
        const onApps = /\/apps(\/|$|\?)/.test(location.pathname);
        if (onApps) return { onApps: true, landing: false };
        const gs = !!document.querySelector('a[href*="async/registration"]');
        return { onApps: false, landing: gs };
      })
      .catch(() => ({ onApps: false, landing: false }));
    if (r.onApps) return false;     // đã vào danh sách app → đã đăng ký
    if (r.landing) return true;     // trang landing có Get Started → chưa đăng ký
    await sleep(1500);
  }
  return false; // không xác định được → coi như đã đăng ký, để flow tạo app tự xử lý
}

const REG_FORWARD_RES = [
  '^(?:tiếp tục|continue)$',
  '^(?:next|tiếp)$',
  '^(?:bắt đầu|get started)$',
  '^(?:đồng ý|i agree|agree|accept)$',
  '^(?:ok|xác nhận|confirm)$',
  '^(?:confirm email|xác nhận email)$',
  '^(?:gửi|submit)$',
  '^(?:đã hiểu|got it|done|finish)$',
  '^(?:complete registration|hoàn tất đăng ký)$',
  '^(?:tạo ứng dụng|create app)$',
];

async function otpInputVisible(page) {
  return page
    .evaluate(() => {
      const vis = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
      const dlg = [...document.querySelectorAll('[role="dialog"]')].find(vis);
      const scope = dlg || document.body;
      const emptyInputs = [...scope.querySelectorAll('input')]
        .filter((x) => vis(x) && x.type === 'text' && !(x.value || ''));
      if (dlg) return emptyInputs.length > 0; // trong dialog FB → là ô OTP
      // Trang registration (không có role=dialog): màn OTP = có input trống
      // kèm link "Send SMS Again" / nút "Update Mobile Number"
      const onReg = /async\/registration/.test(location.href);
      const hasResend = /send sms again|gửi lại sms|update mobile number/i.test(document.body.innerText || '');
      return onReg && hasResend && emptyInputs.length > 0;
    })
    .catch(() => false);
}

async function clickEnabledMatching(page, source, selector) {
  return page.evaluate((source, selector) => {
    const re = new RegExp(source, 'i');
    const els = [...document.querySelectorAll(selector)];
    const matches = els.filter((el) => {
      const visible = el.offsetParent !== null || el.getClientRects().length > 0;
      if (!visible || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      if (el.getAttribute('aria-disabled') === 'true') return false;
      const t = (el.innerText || '').trim();
      return t && re.test(t);
    });
    if (!matches.length) return false;
    const el = matches[matches.length - 1];
    el.scrollIntoView({ block: 'center' });
    const o = { bubbles: true, cancelable: true, view: window };
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      el.dispatchEvent(new MouseEvent(t, o));
    }
    return true;
  }, source, selector).catch(() => false);
}

async function driveRegistrationDialogs(job, page, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let infoAsked = false;
  let otpAsked = false;
  let acHandled = false;

  while (Date.now() < deadline) {
    if (!job.browser) throw new Error('Cửa sổ Chrome đã bị đóng.');
    if (await passwordVisible(page)) { await askPassword(job, page); continue; }

    // Đã quay lại trang danh sách app = đăng ký xong (hoặc không cần) → kết thúc luồng đăng ký
    const onAppsList = await page
      .evaluate(() => /developers\.facebook\.com\/apps(\/|$|\?)/.test(location.href)
        && !/async\/registration/.test(location.href))
      .catch(() => false);
    if (onAppsList) return 'done';

    // Tự gỡ popup thông báo của FB nếu hiện
    await dismissPopups(page);

    // Form Verify hiện ra (combobox quốc gia)? → trả về để chạy bước xác minh SĐT
    if (await verifyFormVisible(page)) {
      if (!infoAsked) {
        setStatus(job, 'register_info', 'Cần xác minh tài khoản — chọn quốc gia và nhập số điện thoại trong CRM.');
        const info = await waitRegisterInput(job, 'info', 600000,
          'Không nhận được quốc gia/số điện thoại trong 10 phút. Hãy chạy lại.');
        infoAsked = true;
        setStatus(job, 'verifying', `Đang chọn quốc gia ${info.country}…`);
        await openCountryCombobox(page);
        await pickCountryOption(page, info.country);
        setStatus(job, 'verifying', 'Đang điền số điện thoại…');
        await fillPhoneInput(page, info.phone);
        setStatus(job, 'verifying', 'Đang bấm "Send Verification SMS"…');
        await clickSmsButton(page);
        await sleep(3000);
        continue;
      }
  return 'timeout';
}

    // OTP input hiện ra trong dialog? → hỏi mã từ CRM (một lần)
    if (!otpAsked && (await otpInputVisible(page))) {
      setStatus(job, 'register_code', 'Facebook đã gửi OTP — nhập mã trong CRM. Không nhận được thì bấm "Gửi lại SMS".');
      const code = await waitRegisterInput(job, 'code', 600000,
        'Không nhận được OTP trong 10 phút. Hãy chạy lại.');
      otpAsked = true;
      setStatus(job, 'verifying', 'Đang điền OTP…');
      await fillOtpInput(page, code);
      await sleep(800);
      continue; // vòng sau sẽ bấm nút chuyển bước
    }

    // Lỗi Accounts Center? (sau khi đã điền info) → hỏi user Đồng ý/Hủy
    if (infoAsked && !acHandled) {
      const acErr = await page
        .evaluate(() => /accounts center|trung tâm tài khoản/i.test(document.body.innerText || ''))
        .catch(() => false);
      if (acErr) {
        acHandled = true;
        setStatus(job, 'register_ac',
          'Facebook yêu cầu thêm số điện thoại qua Accounts Center trước. Bấm "Đồng ý" để mở Accounts Center.');
        const choice = await waitRegisterInput(job, 'ac', 600000,
          'Không nhận được lựa chọn trong 10 phút. Hãy chạy lại.');
        if (choice !== 'agree') throw new Error('Đã hủy — hãy thêm số điện thoại vào Facebook rồi chạy lại.');
        const acLink = await page.waitForSelector('a[href*="accountscenter.facebook.com"]', { timeout: 15000 }).catch(() => null);
        if (!acLink) throw new Error('Không thấy link Accounts Center trên trang.');
        await acLink.click().catch(() => page.evaluate((el) => el.click(), acLink));
        setStatus(job, 'register_ac_wait',
          'Chrome đang mở Accounts Center — hãy thêm số điện thoại vào đó (Personal details). Xong bấm "Hoàn tất" trong CRM.');
        await waitRegisterInput(job, 'acDone', 1200000, 'Không nhận được xác nhận hoàn tất trong 20 phút.');
        await backToVerification(page);
        setStatus(job, 'verifying', 'Đang bấm lại "Send Verification SMS"…');
        await clickSmsButton(page);
        await sleep(3000);
        continue;
      }
    }

    // Đăng ký hoàn tất? dialog đóng + rời trang registration
    const done = await page
      .evaluate(() => {
        const dlgVisible = [...document.querySelectorAll('[role="dialog"]')].some((x) => x.offsetParent);
        const onReg = /async\/registration/.test(location.href);
        return !dlgVisible && !onReg;
      })
      .catch(() => false);
    if (done && (infoAsked || otpAsked)) return 'done';

    // Bấm nút chuyển bước (đa ngôn ngữ) — BỎ QUA nút bị khóa, ưu tiên nút cuối trong DOM
    let clicked = false;
    for (const re of REG_FORWARD_RES) {
      if (await clickEnabledMatching(page, re, '[role="button"], button')) { clicked = true; break; }
    }
    if (clicked) { await sleep(2000); continue; }

    // Nút chuyển bước bị khóa → tick checkbox / chọn radio trong dialog
    const picked = await page
      .evaluate(() => {
        const dlg = [...document.querySelectorAll('[role="dialog"]')].find((x) => x.offsetParent) || document.body;
        const vis = (el) => el.offsetParent !== null;
        const cb = [...dlg.querySelectorAll('input[type="checkbox"]')]
          .find((i) => vis(i) && !i.checked && i.getAttribute('aria-checked') !== 'true');
        if (cb) {
          const target = cb.closest('label') || cb;
          target.scrollIntoView({ block: 'center' });
          const o = { bubbles: true, cancelable: true, view: window };
          for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            target.dispatchEvent(new MouseEvent(t, o));
          }
          return 'checkbox';
        }
        const opt = [...dlg.querySelectorAll('[role="radio"], [role="option"]')]
          .find((i) => vis(i) && i.getAttribute('aria-checked') === 'false');
        if (opt) {
          opt.scrollIntoView({ block: 'center' });
          const o = { bubbles: true, cancelable: true, view: window };
          for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            opt.dispatchEvent(new MouseEvent(t, o));
          }
          return 'radio';
        }
        // Card "Other / Khác" (màn chọn use case sau đăng ký)
        const otherCard = [...dlg.querySelectorAll('[role="button"], button, [role="radio"]')]
          .find((b) => /^(?:other|khác)\b/i.test((b.innerText || '').trim()) && vis(b));
        if (otherCard) {
          otherCard.scrollIntoView({ block: 'center' });
          const o = { bubbles: true, cancelable: true, view: window };
          for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            otherCard.dispatchEvent(new MouseEvent(t, o));
          }
          return 'other-card';
        }
        return null;
      })
      .catch(() => null);
    if (picked) { await sleep(1200); continue; }

    await sleep(1500);
  }
  return 'timeout';
}

async function runDeveloperRegistration(job, page) {
  setStatus(job, 'register_started', 'Tài khoản chưa đăng ký Meta Developer — đang mở đăng ký…');

  // 1) Bấm "Get Started"
  const gs = await page.waitForSelector('a[href*="async/registration"]', { timeout: 30000 }).catch(() => null);
  if (!gs) throw new Error('Không thấy nút "Get Started" để đăng ký developer.');
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {}),
    gs.click().catch(() => page.evaluate((el) => el.click(), gs)),
  ]);

  // 2) Driver tổng quát đi qua TẤT CẢ các màn (Continue, điều khoản, OTP, verify…)
  const outcome = await driveRegistrationDialogs(job, page, 600000);

  if (outcome !== 'done') {
    await errorShot(page, 'sync-error.png');
    throw new Error('Luồng đăng ký developer chưa hoàn tất (hết 10 phút hoặc kẹt màn hình). Hãy kiểm tra Chrome và chạy lại.');
  }

  setStatus(job, 'verifying', 'Đăng ký developer hoàn tất…');
  await sleep(4000);
}

async function fillOtpInput(page, code) {
  const focused = await page
    .evaluate(() => {
      const dlg = [...document.querySelectorAll('[role="dialog"]')].find((x) => x.offsetParent);
      const scope = dlg || document.body;
      const i = [...scope.querySelectorAll('input')]
        .find((x) => x.offsetParent !== null && x.type === 'text' && !(x.value || ''));
      if (!i) return false;
      i.focus();
      return true;
    })
    .catch(() => false);
  if (focused) {
    await page.keyboard.type(code, { delay: 40 }).catch(() => {});
  } else {
    await page
      .evaluate(() => {
        const i = [...document.querySelectorAll('input')]
          .find((x) => x.offsetParent !== null && x.type === 'text' && !(x.value || ''));
        if (i) i.focus();
        return !!i;
      })
      .catch(() => false);
    await page.keyboard.type(code, { delay: 40 }).catch(() => {});
  }
  await sleep(400);
}

async function resendRegisterSms(syncId) {
  const job = jobs.get(syncId);
  if (!job || !job.page) return false;
  return clickMatching(job.page, '^(?:send sms again|gửi lại sms)$', 'a, [role="button"], button');
}

async function backToVerification(page) {
  // Link Accounts Center có thể mở cùng tab — lùi lại tới khi thấy lại form SĐT
  for (let i = 0; i < 5; i++) {
    const ok = await page
      .evaluate(() => /sms|phone|điện thoại/i.test(document.body.innerText || ''))
      .catch(() => false);
    if (ok) return;
    await page.goBack().catch(() => {});
    await sleep(2500);
  }
}

async function verifyFormVisible(page) {
  return page
    .evaluate(() => {
      const cb = [...document.querySelectorAll('[role="combobox"]')]
        .find((c) => c.offsetParent !== null || c.getClientRects().length > 0);
      return !!cb;
    })
    .catch(() => false);
}

async function openCountryCombobox(page) {
  // Bấm MỘT lần rồi chờ option render (bấm nhiều lần sẽ toggle đóng ngược lại)
  let clicked = false;
  let extraClicks = 0;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const res = await page.evaluate((doClick) => {
      const cb = [...document.querySelectorAll('[role="combobox"]')]
        .find((c) => c.offsetParent !== null || c.getClientRects().length > 0);
      if (!cb) return { found: false, options: 0 };
      if (doClick) {
        try { cb.focus(); } catch { /* bỏ qua */ }
        const o = { bubbles: true, cancelable: true, view: window };
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          cb.dispatchEvent(new MouseEvent(t, o));
        }
      }
      const opts = [...document.querySelectorAll('[role="option"]')]
        .filter((x) => x.offsetParent !== null || x.getClientRects().length > 0);
      return { found: true, options: opts.length, expanded: cb.getAttribute('aria-expanded') === 'true' };
    }, !clicked).catch(() => ({ found: false, options: 0 }));
    if (res.found && res.options > 0) return true;
    if (!clicked) { clicked = true; await sleep(1200); continue; }
    // đã bấm mà 4s không có option → có thể toggle đóng — bấm thêm 1 lần
    extraClicks++;
    if (extraClicks > 2) break;
    await sleep(2500);
    await page.evaluate(() => {
      const cb = [...document.querySelectorAll('[role="combobox"]')]
        .find((c) => c.offsetParent !== null || c.getClientRects().length > 0);
      if (cb) { const o = { bubbles: true, cancelable: true, view: window }; for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) cb.dispatchEvent(new MouseEvent(t, o)); }
    }).catch(() => {});
    await sleep(1500);
  }
  await errorShot(page, 'sync-error.png');
  throw new Error('Không mở được ô chọn quốc gia trên trang.');
}

async function pickCountryOption(page, countryName) {
  const deadline = Date.now() + 40000;
  let typed = '';
  while (Date.now() < deadline) {
    const res = await page.evaluate((name) => {
      const vis = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
      const cb = [...document.querySelectorAll('[role="combobox"]')].find(vis);
      const opts = [...document.querySelectorAll('[role="option"]')].filter(vis);
      if (!opts.length) return { open: false, picked: false };
      const match = opts.find((o) => (o.innerText || '').toLowerCase().includes(name.toLowerCase()));
      if (match) {
        match.scrollIntoView({ block: 'center' });
        const o = { bubbles: true, cancelable: true, view: window };
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          match.dispatchEvent(new MouseEvent(t, o));
        }
        return { open: true, picked: true };
      }
      return { open: true, picked: false, optCount: opts.length };
    }, countryName).catch(() => ({ open: false, picked: false }));

    if (res.picked) return true;

    if (!res.open) {
      // dropdown đóng — mở lại bằng MỘT click rồi chờ
      await page.evaluate(() => {
        const cb = [...document.querySelectorAll('[role="combobox"]')].find((c) => c.offsetParent !== null || c.getClientRects().length > 0);
        if (cb) {
          try { cb.focus(); } catch { /* bỏ qua */ }
          const o = { bubbles: true, cancelable: true, view: window };
          for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) cb.dispatchEvent(new MouseEvent(t, o));
        }
      }).catch(() => {});
      await sleep(1800);
      continue;
    }
    // dropdown mở nhưng chưa thấy option khớp → typeahead lần đầu, sau đó cuộn
    if (!typed) {
      await page.keyboard.type(countryName.slice(0, 4), { delay: 90 }).catch(() => {});
      typed = countryName.slice(0, 4);
      await sleep(1200);
      continue;
    }
    await page.evaluate(() => {
      const vis = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
      const lb = [...document.querySelectorAll('[role="listbox"]')].find(vis);
      if (lb) {
        const scrollers = [lb, ...lb.querySelectorAll('*')].filter((x) => x.scrollHeight > x.clientHeight + 20);
        if (scrollers.length) {
          const sc = scrollers[scrollers.length - 1];
          sc.scrollTop = Math.min(sc.scrollTop + 700, sc.scrollHeight);
        } else lb.scrollTop = lb.scrollHeight;
      }
    }).catch(() => {});
    await sleep(700);
  }
  await errorShot(page, 'sync-error.png');
  throw new Error(`Không chọn được quốc gia "${countryName}" trong danh sách.`);
}

async function fillPhoneInput(page, phone) {
  const filled = await page
    .evaluate(() => {
      const i = [...document.querySelectorAll('input')]
        .find((x) => x.offsetParent !== null && x.type === 'text'
          && (/phone|điện thoại/i.test(x.placeholder || '') || /phone|điện thoại/i.test(x.getAttribute('aria-labelledby') || '')
            || (x.id && /phone/i.test(x.id))));
      if (!i) return false;
      i.focus();
      i.click();
      return true;
    })
    .catch(() => false);
  if (!filled) {
    // dự phòng: input text đầu tiên hiển thị (không phải ô tìm kiếm quốc gia)
    await page
      .evaluate(() => {
        const i = [...document.querySelectorAll('input[type="text"]')].find((x) => x.offsetParent !== null);
        if (i) i.focus();
        return !!i;
      })
      .catch(() => false);
  }
  await page.keyboard.type(phone, { delay: 30 }).catch(() => {});
  await sleep(400);
}

async function clickSmsButton(page) {
  // Nút Send SMS bị khóa tới khi điền đủ SĐT — chờ bật rồi bấm
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    const clicked = await page
      .evaluate(() => {
        const btns = [...document.querySelectorAll('[role="button"], button')]
          .filter((b) => /sms/i.test((b.innerText || '').trim())
            && b.getAttribute('aria-disabled') !== 'true'
            && (b.offsetParent !== null || b.getClientRects().length > 0));
        if (!btns.length) return false;
        const b = btns[btns.length - 1];
        b.scrollIntoView({ block: 'center' });
        const o = { bubbles: true, cancelable: true, view: window };
        for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          b.dispatchEvent(new MouseEvent(t, o));
        }
        return true;
      })
      .catch(() => false);
    if (clicked) return;
    await sleep(1000);
  }
  await errorShot(page, 'sync-error.png');
  throw new Error('Không bấm được nút "Send Verification SMS" — có thể chưa điền đủ SĐT. Hãy kiểm tra Chrome.');
}

module.exports = {
  needsDeveloperRegistration,
  REG_FORWARD_RES,
  otpInputVisible,
  clickEnabledMatching,
  driveRegistrationDialogs,
  runDeveloperRegistration,
  fillOtpInput,
  resendRegisterSms,
  backToVerification,
  verifyFormVisible,
  openCountryCombobox,
  pickCountryOption,
  fillPhoneInput,
  clickSmsButton,
};
