const {
  DEPS,
  lastPasswords,
  setStatus,
  errorShot,
  sleep,
} = require('./chromeRunner');

const CONTINUE_RE = '^(?:tiếp|tiếp tục|next|continue|siguiente|continuar|avançar|continuer|weiter)$';

const OTHER_RADIO_RE = '^(?:khác|other|otro|outro|autre)\\b';

const BUSINESS_RE = '^(?:kinh doanh|business|negocios|negócios?|affaires)\\b';

const CREATE_RE = '^(?:tạo ứng dụng|create app|crear aplicaci[oó]n|criar aplicativo|créer une application)$';

const SAVE_WEBHOOK_RE = '^(?:xác minh và lưu|verify and save|verificar y guardar)$';

const CONFIRM_SUBSCRIBE_RE = '^(?:confirm|xác nhận|done|xong|lưu|save|hoàn tất|ok)$';

async function typeIntoTaggedInput(page, tag, value) {
  const sel = 'input[data-crm-auto-input="' + tag + '"]';
  const handle = await page.$(sel);
  if (!handle) return false;
  await page.evaluate((el) => {
    el.scrollIntoView({ block: 'center' });
    el.focus();
  }, handle).catch(() => {});
  await handle.click({ clickCount: 3 }).catch(() => {});
  await page.keyboard.down('Control').catch(() => {});
  await page.keyboard.press('KeyA').catch(() => {});
  await page.keyboard.up('Control').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  const text = String(value || '').trim();
  if (text) {
    await handle.type(text, { delay: 5 }).catch(async () => {
      await page.keyboard.type(text, { delay: 5 }).catch(() => {});
    });
  }
  await page.evaluate((el, v) => {
    if ((el.value || '').trim() !== v) {
      const prev = el.value;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(el, v);
      else el.value = v;
      if (el._valueTracker && typeof el._valueTracker.setValue === 'function') {
        el._valueTracker.setValue(prev);
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, cancelable: true, inputType: 'insertText', data: v }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, handle, text).catch(() => {});
  await sleep(120);
  return true;
}

async function tagAppCreationInputs(page) {
  return page.evaluate(() => {
    if (!document.body) return { hasName: false, hasEmail: false, emailValue: '' };
    const isFormInput = (el) => {
      if (!el || el.disabled || el.readOnly) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 50 || r.height < 14 || r.top < 95) return false;
      if (el.closest('header, nav, [role="banner"], [role="navigation"], [role="search"]')) return false;
      const t = String(el.getAttribute('type') || el.type || 'text').toLowerCase();
      if (!['text', 'email', ''].includes(t)) return false;
      const hint = [el.placeholder, el.getAttribute('aria-label'), el.name, el.id].filter(Boolean).join(' ').toLowerCase();
      if (/search|tìm kiếm|buscar|pesquisar|rechercher/.test(hint)) return false;
      return true;
    };
    // Also clear any accidental value typed into the top header search input
    for (const s of document.querySelectorAll('header input, nav input, [role="banner"] input, [role="search"] input')) {
      if (s && s.value) {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(s, '');
        else s.value = '';
        s.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    const formInputs = [...document.querySelectorAll('input')].filter(isFormInput)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const byHeading = (re) => {
      for (const lb of [...document.querySelectorAll('label')]) {
        const t = ((lb.innerText || lb.textContent) || '').trim().toLowerCase();
        if (re.test(t)) {
          const forId = lb.getAttribute('for');
          const el = (forId ? document.getElementById(forId) : null) || lb.querySelector('input');
          if (isFormInput(el)) return el;
        }
      }
      for (const el of formInputs) {
        const lblIds = (el.getAttribute('aria-labelledby') || '').split(/\s+/).filter(Boolean);
        const lblText = lblIds.map((id) => document.getElementById(id)?.innerText || '').join(' ').toLowerCase();
        if (lblText && re.test(lblText)) return el;
        const ownHint = ((el.placeholder || '') + ' ' + (el.getAttribute('aria-label') || '')).toLowerCase();
        if (ownHint && re.test(ownHint)) return el;
      }
      for (const node of [...document.querySelectorAll('span, div, label, h2, h3, h4')]) {
        const txt = (node.innerText || '').trim();
        if (!txt || txt.length > 140 || !re.test(txt.toLowerCase())) continue;
        let anc = node.parentElement;
        for (let up = 0; up < 6 && anc && anc !== document.body; up++) {
          const cands = [...anc.querySelectorAll('input')].filter(isFormInput);
          if (cands.length === 1) return cands[0];
          if (cands.length > 1) break;
          anc = anc.parentElement;
        }
      }
      return null;
    };
    let nameEl = byHeading(/tên ứng dụng|app name|nombre de la aplicaci|nome do aplicativo|nom de l'application/i);
    let emailEl = byHeading(/email liên hệ|contact email|correo electr|e-mail de contato|e-mail de contact|contact e-mail/i);
    if ((!nameEl || !emailEl) && formInputs.length >= 2) {
      if (!nameEl) nameEl = formInputs[0];
      if (!emailEl) emailEl = formInputs.find((i) => i !== nameEl) || formInputs[1];
    }
    for (const old of document.querySelectorAll('[data-crm-auto-input]')) old.removeAttribute('data-crm-auto-input');
    if (nameEl) nameEl.setAttribute('data-crm-auto-input', 'app-name');
    if (emailEl && emailEl !== nameEl) emailEl.setAttribute('data-crm-auto-input', 'contact-email');
    return {
      hasName: Boolean(nameEl),
      hasEmail: Boolean(emailEl && emailEl !== nameEl),
      emailValue: emailEl ? String(emailEl.value || '').trim() : ''
    };
  }).catch(() => ({ hasName: false, hasEmail: false, emailValue: '' }));
}

async function fillContactEmail(page, email) {
  const info = await tagAppCreationInputs(page);
  if (!info.hasEmail) throw new Error('Không tìm thấy ô "Email liên hệ" trên form.');
  await typeIntoTaggedInput(page, 'contact-email', email);
}

async function clickMatching(page, source, selector) {
  return page.evaluate((source, selector) => {
    const re = new RegExp(source, 'i');
    const els = [...document.querySelectorAll(selector)];
    const matches = els.filter((el) => {
      const visible = el.offsetParent !== null || el.getClientRects().length > 0;
      if (!visible || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const t = String(el.innerText || el.textContent || '').replace(/[\u200b\ufeff]/g, '').trim();
      return t && re.test(t);
    });
    if (!matches.length) return false;
    const el = matches[matches.length - 1];
    el.scrollIntoView({ block: 'center' });
    const opts = { bubbles: true, cancelable: true, view: window };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      el.dispatchEvent(new MouseEvent(type, opts));
    }
    return true;
  }, source, selector).catch(() => false);
}

async function passwordVisible(page) {
  return page
    .evaluate(() => {
      // Dialog re-auth mới của Meta render input không có #ajax_password /
      // data-testid cũ — thêm input[type="password"] nhìn thấy được làm
      // fallback (reproduce 2026-10-07 17:4x: "Hãy nhập lại mật khẩu" hiện
      // giữa flow Tạo ứng dụng mà automation không nhận ra, job đứng mãi).
      const i = document.querySelector('#ajax_password, input[data-testid="reauth_password_field"], input[type="password"]');
      return !!(i && i.offsetParent);
    })
    .catch(() => false);
}

async function dismissPopups(page) {
  return page
    .evaluate(() => {
      const vis = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
      const dlgs = [...document.querySelectorAll('[role="dialog"], div[aria-modal="true"]')].filter(vis);
      for (const d of dlgs) {
        // FB chèn zero-width space vào text nút ("Close ​") — phải bóc trước
        // khi khớp regex, không thì popup "new way to create apps" không bao
        // giờ được gỡ và đè wizard cả phút quét Use cases (reproduce 03-11).
        const t = String(d.innerText || '').replace(/[\u200b\ufeff]/g, '').toLowerCase();
        const btns = [...d.querySelectorAll('[role="button"], button')];
        // Popup "new way to create apps" → bấm Create app để tiếp tục
        const createBtn = btns.find((b) => /^(?:create app|tạo ứng dụng)$/i.test(String(b.innerText || '').replace(/[\u200b\ufeff]/g, '').trim()));
        if (createBtn && /new way|cách mới|new system/.test(t)) {
          createBtn.scrollIntoView({ block: 'center' });
          createBtn.click();
          return 'create-app';
        }
        // Popup thông báo chung → bấm Got it / OK / Close / X để đóng
        const dismiss = btns.find((b) => {
          const label = String(b.innerText || '').replace(/[\u200b\ufeff]/g, '').trim();
          return /^(?:got it|đã hiểu|ok|x|close|đóng)$/i.test(label)
            || (b.getAttribute('aria-label') || '').toLowerCase() === 'close';
        });
        if (dismiss && !/gỡ ứng dụng|remove app/i.test(t)) {
          dismiss.click();
          return 'dismissed';
        }
      }
      return null;
    })
    .catch(() => null);
}

async function clickWhenAvailableSoft(job, page, source, selector, timeoutMs) {
  let deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await passwordVisible(page)) {
      await askPassword(job, page);
      deadline = Date.now() + timeoutMs;
      continue;
    }
    await dismissPopups(page);
    if (await clickMatching(page, source, selector)) return true;
    await sleep(1000);
  }
  return false;
}

async function clickWhenAvailable(job, page, source, selector, timeoutMs, label) {
  const ok = await clickWhenAvailableSoft(job, page, source, selector, timeoutMs);
  if (!ok) {
    await errorShot(page, 'sync-error.png');
    throw new Error(`Không tìm thấy bước "${label}" trong ${Math.round(timeoutMs / 1000)}s — Facebook có thể đã đổi luồng. Hãy kiểm tra cửa sổ Chrome.`);
  }
}

async function pickOtherOption(job, page) {
  const deadline = Date.now() + 90000;
  let filterDone = false;
  let cardDone = false;
  while (Date.now() < deadline && !cardDone) {
    // Popup FB (vd quảng cáo "new way to create apps") đè lên Use cases làm
    // quét không thấy option — gỡ mỗi vòng như clickWhenAvailable đã làm.
    await dismissPopups(page);
    const res = await page
      .evaluate((filterDone) => {
        const vis = (el) => el.offsetParent !== null || el.getClientRects().length > 0;
        const clickEl = (el) => {
          el.scrollIntoView({ block: 'center' });
          const input = el.querySelector('input[type="radio"], input[type="checkbox"]');
          const target = input || el;
          const o = { bubbles: true, cancelable: true, view: window };
          for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            target.dispatchEvent(new MouseEvent(t, o));
          }
        };
        // Pha A: filter "Khác (n)" / "Others (n)"
        if (!filterDone) {
          const f = [...document.querySelectorAll('[role="radio"], [role="gridcell"], label, [role="option"], [role="tab"], [role="button"]')]
            .find((el) => vis(el) && /^(?:khác|others?)\s*\(\d+\)/i.test((el.innerText || '').trim()));
          if (f) { clickEl(f); return { act: 'filter' }; }
          return { act: null };
        }
        // Pha B: card "Other / Khác" — ưu tiên card có ghi chú legacy/trải nghiệm cũ
        const cands = [...document.querySelectorAll('[role="button"], [role="radio"], [role="gridcell"], button, label')]
          .filter((el) => vis(el) && /^(?:other|khác)\b/i.test((el.innerText || '').trim()));
        if (!cands.length) return { act: null };
        const legacy = cands.find((el) => /legacy|trải nghiệm cũ|going away/i.test(el.innerText || ''));
        clickEl(legacy || cands[cands.length - 1]);
        return { act: 'card' };
      }, filterDone)
      .catch(() => ({ act: null }));

    if (res.act === 'filter') { filterDone = true; await sleep(2500); continue; }
    if (res.act === 'card') { cardDone = true; break; }
    // Nếu vẫn đang kẹt ở màn "Chi tiết ứng dụng" (do cú click Tiếp đầu tiên chỉ mới blur input), bấm lại Tiếp
    if (!filterDone) {
      const stillOnAppDetails = await page.evaluate(() => {
        return /tên ứng dụng|app name|email liên hệ|contact email/i.test(document.body?.innerText || '')
          && !/khác\s*\(\d+\)|others?\s*\(\d+\)|legacy|trải nghiệm cũ/i.test(document.body?.innerText || '');
      }).catch(() => false);
      if (stillOnAppDetails) {
        await clickMatching(page, CONTINUE_RE, '[role="button"], button');
      }
    }
    await sleep(1500);
  }
  return cardDone;
}

function askPassword(job, page) {
  // Worker tab chạy song song có thể gặp form re-auth cùng lúc — xếp hàng để
  // job.waitPwd (1 slot) không bị đè; mật khẩu đã nhập trong phiên được tái dùng
  // nên lần chờ sau thường tự điền, không hỏi lại user thêm lần nữa.
  job.pwdChain = (job.pwdChain || Promise.resolve()).catch(() => {});
  return job.pwdChain.then(() => askPasswordOnce(job, page));
}

async function askPasswordOnce(job, page) {
  return (async () => {
    // Ưu tiên mật khẩu user đã nhập trong phiên này (theo uid, chỉ giữ trong RAM)
    const lp = lastPasswords.get(job.uid);
    if (lp) {
      setStatus(job, 'verifying', 'Đang dùng mật khẩu đã lưu trong phiên để xác nhận…');
      await fillPassword(page, lp);
      await sleep(3000);
      if (!(await passwordVisible(page))) return 'handled';
      lastPasswords.delete(job.uid); // sai — phải hỏi lại user
    }
    setStatus(job, 'need_password',
      'Facebook yêu cầu nhập mật khẩu để xác nhận. Vui lòng nhập trong CRM rồi bấm "Gửi mật khẩu".');
    const pwd = await waitUserPassword(job);
    lastPasswords.set(job.uid, pwd);
    setStatus(job, 'verifying', 'Đang gửi mật khẩu xác nhận tới Facebook…');
    const ok = await fillPassword(page, pwd);
    if (!ok) throw new Error('Không điền được mật khẩu vào form xác nhận của Facebook.');
    await sleep(3500);
    const still = await passwordVisible(page);
    if (still) {
      setStatus(job, 'need_password', 'Facebook chưa chấp nhận mật khẩu (có thể sai). Vui lòng nhập lại.');
      const pwd2 = await waitUserPassword(job);
      lastPasswords.set(job.uid, pwd2);
      setStatus(job, 'verifying', 'Đang gửi lại mật khẩu…');
      await fillPassword(page, pwd2);
      await sleep(3500);
    }
    return 'handled';
  })();
}

async function fillPassword(page, pwd) {
  const input = await page
    .waitForSelector('#ajax_password, input[data-testid="reauth_password_field"], input[type="password"]',
      { timeout: 15000, visible: true })
    .catch(() => null);
  if (!input) return false;
  await input.click({ clickCount: 3 }).catch(() => {}); // chọn sẵn text cũ để thay thế
  await input.type(pwd, { delay: 15 }).catch(() => {});
  await sleep(300);
  // Gửi bằng Enter ngay trên ô mật khẩu — form submit gốc của trình duyệt
  await page.keyboard.press('Enter').catch(() => {});
  await sleep(2000);
  return true;
}

function waitUserPassword(job) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      job.waitPwd = null;
      reject(new Error('Không nhận được mật khẩu trong 10 phút. Hãy chạy lại Đồng bộ.'));
    }, 600000);
    job.waitPwd = {
      resolve: (v) => { clearTimeout(t); job.waitPwd = null; resolve(v); },
      reject: (e) => { clearTimeout(t); job.waitPwd = null; reject(e); },
    };
  });
}

async function pollAndFill(page, appName, email) {
  const deadline = Date.now() + 90000;
  const startedAt = Date.now();
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      await dismissPopups(page);
      const info = await tagAppCreationInputs(page);
      // Wait until both Name and Email inputs are rendered (or 6s if only Name exists)
      if (info.hasName && (info.hasEmail || Date.now() - startedAt > 6000)) {
        await typeIntoTaggedInput(page, 'app-name', appName);
        let after = await tagAppCreationInputs(page);
        if (!after.hasEmail) {
          await sleep(1200);
          after = await tagAppCreationInputs(page);
        }
        if (after.hasEmail) {
          if (email && String(email).trim()) {
            await typeIntoTaggedInput(page, 'contact-email', String(email).trim());
          }
          const finalCheck = await tagAppCreationInputs(page);
          const filled = Boolean(finalCheck.emailValue);
          return { done: true, emailFilled: filled, needEmail: !filled };
        }
        return { done: true, emailFilled: false, needEmail: true };
      }
    } catch (e) {
      const msg = String(e?.message || e);
      if (/target closed|session closed|browser has been closed/i.test(msg)) {
        return { done: false, reason: msg };
      }
      lastErr = msg;
    }
    await sleep(600);
  }
  return { done: false, reason: lastErr || 'timeout' };
}

async function clickWhenEnabled(page, source, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await page
      .evaluate((source) => {
        const re = new RegExp(source, 'i');
        const els = [...document.querySelectorAll('[role="button"], button')].filter((el) => {
          if (el.getAttribute('aria-disabled') === 'true') return false;
          const visible = el.offsetParent !== null || el.getClientRects().length > 0;
          if (!visible || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
          const t = (el.innerText || '').trim();
          return t && re.test(t);
        });
        if (!els.length) return false;
        const el = els[els.length - 1];
        el.scrollIntoView({ block: 'center' });
        const opts = { bubbles: true, cancelable: true, view: window };
        for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
          el.dispatchEvent(new MouseEvent(type, opts));
        }
        return true;
      }, source)
      .catch(() => false);
    if (ok) return true;
    await sleep(300);
  }
  return false;
}

module.exports = {
  CONTINUE_RE,
  OTHER_RADIO_RE,
  BUSINESS_RE,
  CREATE_RE,
  SAVE_WEBHOOK_RE,
  CONFIRM_SUBSCRIBE_RE,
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
  fillPassword,
  waitUserPassword,
  pollAndFill,
  clickWhenEnabled,
};
