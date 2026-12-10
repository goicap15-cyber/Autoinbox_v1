const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const { execFile, spawn, spawnSync } = childProcess;

const chromeResolverPath = [
  path.resolve(__dirname, '../../../chrome-bundling/resolveChromePath.js'),
  path.resolve(__dirname, '../../../../chrome-bundling/resolveChromePath.js'),
  path.resolve(__dirname, '../../../../../desktop/chrome-bundling/resolveChromePath.js'),
].find((p) => fs.existsSync(p)) || '../../../../chrome-bundling/resolveChromePath';
const { resolveChromePath, findSystemChromePath } = require(chromeResolverPath);
const { resolveBinRoot, loadPuppeteer } = require('../../utils/appResourceRoot');
const { APP_DATA_ROOT } = require('../../utils/appDataRoot');
const db = require('../../database/db');
const { decryptToken } = require('../../utils/tokenEncryption');
const { generateTotp } = require('../../utils/totp');

const state = { activeId: null };
const PAGE_FIELDS = ['message_reads', 'messages', 'messaging_postbacks'];

async function launchWithVisibleSpawn(fn) {
  const origSpawn = childProcess.spawn;
  childProcess.spawn = function visibleChromeSpawn(cmd, spawnArgs, opts) {
    if (opts && typeof opts === 'object' && /chrome/i.test(String(cmd || ''))) {
      opts = { ...opts, windowsHide: false };
    }
    return origSpawn.call(this, cmd, spawnArgs, opts);
  };
  try {
    return await fn();
  } finally {
    childProcess.spawn = origSpawn;
  }
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function getPuppeteer() {
  return loadPuppeteer();
}

const DEPS = {
  getCookies: async () => [],
  saveCookies: () => {},
  getOrCreateVerifyToken: () => '',
  recordRun: () => {},
  upsertPages: () => {},
  reclaimPages: () => 0,
  listPages: () => [],
  savePages: () => {},
  appAdd: () => {},
  appUpdate: () => {},
  appGetLatest: () => null,
  appRemove: () => {},
  appList: () => [],
  appMergeScanned: () => ({ added: 0, updated: 0, total: 0 }),
  clearPageTokens: () => {},
  removeAccountPages: () => {},
  knownPageIds: () => [],
  log: () => {},
  onStatus: () => {},
  onPageTokenSaved: () => {},
  dataDir: '.',
};

function configurePageSetupAutomation(deps = {}) {
  Object.assign(DEPS, deps);
}

function cleanupOldAutomationProfiles() {
  try {
    const profilesRoot = path.join(APP_DATA_ROOT, 'profiles');
    if (!fs.existsSync(profilesRoot)) return;
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('page_auto_') || entry.name.startsWith('page_auto_acc_')) continue;
      const full = path.join(profilesRoot, entry.name);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
      } catch (_) {}
    }
  } catch (_) {}
}

async function spawnVisibleChromeAndConnect(puppeteer, exePath, baseArgs) {
  const profilesRoot = path.join(APP_DATA_ROOT, 'profiles');
  fs.mkdirSync(profilesRoot, { recursive: true });
  const profileDir = path.join(profilesRoot, `page_auto_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(profileDir, { recursive: true });

  const cleanEnv = {
    ...process.env,
    HTTP_PROXY: '',
    HTTPS_PROXY: '',
    ALL_PROXY: '',
    http_proxy: '',
    https_proxy: '',
    all_proxy: '',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };

  const child = spawn(exePath, [
    ...baseArgs,
    `--user-data-dir=${path.resolve(profileDir)}`,
    '--remote-debugging-port=0',
    'about:blank',
  ], {
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
    env: cleanEnv,
  });

  let spawnError = null;
  child.once('error', (e) => { spawnError = e; });

  const portFile = path.join(profileDir, 'DevToolsActivePort');
  let wsEndpoint = null;
  const deadline = Date.now() + 14000;
  while (Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (fs.existsSync(portFile)) {
      try {
        const lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        if (lines.length >= 2 && Number(lines[0]) > 0) {
          wsEndpoint = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
          break;
        }
      } catch (_) {}
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  if (!wsEndpoint) {
    try {
      if (child.pid && process.platform === 'win32') {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      }
    } catch (_) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) {}
    throw new Error(`Chrome không tạo được cổng DevToolsActivePort (exe: ${exePath})`);
  }

  const browser = await puppeteer.connect({
    browserWSEndpoint: wsEndpoint,
    defaultViewport: null,
  });

  try { child.unref(); } catch (_) {}
  browser._spawnedChild = child;
  browser._autoProfileDir = profileDir;
  browser.process = () => child;
  const origClose = browser.close.bind(browser);
  browser.close = async () => {
    try { await origClose(); } catch (_) {}
    await new Promise((r) => setTimeout(r, 250));
    if (child.pid && process.platform === 'win32') {
      try {
        process.kill(child.pid, 0);
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
      } catch (_) {}
    }
    setTimeout(() => {
      try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (_) {}
    }, 600);
  };

  if (child.pid) {
    setTimeout(() => showAutomationWindows(child.pid), 350);
    setTimeout(() => showAutomationWindows(child.pid), 1200);
  }
  return browser;
}

function resolveAccountProfileDir(accountId, database = db) {
  const safeId = String(accountId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safeId) return null;
  const fallback = path.join(APP_DATA_ROOT, 'profiles', safeId);
  try {
    const row = database.prepare('SELECT profile_dir FROM accounts WHERE id = ? LIMIT 1').get(String(accountId));
    const raw = String(row?.profile_dir || '').trim();
    if (!raw) return fallback;
    if (path.isAbsolute(raw)) {
      if (fs.existsSync(raw) || fs.existsSync(path.dirname(raw))) return raw;
      const slash = raw.replace(/\\/g, '/');
      const idx = slash.lastIndexOf('profiles/');
      if (idx >= 0) {
        const suffix = slash.slice(idx + 'profiles/'.length).replace(/^\/+/, '');
        return suffix ? path.join(APP_DATA_ROOT, 'profiles', suffix) : fallback;
      }
      return fallback;
    }
    const rel = raw.replace(/\\/g, '/').replace(/^\.\//, '');
    const idx = rel.lastIndexOf('profiles/');
    if (idx >= 0) {
      const suffix = rel.slice(idx + 'profiles/'.length).replace(/^\/+/, '');
      return suffix ? path.join(APP_DATA_ROOT, 'profiles', suffix) : fallback;
    }
    return path.join(APP_DATA_ROOT, rel);
  } catch (_) {
    return fallback;
  }
}

async function tryConnectExistingAccountChrome(puppeteer, accountProfileDir) {
  if (!accountProfileDir) return null;
  const portFile = path.join(accountProfileDir, 'DevToolsActivePort');
  if (!fs.existsSync(portFile)) return null;
  let wsEndpoint = null;
  try {
    const lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length >= 2 && Number(lines[0]) > 0) {
      wsEndpoint = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
    }
  } catch (_) {
    return null;
  }
  if (!wsEndpoint) return null;

  try {
    const browser = await Promise.race([
      puppeteer.connect({ browserWSEndpoint: wsEndpoint, defaultViewport: null }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('CDP connect timeout')), 3500)),
    ]);
    const ownedPages = new Set();
    const origNewPage = browser.newPage.bind(browser);
    browser.newPage = async (...args) => {
      const p = await origNewPage(...args);
      ownedPages.add(p);
      try { p.once('close', () => ownedPages.delete(p)); } catch (_) {}
      return p;
    };
    browser._sharedAccountChrome = true;
    browser._persistentProfile = true;
    browser._ownedPages = ownedPages;
    browser._autoProfileDir = accountProfileDir;
    browser.close = async () => {
      for (const p of [...ownedPages]) {
        try { if (!p.isClosed()) await p.close(); } catch (_) {}
      }
      ownedPages.clear();
      try { browser.disconnect(); } catch (_) {}
    };
    return browser;
  } catch (_) {
    return null;
  }
}

async function launchAutomationChrome(accountId = null) {
  cleanupOldAutomationProfiles();
  const args = [
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--lang=vi-VN',
    '--window-position=80,50',
    '--window-size=1240,880',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion',
    '--hide-crash-restore-bubble',
    '--disable-session-crashed-bubble',
    '--no-first-run',
    '--no-default-browser-check',
  ];

  const puppeteer = await getPuppeteer();
  const safeUid = String(accountId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const accountProfileDir = safeUid ? resolveAccountProfileDir(safeUid) : null;

  // 0) Ưu tiên cao nhất: nối trực tiếp vào CHÍNH Chrome gắn Extension đang mở của tài khoản (dùng chung 1 profile)
  if (accountProfileDir) {
    const sharedBrowser = await tryConnectExistingAccountChrome(puppeteer, accountProfileDir);
    if (sharedBrowser) {
      DEPS.log(`Đã nối trực tiếp vào Chrome gắn Extension đang mở của tài khoản ${safeUid} (dùng chung 1 profile).`);
      return sharedBrowser;
    }
  }

  const binRoot = resolveBinRoot();
  const legacyBin = path.join(binRoot, 'bin', 'chrome-win', 'chrome.exe');
  let bundledExe = null;
  try {
    bundledExe = resolveChromePath({ repoRoot: binRoot, legacyBinChromePath: legacyBin, preferSystemChrome: false });
  } catch (_) {}
  const sysExe = findSystemChromePath();

  const exeList = [];
  if (bundledExe && fs.existsSync(bundledExe)) exeList.push(bundledExe);
  if (sysExe && fs.existsSync(sysExe) && !exeList.includes(sysExe)) exeList.push(sysExe);

  const errors = [];

  // 0.5) Nếu Chrome của tài khoản đang TẮT: mở trực tiếp bằng CHÍNH profile thật profiles/<accountId> (không xóa khi đóng!)
  if (accountProfileDir) {
    for (const exe of exeList) {
      try {
        fs.mkdirSync(accountProfileDir, { recursive: true });
        const browser = await launchWithVisibleSpawn(() => puppeteer.launch({
          executablePath: exe,
          headless: false,
          pipe: true,
          defaultViewport: null,
          ignoreDefaultArgs: ['--enable-automation'],
          userDataDir: accountProfileDir,
          args,
        }));
        browser._persistentProfile = true;
        browser._autoProfileDir = accountProfileDir;
        const origClose = browser.close.bind(browser);
        browser.close = async () => {
          try { await origClose(); } catch (_) {}
          // TUYỆT ĐỐI KHÔNG xóa accountProfileDir (profile thật của tài khoản)
        };
        const pid = browser.process?.()?.pid;
        if (pid) {
          setTimeout(() => showAutomationWindows(pid), 400);
          setTimeout(() => showAutomationWindows(pid), 1400);
        }
        DEPS.log(`Đã mở Chrome bằng chính profile thật của tài khoản ${safeUid}: ${exe}`);
        return browser;
      } catch (e) {
        errors.push(`AccountProfile(${path.basename(exe)}): ${e?.message || e}`);
      }
    }
  }

  // 1) Dự phòng số 1: nếu profile thật đang bị khóa bởi Chrome cũ không có DevToolsActivePort,
  //    dùng 1 profile bền vững theo từng tài khoản (page_auto_acc_<uid>, KHÔNG xóa để giữ cookie datr).
  for (const exe of exeList) {
    const persistentFallback = Boolean(safeUid);
    const pipeProfile = persistentFallback
      ? path.join(APP_DATA_ROOT, 'profiles', `page_auto_acc_${safeUid}`)
      : path.join(APP_DATA_ROOT, 'profiles', `page_auto_pipe_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    try {
      fs.mkdirSync(pipeProfile, { recursive: true });
      const browser = await launchWithVisibleSpawn(() => puppeteer.launch({
        executablePath: exe,
        headless: false,
        pipe: true,
        defaultViewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
        userDataDir: pipeProfile,
        args,
      }));
      browser._persistentProfile = persistentFallback;
      browser._autoProfileDir = pipeProfile;
      const origClose = browser.close.bind(browser);
      browser.close = async () => {
        try { await origClose(); } catch (_) {}
        if (!persistentFallback) {
          setTimeout(() => {
            try { fs.rmSync(pipeProfile, { recursive: true, force: true }); } catch (_) {}
          }, 800);
        }
      };
      const pid = browser.process?.()?.pid;
      if (pid) {
        setTimeout(() => showAutomationWindows(pid), 400);
        setTimeout(() => showAutomationWindows(pid), 1400);
        setTimeout(() => showAutomationWindows(pid), 2800);
      }
      DEPS.log(`Đã mở Chrome tự động hóa (Visible Pipe) thành công: ${exe}`);
      return browser;
    } catch (e) {
      errors.push(`VisiblePipe(${path.basename(exe)}): ${e?.message || e}`);
      if (!persistentFallback) {
        try { fs.rmSync(pipeProfile, { recursive: true, force: true }); } catch (_) {}
      }
    }
  }

  // 2) Dự phòng số 2: mở trực tiếp qua spawn (windowsHide: false) + kết nối DevToolsActivePort
  for (const exe of exeList) {
    try {
      const browser = await spawnVisibleChromeAndConnect(puppeteer, exe, args);
      DEPS.log(`Đã mở Chrome tự động hóa (Direct Spawn) thành công: ${exe}`);
      return browser;
    } catch (e) {
      errors.push(`DirectSpawn(${path.basename(exe)}): ${e?.message || e}`);
    }
  }

  // 3) Dự phòng số 3: puppeteer.launch với pipe: false + ép windowsHide: false
  const launchCandidates = [];
  for (const exe of exeList) {
    launchCandidates.push({ executablePath: exe, pipe: false });
  }
  launchCandidates.push({ channel: 'chrome', pipe: true });

  for (const cand of launchCandidates) {
    const fallbackProfile = path.join(APP_DATA_ROOT, 'profiles', `page_auto_pup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`);
    try {
      fs.mkdirSync(fallbackProfile, { recursive: true });
      const browser = await launchWithVisibleSpawn(() => puppeteer.launch({
        headless: false,
        defaultViewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
        userDataDir: fallbackProfile,
        args,
        ...cand,
      }));
      const origClose = browser.close.bind(browser);
      browser.close = async () => {
        try { await origClose(); } catch (_) {}
        setTimeout(() => {
          try { fs.rmSync(fallbackProfile, { recursive: true, force: true }); } catch (_) {}
        }, 800);
      };
      const pid = browser.process?.()?.pid;
      if (pid) {
        setTimeout(() => showAutomationWindows(pid), 400);
        setTimeout(() => showAutomationWindows(pid), 1400);
      }
      return browser;
    } catch (e) {
      errors.push(`PuppeteerLaunch: ${e?.message || e}`);
      try { fs.rmSync(fallbackProfile, { recursive: true, force: true }); } catch (_) {}
    }
  }

  throw new Error('Không khởi động được Chrome tự động hóa: ' + (errors.join(' | ') || 'Không tìm thấy Chrome'));
}

const userShownAutomationPids = new Set();

function hideAutomationWindows(pid) {
  if (process.platform !== 'win32' || !pid) return;
  const psScript = `
Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public class AutoHideWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
}' -ErrorAction SilentlyContinue
$targetPids = @(${pid || 0})
$cb = [AutoHideWin+EnumProc]{
  param($h, $l)
  $procId = [uint32]0
  [void][AutoHideWin]::GetWindowThreadProcessId($h, [ref]$procId)
  if ($targetPids -contains $procId) {
    $sbC = New-Object System.Text.StringBuilder 128
    [void][AutoHideWin]::GetClassName($h, $sbC, 128)
    if ($sbC.ToString().StartsWith('Chrome_WidgetWin')) {
      [void][AutoHideWin]::ShowWindowAsync($h, 0)
    }
  }
  return $true
}
[void][AutoHideWin]::EnumWindows($cb, [IntPtr]::Zero)`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], () => {});
}

function showAutomationWindows(pid) {
  if (process.platform !== 'win32' || !pid) return;
  const psScript = `
Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public class AutoShowWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int m);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
}' -ErrorAction SilentlyContinue
$targetPids = @(${pid || 0})
$cb = [AutoShowWin+EnumProc]{
  param($h, $l)
  $procId = [uint32]0
  [void][AutoShowWin]::GetWindowThreadProcessId($h, [ref]$procId)
  if ($targetPids -contains $procId) {
    $sbC = New-Object System.Text.StringBuilder 128
    [void][AutoShowWin]::GetClassName($h, $sbC, 128)
    if ($sbC.ToString().StartsWith('Chrome_WidgetWin')) {
      [void][AutoShowWin]::ShowWindow($h, 9)
      [void][AutoShowWin]::SetForegroundWindow($h)
    }
  }
  return $true
}
[void][AutoShowWin]::EnumWindows($cb, [IntPtr]::Zero)`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], () => {});
}

function scheduleAutomationChromeHide(browser) {
  const proc = browser.process ? browser.process() : null;
  const pid = proc ? proc.pid : 0;
  if (!pid) return;
  for (const delayMs of [600, 1800]) {
    setTimeout(() => {
      if (userShownAutomationPids.has(pid)) return;
      try {
        const live = browser.process && browser.process();
        if (live && !live.killed) hideAutomationWindows(pid);
      } catch (_) { /* browser đã đóng */ }
    }, delayMs);
  }
}

function setAutomationChromeVisible(visible) {
  const pids = [];
  for (const job of jobs.values()) {
    try {
      const proc = job.browser && job.browser.process ? job.browser.process() : null;
      if (proc && proc.pid) pids.push(proc.pid);
    } catch (_) { /* browser đã đóng */ }
  }
  if (pids.length === 0) return { error: 'Chrome tự động hóa không còn chạy.' };
  for (const pid of pids) {
    if (visible) {
      userShownAutomationPids.add(pid);
      showAutomationWindows(pid);
    } else {
      userShownAutomationPids.delete(pid);
      hideAutomationWindows(pid);
    }
  }
  return { pids };
}

const jobs = new Map();

const lastPasswords = new Map();

const regWaiters = new Map();

function waitRegisterInput(job, type, timeoutMs, timeoutMsg) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      const list = (job.regWait && job.regWait[type]) || [];
      const i = list.findIndex((w) => w.resolve === resolve);
      if (i >= 0) list.splice(i, 1);
      reject(new Error(timeoutMsg));
    }, timeoutMs);
    job.regWait = job.regWait || {};
    const list = job.regWait[type] || (job.regWait[type] = []);
    list.push({
      resolve: (v) => {
        clearTimeout(t);
        const i = list.findIndex((w) => w.resolve === resolve);
        if (i >= 0) list.splice(i, 1);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(t);
        const i = list.findIndex((w) => w.reject === reject);
        if (i >= 0) list.splice(i, 1);
        reject(e);
      },
    });
  });
}

function resolveRegisterInput(syncId, type, value) {
  const job = jobs.get(syncId);
  const list = job && job.regWait && job.regWait[type];
  if (!list || !list.length) return false;
  for (const w of [...list]) w.resolve(value);
  return true;
}

function cancelRegisterWaiters(job, reason) {
  if (!job.regWait) return;
  for (const type of Object.keys(job.regWait)) {
    for (const w of [...job.regWait[type]]) w.reject(new Error(reason));
  }
  job.regWait = {};
}

const APPS_URL = 'https://developers.facebook.com/apps/';

function getJob(id) {
  gc();
  return jobs.get(id) || null;
}

function getActive() {
  gc();
  const job = state.activeId ? jobs.get(state.activeId) : null;
  if (job && !['success', 'error'].includes(job.status)) return job;
  return null;
}

function cancelSync(id) {
  const job = jobs.get(id);
  if (!job || ['success', 'error'].includes(job.status)) return false;
  job.status = 'error';
  job.error = 'Đã hủy đồng bộ.';
  job.message = 'Đã hủy đồng bộ.';
  if (job.waitPwd) { const w = job.waitPwd; job.waitPwd = null; w.reject(new Error('Đã hủy.')); }
  cancelRegisterWaiters(job, 'Đã hủy.');
  closeBrowser(job);
  return true;
}

function submitPassword(id, password) {
  const job = jobs.get(id);
  if (!job || !job.waitPwd) return false;
  job.waitPwd.resolve(String(password));
  return true;
}

function gc() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (['success', 'error'].includes(job.status) && now - job.createdAt > 60 * 60 * 1000) jobs.delete(id);
  }
}

function setStatus(job, status, message) {
  if (!job) return;
  job.status = status;
  job.message = message || '';
  try { DEPS.onStatus(job); } catch (_) { /* không bao giờ để lỗi socket làm hỏng job */ }
}

function failSoft(job, error) {
  if (['success', 'error'].includes(job.status)) return; // đã hủy/xong rồi — giữ nguyên thông báo cũ
  job.error = String(error);
  job.status = 'error';
  job.message = job.error;
  setStatus(job, 'error', job.error);
  cancelRegisterWaiters(job, 'Đã hủy vì lỗi.');
  closeBrowser(job);
  DEPS.recordRun('error', job.error);
}

function closeBrowser(job) {
  if (job.browser) {
    const b = job.browser;
    job.browser = null;
    try {
      const proc = b.process ? b.process() : null;
      if (proc && proc.pid) userShownAutomationPids.delete(proc.pid);
    } catch (_) { /* đã đóng */ }
    b.close().catch(() => {});
  }
}

function errorShot(page, name) {
  // Cửa sổ ẩn (chạy ngầm) có thể không render được khung hình → PNG best-effort.
  // Luôn kèm dump text (URL + dialog + body) để chẩn đoán kể cả khi chụp trượt.
  const txtPath = path.join(DEPS.dataDir, String(name).replace(/\.png$/i, '') + '.txt');
  return (async () => {
    const info = await page.evaluate(() => {
      const clean = (s) => String(s || '').replace(/[\u200b\ufeff]/g, '').replace(/\s+/g, ' ').trim();
      const dlgs = [...document.querySelectorAll('[role="dialog"], div[aria-modal="true"]')]
        .map((d) => clean(d.innerText).slice(0, 400)).filter(Boolean);
      return {
        url: location.href,
        body: clean(document.body && document.body.innerText).slice(0, 1500),
        dialogs: dlgs,
      };
    }).catch(() => ({}));
    const dump = [
      `at: ${new Date().toISOString()}`,
      `url: ${info.url || '?'}`,
      ...((info.dialogs || []).map((d) => `dialog: ${d}`)),
      `body: ${info.body || ''}`,
    ].join('\n');
    try { require('fs').writeFileSync(txtPath, dump); } catch (_) {}
    await page.screenshot({ path: path.join(DEPS.dataDir, name) }).catch(() => {});
  })().catch(() => {});
}

async function ensureAccountCookies(job, uid) {
  setStatus(job, 'restoring', 'Đang kiểm tra phiên đăng nhập của tài khoản…');
  try {
    const cookies = await DEPS.getCookies(uid);
    if (Array.isArray(cookies) && cookies.length) return cookies;
  } catch (e) {
    try { DEPS.log(`Chưa có sẵn cookie của ${uid} (${e?.message || e}) — sẽ mở Chrome để kiểm tra/đăng nhập trực tiếp.`); } catch (_) {}
  }
  return [];
}

async function getPrimaryAutomationPage(browser) {
  // Khi nối chung vào Chrome gắn Extension đang mở, LUÔN tạo tab mới để không chiếm tab Messenger!
  if (browser && browser._sharedAccountChrome) {
    return browser.newPage();
  }
  try {
    const pages = await browser.pages();
    if (pages && pages.length > 0) return pages[0];
  } catch (_) {}
  return browser.newPage();
}

function isFacebookLoginUrl(rawUrl) {
  const s = String(rawUrl || '');
  return /log_in|login\.php|facebook\.com\/login|facebook\.com\/index\.php\?.*(?:next=|deoia=)/i.test(s);
}

function getSavedLoginCredentials(uid, database = db) {
  try {
    const row = database.prepare(
      'SELECT id, email, fb_login_id, fb_password_encrypted, fb_2fa_secret_encrypted FROM accounts WHERE id = ?'
    ).get(String(uid || ''));
    if (!row || !row.fb_password_encrypted) return null;
    const password = decryptToken(row.fb_password_encrypted);
    if (!password) return null;
    let twoFaSecret = null;
    if (row.fb_2fa_secret_encrypted) {
      try { twoFaSecret = decryptToken(row.fb_2fa_secret_encrypted); } catch (_) { twoFaSecret = null; }
    }
    return {
      loginId: String(row.fb_login_id || row.email || row.id || uid).trim(),
      password: String(password),
      twoFaSecret: twoFaSecret ? String(twoFaSecret).trim() : null,
    };
  } catch (_) {
    return null;
  }
}

async function hasLiveFacebookCookies(page) {
  const fbCookies = await page.cookies('https://www.facebook.com', 'https://developers.facebook.com').catch(() => []);
  const hasCUser = fbCookies.some((c) => c.name === 'c_user' && String(c.value || '').trim() && String(c.value) !== '0');
  const hasXs = fbCookies.some((c) => c.name === 'xs' && String(c.value || '').trim());
  return { ok: hasCUser && hasXs, fbCookies };
}

function getUrlPathname(rawUrl) {
  try {
    return new URL(String(rawUrl || '')).pathname || '';
  } catch (_) {
    return String(rawUrl || '').split('?')[0];
  }
}

function isFacebookCheckpointOr2faUrl(rawUrl) {
  const pathname = getUrlPathname(rawUrl);
  return /\/checkpoint(?:\/|$)|\/two_step_verification(?:\/|$)|\/twofactor(?:\/|$)/i.test(pathname);
}

async function detectCaptchaOrCheckpoint(page) {
  const url = String(page.url() || '');
  if (/\/checkpoint(?:\/|$)/i.test(getUrlPathname(url))) return true;
  return await page.evaluate(() => {
    const hasCaptchaFrame = Boolean(document.querySelector('iframe[src*="captcha"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], #captcha'));
    if (hasCaptchaFrame) return true;
    const txt = String(document.body?.innerText || '').toLowerCase();
    return txt.includes('kiểm tra bảo mật') || txt.includes('security check') || txt.includes('xác nhận danh tính');
  }).catch(() => false);
}

async function clickLoginButtonByText(page, regexSource) {
  const coords = await page.evaluate((src) => {
    const re = new RegExp(src, 'i');
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 15;
    };
    const isEnabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const selector = 'button, [role="button"], a[role="button"], input[type="submit"], a';
    const dialogs = [...document.querySelectorAll('[role="dialog"]')].filter((d) => {
      const r = d.getBoundingClientRect();
      return r.width > 100 && r.height > 100;
    });
    const pickFrom = (root) => {
      const matches = [...root.querySelectorAll(selector)].filter(
        (el) => vis(el) && isEnabled(el) && re.test(String(el.innerText || el.value || el.getAttribute('aria-label') || '').trim())
      );
      return matches.length ? matches[matches.length - 1] : null;
    };
    let target = null;
    for (let i = dialogs.length - 1; i >= 0 && !target; i--) {
      target = pickFrom(dialogs[i]);
    }
    if (!target) target = pickFrom(document);
    if (!target) return null;
    target.scrollIntoView({ block: 'center', inline: 'center' });
    const r = target.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }, regexSource).catch(() => null);

  if (!coords) return false;

  if (page?.mouse && typeof page.mouse.click === 'function') {
    try {
      await page.mouse.move(coords.x, coords.y, { steps: 6 });
      await sleep(80);
      await page.mouse.click(coords.x, coords.y);
      return true;
    } catch (_) {
      // Fallback to DOM click below
    }
  }

  return await page.evaluate((src) => {
    const re = new RegExp(src, 'i');
    const vis = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 20 && r.height > 15;
    };
    const isEnabled = (el) => !el.disabled && el.getAttribute('aria-disabled') !== 'true';
    const nodes = [...document.querySelectorAll('button, [role="button"], a[role="button"], input[type="submit"], a')];
    const target = nodes.find((el) => vis(el) && isEnabled(el) && re.test(String(el.innerText || el.value || el.getAttribute('aria-label') || '').trim()));
    if (!target) return false;
    target.click();
    return true;
  }, regexSource).catch(() => false);
}

async function clickEnabledButtonByText(page, regexSource, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await clickLoginButtonByText(page, regexSource)) return true;
    await sleep(250);
  }
  return false;
}

async function waitForTwoFactorCodeInput(page, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // Tầng 1: selector trực tiếp
    const direct = await page.$('input[name="approvals_code"], input[autocomplete="one-time-code"], input[inputmode="numeric"]').catch(() => null);
    if (direct) return direct;

    // Tầng 2 & 3: tìm ô input "Mã" / "Code" trên giao diện React mới (two_step_verification/two_factor)
    const tagged = await page.evaluate(() => {
      const isVisible = (el) => {
        if (!el || el.disabled || el.readOnly) return false;
        const r = el.getBoundingClientRect();
        return r.width > 80 && r.height > 20;
      };
      const inputs = [...document.querySelectorAll('input')].filter((el) => {
        const type = String(el.getAttribute('type') || 'text').toLowerCase();
        return ['text', 'tel', 'number', ''].includes(type) && isVisible(el);
      });
      if (inputs.length === 0) return false;

      const labelRe = /^(?:mã|code|nhập mã|enter code|mã xác thực|mã đăng nhập|6 chữ số|6-digit)/i;
      const getLabelText = (el) => {
        const parts = [el.getAttribute('aria-label'), el.getAttribute('placeholder')];
        if (el.id) {
          const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
          if (lbl) parts.push(lbl.innerText);
        }
        const closestLabel = el.closest('label');
        if (closestLabel) parts.push(closestLabel.innerText);
        if (el.parentElement) parts.push(el.parentElement.innerText);
        return parts.filter(Boolean).map((s) => String(s).trim()).find((s) => labelRe.test(s)) || '';
      };

      let target = inputs.find((el) => Boolean(getLabelText(el)));
      if (!target && /two_step_verification|twofactor/i.test(location.href) && inputs.length === 1) {
        target = inputs[0];
      }
      if (!target) return false;
      for (const prev of document.querySelectorAll('[data-crm-2fa-input="1"]')) {
        prev.removeAttribute('data-crm-2fa-input');
      }
      target.setAttribute('data-crm-2fa-input', '1');
      return true;
    }).catch(() => false);

    if (tagged) {
      const handle = await page.$('input[data-crm-2fa-input="1"]').catch(() => null);
      if (handle) return handle;
    }
    await sleep(300);
  }
  return null;
}

async function findVisibleElement(page, selector) {
  const handles = await page.$$(selector).catch(() => []);
  for (const handle of handles) {
    const isVis = await handle.evaluate((el) => {
      if (!el || el.disabled) return false;
      const style = window.getComputedStyle(el);
      if (!style || style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 40 && r.height > 15;
    }).catch(() => false);
    if (isVis) return handle;
    await handle.dispose().catch(() => {});
  }
  return null;
}

async function hasVisiblePasswordInput(page) {
  const h = await findVisibleElement(page, 'input[name="pass"], input[type="password"]');
  if (!h) return false;
  await h.dispose().catch(() => {});
  return true;
}

async function attemptAutoFacebookLogin(job, page, uid, creds) {
  const trace = {
    clickedContinue: false,
    navigatedToStandardLogin: false,
    hasPassInput: false,
    submitted: false,
    twoFaTriggered: false,
  };
  if (!creds || !creds.password) return { status: 'no_creds', trace };
  if (await detectCaptchaOrCheckpoint(page)) {
    return { status: 'manual_required', reason: 'Facebook yêu cầu xác minh bảo mật / CAPTCHA — vui lòng hoàn tất trực tiếp trong cửa sổ Chrome.', trace };
  }

  setStatus(job, 'auto_login', 'Phiên Facebook hết hạn — đang tự động đăng nhập lại…');
  await sleep(1000);

  // Chờ React render nút "Continue / Tiếp tục" hoặc ô nhập mật khẩu ĐANG HIỂN THỊ THẬT (tối đa 5s)
  let hasPassInput = false;
  let clickedContinue = false;
  const readyDeadline = Date.now() + 5000;
  while (Date.now() < readyDeadline) {
    hasPassInput = await hasVisiblePasswordInput(page);
    if (hasPassInput) break;
    clickedContinue = await clickLoginButtonByText(page, '^(?:tiếp tục|continue)$');
    if (clickedContinue) break;
    await sleep(400);
  }
  trace.clickedContinue = clickedContinue;

  // 1) Màn hình "Đăng nhập nhanh / Tiếp tục" (khi chưa có ô password hiển thị thật)
  if (!hasPassInput) {
    if (clickedContinue) {
      await sleep(3500);
      const liveCheck = await hasLiveFacebookCookies(page);
      if (liveCheck.ok && !isFacebookLoginUrl(page.url()) && !isFacebookCheckpointOr2faUrl(page.url())) {
        return { status: 'logged_in', trace };
      }
      if (await detectCaptchaOrCheckpoint(page)) {
        return { status: 'manual_required', reason: 'Facebook yêu cầu xác minh bảo mật / CAPTCHA — vui lòng hoàn tất trực tiếp trong cửa sổ Chrome.', trace };
      }
      hasPassInput = await hasVisiblePasswordInput(page);
    }
    if (!hasPassInput) {
      // Fallback thẳng sang trang đăng nhập chuẩn https://www.facebook.com/login/
      // (tránh kẹt trên giao diện Quick Login React index.php?deoia=1 vốn có ô input ẩn 0x0px)
      trace.navigatedToStandardLogin = true;
      await page.goto('https://www.facebook.com/login/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      const stdDeadline = Date.now() + 6000;
      while (Date.now() < stdDeadline && !hasPassInput) {
        hasPassInput = await hasVisiblePasswordInput(page);
        if (hasPassInput) break;
        await sleep(400);
      }
    }
  }
  trace.hasPassInput = hasPassInput;

  // 2) Điền Email/UID + Mật khẩu vào form đăng nhập (chỉ điền vào ô đang hiển thị thật)
  if (hasPassInput) {
    const emailInput = await findVisibleElement(page, 'input[name="email"]');
    if (emailInput) {
      await emailInput.focus().catch(() => {});
      await emailInput.click({ clickCount: 3 }).catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await emailInput.type(creds.loginId, { delay: 45 }).catch(() => {});
      await emailInput.dispose().catch(() => {});
    }
    const passInput = await findVisibleElement(page, 'input[name="pass"], input[type="password"]');
    if (passInput) {
      await passInput.focus().catch(() => {});
      await passInput.click({ clickCount: 3 }).catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await passInput.type(creds.password, { delay: 45 }).catch(() => {});
      await passInput.dispose().catch(() => {});
    }
    let submitted = false;
    const stdSubmitBtn = await findVisibleElement(page, 'button[name="login"], button[type="submit"], input[type="submit"]');
    if (stdSubmitBtn) {
      await stdSubmitBtn.click().catch(() => {});
      await stdSubmitBtn.dispose().catch(() => {});
      submitted = true;
    }
    if (!submitted) {
      // Ưu tiên tuyệt đối nút "Đăng nhập / Log in" trước — KHÔNG gom chung "continue"
      // để tránh bấm nhầm nút "Continue" ở lớp nền phía sau hộp thoại mật khẩu.
      submitted = await clickLoginButtonByText(page, '^(?:đăng nhập|log in|login)$');
    }
    if (!submitted) {
      submitted = await clickLoginButtonByText(page, '^(?:tiếp tục|continue)$');
    }
    if (!submitted) {
      await page.keyboard.press('Enter').catch(() => {});
      submitted = true;
    }
    trace.submitted = submitted;

    // Chờ kết quả đăng nhập (tối đa 12s)
    for (let i = 0; i < 12; i++) {
      await sleep(1000);
      if (await detectCaptchaOrCheckpoint(page)) {
        return { status: 'manual_required', reason: 'Facebook yêu cầu xác minh bảo mật / CAPTCHA — vui lòng hoàn tất trực tiếp trong cửa sổ Chrome.', trace };
      }
      const curUrl = String(page.url() || '');
      const liveCheck = await hasLiveFacebookCookies(page);
      if (liveCheck.ok && !isFacebookLoginUrl(curUrl) && !isFacebookCheckpointOr2faUrl(curUrl)) {
        return { status: 'logged_in', trace };
      }
      if (/two_step_verification|twofactor/i.test(curUrl) || (await page.$('input[name="approvals_code"], input[autocomplete="one-time-code"]').then(Boolean).catch(() => false))) {
        trace.twoFaTriggered = true;
        break;
      }
      const wrongPwd = await page.evaluate(() => {
        const t = String(document.body?.innerText || '').toLowerCase();
        return t.includes('mật khẩu bạn đã nhập không chính xác') || t.includes('incorrect password') || t.includes('wrong credentials') || t.includes('sai mật khẩu');
      }).catch(() => false);
      if (wrongPwd) {
        return { status: 'wrong_password', reason: 'Mật khẩu Facebook đã lưu không chính xác — vui lòng cập nhật lại trong Quản lý tài khoản hoặc tự đăng nhập trên Chrome.', trace };
      }
    }
  }

  // 3) Xử lý 2FA TOTP nếu tài khoản có lưu khóa 2FA
  const curUrlAfterPwd = String(page.url() || '');
  const onTwoFactorUrl = /two_step_verification|twofactor/i.test(curUrlAfterPwd);
  const codeInput = await waitForTwoFactorCodeInput(page, onTwoFactorUrl ? 6000 : 1500);
  if (onTwoFactorUrl || codeInput) {
    trace.twoFaTriggered = true;
    if (!creds.twoFaSecret) {
      return { status: 'manual_required', reason: 'Tài khoản yêu cầu mã 2FA (chưa lưu khóa 2FA) — vui lòng nhập mã xác thực trong cửa sổ Chrome.', trace };
    }
    if (codeInput) {
      setStatus(job, 'auto_login', 'Đang tự động nhập mã xác thực 2FA…');
      const totpCode = generateTotp(creds.twoFaSecret);
      await codeInput.click({ clickCount: 3 }).catch(() => {});
      await page.keyboard.press('Backspace').catch(() => {});
      await codeInput.type(totpCode, { delay: 60 }).catch(() => {});
      await sleep(300);
      const clicked2fa = await clickEnabledButtonByText(page, '^(?:tiếp tục|gửi|xác nhận|continue|submit)$', 2500);
      if (!clicked2fa) await page.keyboard.press('Enter').catch(() => {});
      for (let i = 0; i < 12; i++) {
        await sleep(1000);
        if (await detectCaptchaOrCheckpoint(page)) {
          return { status: 'manual_required', reason: 'Facebook yêu cầu xác minh bảo mật / CAPTCHA — vui lòng hoàn tất trực tiếp trong cửa sổ Chrome.', trace };
        }
        const curUrl2 = String(page.url() || '');
        const liveCheck = await hasLiveFacebookCookies(page);
        if (liveCheck.ok && !isFacebookLoginUrl(curUrl2) && !isFacebookCheckpointOr2faUrl(curUrl2)) {
          return { status: 'logged_in', trace };
        }
        const badCode = await page.evaluate(() => {
          const t = String(document.body?.innerText || '').toLowerCase();
          return t.includes('mã không hợp lệ') || t.includes('mã bạn nhập không chính xác') || t.includes("code didn't work") || t.includes('incorrect code');
        }).catch(() => false);
        if (badCode) {
          return { status: 'manual_required', reason: 'Mã 2FA tự sinh bị Facebook từ chối — hãy kiểm tra lại mã khóa 2FA hoặc nhập tay trong Chrome.', trace };
        }
      }
    }
    return { status: 'manual_required', reason: 'Facebook vẫn yêu cầu xác nhận 2FA — vui lòng hoàn tất trong cửa sổ Chrome.', trace };
  }

  trace.pageHint = await page.evaluate(() => String(document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 160)).catch(() => '');
  return { status: 'manual_required', reason: 'Cửa sổ Chrome đã mở — vui lòng hoàn tất đăng nhập Facebook trong Chrome.', trace };
}

async function ensureLoggedInDevelopersPage(job, page, uid, targetUrl, sessionCookies) {
  const curInitialUrl = String(page.url() || '');
  if (!isFacebookLoginUrl(curInitialUrl) && !curInitialUrl.startsWith('chrome-error://')) {
    const check = await hasLiveFacebookCookies(page);
    if (check.ok) {
      return;
    }
  }
  if (!isFacebookLoginUrl(curInitialUrl)) {
    await page.goto('https://www.facebook.com/login.php?next=' + encodeURIComponent(targetUrl), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }

  let waitMessage = 'Cửa sổ Chrome đã mở — vui lòng đăng nhập Facebook trong Chrome (xong hệ thống sẽ tự lưu phiên và chạy tiếp)…';
  const savedCreds = getSavedLoginCredentials(uid);
  if (savedCreds) {
    const autoResult = await attemptAutoFacebookLogin(job, page, uid, savedCreds).catch(() => ({ status: 'manual_required' }));
    if (autoResult?.status === 'logged_in') {
      const { fbCookies } = await hasLiveFacebookCookies(page);
      try { DEPS.saveCookies(uid, fbCookies); } catch (_) {}
      if (Array.isArray(sessionCookies)) {
        sessionCookies.splice(0, sessionCookies.length, ...fbCookies);
      }
      setStatus(job, 'loading_apps', 'Đã tự động đăng nhập lại Facebook — đang mở trang cấu hình…');
      await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
      return;
    }
    if (autoResult?.reason) waitMessage = autoResult.reason;
  }

  try {
    const pid = job.browser?.process?.()?.pid;
    if (pid) showAutomationWindows(pid);
  } catch (_) {}

  setStatus(job, 'waiting_login', waitMessage);

  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    if (['error', 'success'].includes(job.status)) throw new Error('Đã hủy tác vụ.');
    const curUrl = page.url() || '';
    const fbCookies = await page.cookies('https://www.facebook.com', 'https://developers.facebook.com').catch(() => []);
    const hasCUser = fbCookies.some((c) => c.name === 'c_user' && String(c.value || '').trim() && String(c.value) !== '0');
    const hasXs = fbCookies.some((c) => c.name === 'xs' && String(c.value || '').trim());
    if (hasCUser && hasXs && !isFacebookLoginUrl(curUrl) && !isFacebookCheckpointOr2faUrl(curUrl)) {
      try { DEPS.saveCookies(uid, fbCookies); } catch (_) {}
      if (Array.isArray(sessionCookies)) {
        sessionCookies.splice(0, sessionCookies.length, ...fbCookies);
      }
      setStatus(job, 'loading_apps', 'Đã nhận phiên đăng nhập Facebook — đang mở trang cấu hình…');
      await page.goto(targetUrl, { waitUntil: 'networkidle2', timeout: 90000 }).catch(() => {});
      return;
    }
    await sleep(1500);
  }
  throw new Error('Quá thời gian chờ đăng nhập Facebook trong Chrome (3 phút). Hãy thử lại.');
}

async function injectSession(page, acc) {
  if (!Array.isArray(acc?.cookies) || !acc.cookies.length) return;
  try {
    const expectedCUser = acc.cookies.find((c) => c.name === 'c_user')?.value;
    if (expectedCUser && page.browser?.()._persistentProfile) {
      const existing = await page.cookies('https://www.facebook.com').catch(() => []);
      const curCUser = existing.find((c) => c.name === 'c_user')?.value;
      if (curCUser && String(curCUser) === String(expectedCUser)) {
        return; // Profile thật đã đăng nhập đúng tài khoản này — không bơm đè cookie thừa
      }
    }
  } catch (_) {}
  for (const c of acc.cookies) {
    await page.setCookie({
      name: c.name,
      value: c.value,
      domain: c.domain && c.domain.includes('facebook') ? c.domain : '.facebook.com',
      path: c.path || '/',
      ...(c.expires && c.expires > 0 ? { expires: c.expires } : {}),
      ...(typeof c.secure === 'boolean' ? { secure: c.secure } : {}),
      ...(typeof c.httpOnly === 'boolean' ? { httpOnly: c.httpOnly } : {}),
    }).catch(() => {});
  }
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

module.exports = {
  state,
  PAGE_FIELDS,
  DEPS,
  UA,
  APPS_URL,
  jobs,
  lastPasswords,
  regWaiters,
  userShownAutomationPids,
  getPuppeteer,
  configurePageSetupAutomation,
  launchWithVisibleSpawn,
  cleanupOldAutomationProfiles,
  resolveAccountProfileDir,
  tryConnectExistingAccountChrome,
  spawnVisibleChromeAndConnect,
  launchAutomationChrome,
  hideAutomationWindows,
  showAutomationWindows,
  scheduleAutomationChromeHide,
  setAutomationChromeVisible,
  waitRegisterInput,
  resolveRegisterInput,
  cancelRegisterWaiters,
  getJob,
  getActive,
  cancelSync,
  submitPassword,
  gc,
  setStatus,
  failSoft,
  closeBrowser,
  errorShot,
  ensureAccountCookies,
  getPrimaryAutomationPage,
  isFacebookLoginUrl,
  isFacebookCheckpointOr2faUrl,
  getSavedLoginCredentials,
  hasLiveFacebookCookies,
  detectCaptchaOrCheckpoint,
  attemptAutoFacebookLogin,
  ensureLoggedInDevelopersPage,
  injectSession,
  sleep,
};
