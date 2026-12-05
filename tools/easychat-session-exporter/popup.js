const fbStatusEl = document.getElementById('fbStatus');
const fbUidEl = document.getElementById('fbUid');
const cookieCountEl = document.getElementById('cookieCount');
const envInfoEl = document.getElementById('envInfo');
const copyBtn = document.getElementById('copyBtn');
const downloadBtn = document.getElementById('downloadBtn');
const statusEl = document.getElementById('status');

let currentPayload = null;
let currentEncoded = '';

function showStatus(isOk, text) {
  statusEl.className = isOk ? 'show-ok' : 'show-err';
  statusEl.textContent = text;
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function collectSession() {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Ho_Chi_Minh';
  const lang = navigator.language || 'vi-VN';
  const langs = Array.isArray(navigator.languages) && navigator.languages.length ? navigator.languages.slice(0, 5) : [lang];
  envInfoEl.textContent = `${tz} · ${lang}`;

  const [fbCookies, msgrCookies] = await Promise.all([
    chrome.cookies.getAll({ domain: 'facebook.com' }),
    chrome.cookies.getAll({ domain: 'messenger.com' }).catch(() => [])
  ]);

  const mergedMap = new Map();
  for (const c of [...fbCookies, ...msgrCookies]) {
    if (!c || !c.name || !c.value) continue;
    const key = `${c.domain}|${c.path}|${c.name}`;
    mergedMap.set(key, {
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || '/',
      secure: Boolean(c.secure),
      httpOnly: Boolean(c.httpOnly),
      sameSite: c.sameSite || undefined,
      expirationDate: c.expirationDate || undefined
    });
  }

  const cookies = Array.from(mergedMap.values());
  const cUser = cookies.find((c) => c.name === 'c_user' && /^\d+$/.test(String(c.value || '')));
  const xs = cookies.find((c) => c.name === 'xs' && String(c.value || '').trim());

  cookieCountEl.textContent = String(cookies.length);

  if (!cUser || !xs) {
    fbStatusEl.textContent = 'Chưa đăng nhập Facebook';
    fbStatusEl.className = 'val err';
    fbUidEl.textContent = '—';
    copyBtn.disabled = true;
    downloadBtn.disabled = true;
    showStatus(false, 'Hãy mở facebook.com và đăng nhập tài khoản trước, sau đó mở lại tiện ích này.');
    return;
  }

  fbStatusEl.textContent = 'Đã đăng nhập ✓';
  fbStatusEl.className = 'val ok';
  fbUidEl.textContent = cUser.value;

  currentPayload = {
    format: 'easychat_session_v1',
    exported_at: new Date().toISOString(),
    uid: cUser.value,
    env: {
      userAgent: navigator.userAgent || '',
      language: lang,
      languages: langs,
      timezone: tz,
      platform: navigator.platform || 'Win32',
      screen: {
        width: Number(window.screen?.width || 1366),
        height: Number(window.screen?.height || 768)
      }
    },
    cookies
  };

  currentEncoded = 'EASYCHAT_SESSION_V1:' + toBase64Utf8(JSON.stringify(currentPayload));
  copyBtn.disabled = false;
  downloadBtn.disabled = false;
}

copyBtn.addEventListener('click', async () => {
  if (!currentEncoded) return;
  try {
    await navigator.clipboard.writeText(currentEncoded);
    showStatus(true, '✅ Đã sao chép Mã Phiên! Giờ dán vào mục "Nhập bằng Mã Phiên / Cookie" trên EasyChat Desktop.');
  } catch (err) {
    showStatus(false, 'Không sao chép được vào clipboard: ' + (err?.message || err));
  }
});

downloadBtn.addEventListener('click', () => {
  if (!currentPayload) return;
  const blob = new Blob([JSON.stringify(currentPayload, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `easychat-session-${currentPayload.uid}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showStatus(true, '✅ Đã tải file phiên JSON thành công!');
});

collectSession().catch((err) => {
  fbStatusEl.textContent = 'Lỗi đọc phiên';
  fbStatusEl.className = 'val err';
  showStatus(false, 'Lỗi: ' + (err?.message || err));
});
