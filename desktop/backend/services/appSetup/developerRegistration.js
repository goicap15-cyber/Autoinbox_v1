const {
  DEPS,
  jobs,
  waitRegisterInput,
  setStatus,
  errorShot,
  sleep,
  setAutomationChromeVisible,
} = require('./chromeRunner');
const {
  dismissPopups,
  clickMatching,
  passwordVisible,
  askPassword,
} = require('./domHelpers');

const HARDCODED_META_PAY_CARD = {
  cardNumber: '5378727128940963',
  expiry: '10/28',
  cvv: '865',
  autoClickSave: true,
};

const BILLING_ADDRESS_BY_COUNTRY = {
  'united states': [
    { fullName: 'Michael Anderson', address: '1240 SW Morrison St', city: 'Portland', region: 'Oregon', postcode: '97205' },
    { fullName: 'David Thompson', address: '415 Mission St', city: 'San Francisco', region: 'California', postcode: '94105' },
    { fullName: 'James Miller', address: '800 Congress Ave', city: 'Austin', region: 'Texas', postcode: '78701' },
  ],
  vietnam: [
    { fullName: 'Nguyen Van Minh', address: '125 Nguyen Hue', city: 'Ho Chi Minh City', region: 'Ho Chi Minh', postcode: '700000' },
    { fullName: 'Tran Quoc Anh', address: '48 Hang Bai', city: 'Hanoi', region: 'Hanoi', postcode: '100000' },
    { fullName: 'Le Hoang Nam', address: '210 Bach Dang', city: 'Da Nang', region: 'Da Nang', postcode: '550000' },
  ],
  'united kingdom': [
    { fullName: 'Oliver Bennett', address: '221B Baker Street', city: 'London', region: 'Greater London', postcode: 'NW1 6XE' },
    { fullName: 'Harry Wilson', address: '45 King Street', city: 'Manchester', region: 'Greater Manchester', postcode: 'M2 4LQ' },
  ],
  canada: [
    { fullName: 'Liam Tremblay', address: '200 Bay Street', city: 'Toronto', region: 'Ontario', postcode: 'M5J 2J2' },
  ],
  australia: [
    { fullName: 'Jack Mitchell', address: '200 George St', city: 'Sydney', region: 'New South Wales', postcode: '2000' },
  ],
  singapore: [
    { fullName: 'Daniel Tan', address: '10 Bayfront Ave', city: 'Singapore', region: 'Central Singapore', postcode: '018956' },
  ],
  malaysia: [
    { fullName: 'Amirul Hakim', address: '88 Jalan Ampang', city: 'Kuala Lumpur', region: 'Wilayah Persekutuan', postcode: '50450' },
  ],
  thailand: [
    { fullName: 'Somchai Prasert', address: '991 Rama I Rd', city: 'Bangkok', region: 'Bangkok', postcode: '10330' },
  ],
  indonesia: [
    { fullName: 'Budi Santoso', address: 'Jl. Jend. Sudirman Kav. 52', city: 'Jakarta', region: 'DKI Jakarta', postcode: '12190' },
  ],
  philippines: [
    { fullName: 'Marco Santos', address: '6750 Ayala Ave', city: 'Makati', region: 'Metro Manila', postcode: '1226' },
  ],
  germany: [
    { fullName: 'Lukas Weber', address: 'Friedrichstrasse 120', city: 'Berlin', region: 'Berlin', postcode: '10117' },
  ],
  france: [
    { fullName: 'Lucas Martin', address: '25 Rue de Rivoli', city: 'Paris', region: 'Ile-de-France', postcode: '75004' },
  ],
  japan: [
    { fullName: 'Kenji Sato', address: '1-1-2 Otemachi', city: 'Chiyoda-ku', region: 'Tokyo', postcode: '100-0004' },
  ],
  'south korea': [
    { fullName: 'Minjun Kim', address: '152 Teheran-ro', city: 'Gangnam-gu', region: 'Seoul', postcode: '06236' },
  ],
  india: [
    { fullName: 'Aarav Sharma', address: '14 MG Road', city: 'Bengaluru', region: 'Karnataka', postcode: '560001' },
  ],
};

function resolveBillingByCountry(countryName) {
  const norm = String(countryName || '').trim().toLowerCase();
  let list = BILLING_ADDRESS_BY_COUNTRY[norm];
  if (!list) {
    const matchedKey = Object.keys(BILLING_ADDRESS_BY_COUNTRY).find((k) => norm.includes(k) || k.includes(norm));
    list = matchedKey ? BILLING_ADDRESS_BY_COUNTRY[matchedKey] : BILLING_ADDRESS_BY_COUNTRY['united states'];
  }
  return list[Math.floor(Math.random() * list.length)];
}

function resolveMetaPayCardData(countryName) {
  const cardNumber = String(HARDCODED_META_PAY_CARD.cardNumber || '').replace(/\s+/g, '');
  const expiry = String(HARDCODED_META_PAY_CARD.expiry || '').trim();
  const cvv = String(HARDCODED_META_PAY_CARD.cvv || '').trim();
  if (!cardNumber || !expiry || !cvv) return null;
  const billing = resolveBillingByCountry(countryName);
  return {
    cardNumber,
    expiry,
    cvv,
    fullName: billing.fullName,
    address: billing.address,
    city: billing.city,
    region: billing.region,
    postcode: billing.postcode,
    autoClickSave: HARDCODED_META_PAY_CARD.autoClickSave !== false,
  };
}

async function clickVisibleTextMatch(page, textPatterns, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  const serialized = textPatterns.map((p) => (p instanceof RegExp ? p.source : String(p)));
  while (Date.now() < deadline) {
    const clicked = await page
      .evaluate((patterns) => {
        const res = patterns.map((s) => new RegExp(s, 'i'));
        const isVis = (el) => {
          if (!el) return false;
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const candidates = [...document.querySelectorAll('a, button, [role="button"], [role="presentation"], [role="none"], span, div')];
        for (const re of res) {
          const matches = candidates.filter((el) => {
            if (!isVis(el)) return false;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
            const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
            return txt && re.test(txt);
          });
          if (matches.length) {
            matches.sort((a, b) => a.getBoundingClientRect().height - b.getBoundingClientRect().height);
            const target = matches[0].closest('[role="button"], button, a, [role="presentation"], [role="none"]') || matches[0];
            target.scrollIntoView({ block: 'center' });
            const rect = target.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          }
        }
        return null;
      }, serialized)
      .catch(() => null);
    if (clicked && Number.isFinite(clicked.x) && Number.isFinite(clicked.y)) {
      await page.mouse.click(clicked.x, clicked.y).catch(() => {});
      return true;
    }
    await sleep(600);
  }
  return false;
}

async function openMetaPayCardForm(job, page) {
  const returnUrl = await page.evaluate(() => location.href).catch(() => 'https://developers.facebook.com/apps/');
  setStatus(job, 'verifying', 'Gặp xác minh SĐT — đang mở Meta Pay Wallet và form thêm thẻ...');
  if (typeof setAutomationChromeVisible === 'function') setAutomationChromeVisible(true);

  await page
    .goto('https://accountscenter.facebook.com/meta_pay_wallet', { waitUntil: 'domcontentloaded', timeout: 45000 })
    .catch(() => {});
  await sleep(2500);

  const clickedAdd = await clickVisibleTextMatch(
    page,
    ['^(?:add payment method|thêm phương thức thanh toán)$', '(?:add payment method|thêm phương thức thanh toán)'],
    18000
  );
  if (clickedAdd) {
    await sleep(1800);
    await clickVisibleTextMatch(
      page,
      ['^(?:credit or debit card|thẻ tín dụng hoặc thẻ ghi nợ)$', '(?:credit or debit card|thẻ tín dụng hoặc thẻ ghi nợ)'],
      15000
    );
    await sleep(1200);
  }
  if (typeof setAutomationChromeVisible === 'function') setAutomationChromeVisible(true);
  return { returnUrl, clickedAdd };
}

async function typeIntoMetaPayInput(page, includePatterns, excludePatterns, value, timeoutMs = 10000) {
  if (!value) return false;
  const deadline = Date.now() + timeoutMs;
  const inc = includePatterns.map((p) => (p instanceof RegExp ? p.source : String(p)));
  const exc = (excludePatterns || []).map((p) => (p instanceof RegExp ? p.source : String(p)));

  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const handle = await frame
        .evaluateHandle((incSrc, excSrc) => {
          const incRes = incSrc.map((s) => new RegExp(s, 'i'));
          const excRes = excSrc.map((s) => new RegExp(s, 'i'));
          const isVis = (el) => {
            if (!el || el.disabled) return false;
            const st = window.getComputedStyle(el);
            if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
            const r = el.getBoundingClientRect();
            return r.width > 10 && r.height > 10;
          };
          const inputs = [...document.querySelectorAll('input')].filter(isVis);
          for (const el of inputs) {
            const type = (el.type || 'text').toLowerCase();
            if (!['text', 'tel', 'number', 'password', ''].includes(type)) continue;
            const labelEl = el.id ? document.querySelector(`label[for="${CSS.escape(el.id)}"]`) : null;
            const parentText = el.closest('label, [role="group"], div')?.innerText || '';
            const meta = [
              el.placeholder || '',
              el.getAttribute('aria-label') || '',
              el.name || '',
              el.id || '',
              el.getAttribute('autocomplete') || '',
              labelEl ? labelEl.innerText : '',
              parentText.slice(0, 120),
            ].join(' | ');
            if (excRes.some((re) => re.test(meta))) continue;
            if (incRes.some((re) => re.test(meta))) {
              el.scrollIntoView({ block: 'center' });
              return el;
            }
          }
          return null;
        }, inc, exc)
        .catch(() => null);

      const elem = handle && handle.asElement ? handle.asElement() : null;
      if (elem) {
        await sleep(150);
        await elem.click({ clickCount: 3 }).catch(() => {});
        await page.keyboard.press('Backspace').catch(() => {});
        await page.keyboard.type(String(value), { delay: 55 + Math.floor(Math.random() * 40) }).catch(() => {});
        await elem.dispose().catch(() => {});
        await sleep(250);
        return true;
      }
      if (handle) await handle.dispose().catch(() => {});
    }
    await sleep(400);
  }
  return false;
}

async function readMetaPayCountry(page) {
  for (const frame of page.frames()) {
    const val = await frame
      .evaluate(() => {
        const els = [...document.querySelectorAll('input[role="combobox"], input[aria-label*="Country" i], input[aria-label*="Quốc gia" i]')];
        const vis = els.find((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 10 && r.height > 10;
        });
        return vis ? String(vis.value || '').trim() : '';
      })
      .catch(() => '');
    if (val) return val;
  }
  return 'United States';
}

async function fillMetaPayCardForm(job, page) {
  if (!HARDCODED_META_PAY_CARD.cardNumber || !HARDCODED_META_PAY_CARD.expiry || !HARDCODED_META_PAY_CARD.cvv) {
    return { filled: false, reason: 'missing_card_config' };
  }

  setStatus(job, 'verifying', 'Đang tự động điền thông tin thẻ và địa chỉ theo quốc gia...');
  await sleep(1500);

  const okNumber = await typeIntoMetaPayInput(
    page,
    ['cc-number', 'card\\s*number', 'credit or debit card number', 'số thẻ'],
    [],
    HARDCODED_META_PAY_CARD.cardNumber,
    15000
  );
  if (!okNumber) {
    return { filled: false, reason: 'card_input_not_found' };
  }

  await typeIntoMetaPayInput(page, ['cc-exp', 'expiry date', 'mm\\s*/\\s*yy', 'hết hạn'], [], HARDCODED_META_PAY_CARD.expiry, 6000);
  await typeIntoMetaPayInput(page, ['cc-csc', '\\bcvv\\b', '\\bcvc\\b', 'security\\s*code', 'mã bảo mật'], [], HARDCODED_META_PAY_CARD.cvv, 6000);

  const detectedCountry = await readMetaPayCountry(page);
  const card = resolveMetaPayCardData(detectedCountry);
  setStatus(job, 'verifying', `Đang điền địa chỉ theo quốc gia: ${detectedCountry}...`);

  await typeIntoMetaPayInput(page, ['\\bname\\b', 'full\\s*name', 'họ và tên', 'tên đầy đủ'], ['cc-number', 'card\\s*number', 'town/city'], card.fullName, 6000);
  await typeIntoMetaPayInput(
    page,
    ['address-line1', '\\baddress\\b', 'street\\s*address', 'địa chỉ'],
    ['address-line2', 'address\\s*line\\s*2', 'dòng\\s*2', 'optional'],
    card.address,
    6000
  );
  await typeIntoMetaPayInput(page, ['address-level2', 'town/city', '\\bcity\\b', 'thành phố'], [], card.city, 5000);
  await typeIntoMetaPayInput(
    page,
    ['address-level1', 'county or region', '\\bstate\\b', 'province', 'tỉnh', 'bang'],
    ['country or region', 'united states'],
    card.region,
    4000
  );
  await typeIntoMetaPayInput(page, ['postal-code', 'postcode', '\\bzip\\b', 'postal', 'mã bưu'], [], card.postcode, 5000);

  let clickedSave = false;
  if (card.autoClickSave) {
    await sleep(900);
    clickedSave = await clickVisibleTextMatch(page, ['^(?:save|lưu)$'], 8000);
    if (clickedSave) {
      await sleep(3000);
    }
  }

  return { filled: true, clickedSave, country: detectedCountry };
}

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
  let paymentPromptHandled = false;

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

    if (!infoAsked && !paymentPromptHandled && (await verifyFormVisible(page))) {
      paymentPromptHandled = true;
      const { returnUrl } = await openMetaPayCardForm(job, page);
      const fillResult = await fillMetaPayCardForm(job, page);
      const waitMsg = fillResult.filled
        ? (fillResult.clickedSave
            ? 'Đã tự điền thông tin thẻ và bấm Save trên Chrome. Nếu có xác minh 3DS/OTP ngân hàng hãy hoàn tất, xong bấm "Hoàn tất" tại đây để tiếp tục.'
            : 'Đã tự điền thông tin thẻ trên Chrome — vui lòng kiểm tra lại và bấm Save, xong bấm "Hoàn tất" tại đây để tiếp tục.')
        : 'Facebook yêu cầu xác minh. Chrome đã mở sẵn form thêm thẻ — vui lòng tự điền thông tin thẻ và bấm Save trên Chrome, xong bấm "Hoàn tất" tại đây để tiếp tục.';
      setStatus(job, 'register_payment_wait', waitMsg);
      const paymentAction = await waitRegisterInput(
        job,
        'paymentDone',
        1200000,
        'Không nhận được xác nhận hoàn tất trong 20 phút. Hãy chạy lại.'
      );
      setStatus(job, 'verifying', 'Đang quay lại trang đăng ký Meta Developer...');
      await page.goto(returnUrl || 'https://developers.facebook.com/apps/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await sleep(2500);
      if (paymentAction !== 'use_phone') {
        continue;
      }
    }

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
