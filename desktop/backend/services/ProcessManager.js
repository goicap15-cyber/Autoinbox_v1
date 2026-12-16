const childProcess = require('child_process');
const { spawn, exec, execFile, spawnSync } = childProcess;

async function launchWithWindowVisibility(fn, startHidden = false) {
  const origSpawn = childProcess.spawn;
  childProcess.spawn = function chromeWindowSpawn(cmd, spawnArgs, opts) {
    if (opts && typeof opts === 'object' && /chrome/i.test(String(cmd || ''))) {
      opts = { ...opts, windowsHide: Boolean(startHidden) };
    }
    return origSpawn.call(this, cmd, spawnArgs, opts);
  };
  try {
    return await fn();
  } finally {
    childProcess.spawn = origSpawn;
  }
}
const http = require('http');
const path = require('path');
const fs = require('fs');
const chromeResolverPath = [
  path.resolve(__dirname, '../../chrome-bundling/resolveChromePath.js'),
  path.resolve(__dirname, '../../../chrome-bundling/resolveChromePath.js'),
  path.resolve(__dirname, '../../../../desktop/chrome-bundling/resolveChromePath.js'),
].find((p) => fs.existsSync(p)) || '../../../chrome-bundling/resolveChromePath';
const { resolveChromePath, findSystemChromePath } = require(chromeResolverPath);
const { resolveExtensionPath, resolveBinRoot, loadPuppeteer } = require('../utils/appResourceRoot');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');

// Older databases store Chrome profiles as repo-relative paths such as
// `data/profiles/<account>`. In a packaged Electron app, resolving those from
// __dirname points inside app.asar, which is a file rather than a writable
// directory and causes ENOTDIR. Keep valid absolute profiles intact and map
// legacy relative values onto the per-user application data directory.
function resolveAccountProfileDir(storedProfileDir, accountId) {
  const fallback = path.join(APP_DATA_ROOT, 'profiles', String(accountId));
  if (!storedProfileDir || typeof storedProfileDir !== 'string') return fallback;

  if (path.isAbsolute(storedProfileDir)) {
    const normalized = path.normalize(storedProfileDir);
    if (normalized.toLowerCase().includes(`${path.sep}app.asar${path.sep}`)) {
      return fallback;
    }
    // If the path root or parent directory does not exist on this machine, remap via profiles marker
    const normalizedSlash = storedProfileDir.replace(/\\/g, '/');
    const profileMarker = 'profiles/';
    const markerIndex = normalizedSlash.toLowerCase().indexOf(profileMarker);
    if (markerIndex >= 0) {
      const rootDir = path.parse(normalized).root;
      if (!fs.existsSync(rootDir) || !fs.existsSync(path.dirname(normalized))) {
        const profileSuffix = normalizedSlash.slice(markerIndex + profileMarker.length);
        return profileSuffix ? path.join(APP_DATA_ROOT, 'profiles', profileSuffix) : fallback;
      }
    }
    return normalized;
  }

  const normalizedRelative = storedProfileDir.replace(/\\/g, '/').replace(/^\.\//, '');
  const profileMarker = 'profiles/';
  const markerIndex = normalizedRelative.toLowerCase().indexOf(profileMarker);
  if (markerIndex >= 0) {
    const profileSuffix = normalizedRelative.slice(markerIndex + profileMarker.length);
    return profileSuffix ? path.join(APP_DATA_ROOT, 'profiles', profileSuffix) : fallback;
  }

  return fallback;
}

// puppeteer-core v25 is ESM. Load it through the supported CommonJS-to-ESM
// bridge only when a managed Chrome process is actually started.
function getPuppeteer() {
  return loadPuppeteer();
}

// Ẩn Chrome chạy ngầm: ShowWindow(0) trước để Windows Shell gỡ nút taskbar
// sạch sẽ (không để lại nút ma), sau đó gắn WS_EX_TOOLWINDOW, dời ra tọa độ
// (-32000, -32000) và bật lại ShowWindow(4) (SW_SHOWNOACTIVATE) để Chromium
// giữ trạng thái hiển thị cho phép React DOM của Messenger tiếp tục render.
function hideChromeWindowFromScreen(pid, profileDir = '') {
  if (process.platform !== 'win32') return;
  const profile = String(profileDir || '').replace(/'/g, "''").replace(/\\/g, '/');
  const psScript = `
Add-Type -TypeDefinition 'using System; using System.Text; using System.Runtime.InteropServices; public class HideWinHelper {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int n, int v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n);
    public static void HideOffscreen(IntPtr h) {
    ShowWindow(h, 4);
    ShowWindow(h, 0);
    int ex = GetWindowLong(h, -20);
    SetWindowLong(h, -20, (ex | 0x00000080) & ~0x00040000);
    SetWindowPos(h, IntPtr.Zero, -32000, -32000, 0, 0, 0x0035);
    ShowWindow(h, 4);
    SetWindowPos(h, IntPtr.Zero, -32000, -32000, 0, 0, 0x0015);
  }
}' -ErrorAction SilentlyContinue
$profile = '${profile}'
$targetPids = @(${pid || 0})
if ($profile) {
  Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object { ($_.CommandLine -replace '\\','/') -like "*$profile*" } | ForEach-Object { $targetPids += $_.ProcessId }
}
$targetSet = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($p in $targetPids) { if ($p -gt 0) { [void]$targetSet.Add([uint32]$p) } }
$handles = New-Object System.Collections.ArrayList
$cb = [HideWinHelper+EnumProc]{
  param($h, $l)
  $procId = [uint32]0
  [void][HideWinHelper]::GetWindowThreadProcessId($h, [ref]$procId)
  if ($targetSet.Contains($procId)) {
    $sbC = New-Object System.Text.StringBuilder 128
    [void][HideWinHelper]::GetClassName($h, $sbC, 128)
    if ($sbC.ToString().StartsWith('Chrome_WidgetWin')) {
      [HideWinHelper]::HideOffscreen($h)
      [void]$handles.Add($h)
    }
  }
  return $true
}
[void][HideWinHelper]::EnumWindows($cb, [IntPtr]::Zero)
if ($handles.Count -eq 0) {
  Get-Process -Name chrome -ErrorAction SilentlyContinue | Where-Object { $targetSet.Contains([uint32]$_.Id) -and $_.MainWindowHandle -ne 0 } | ForEach-Object {
    [HideWinHelper]::HideOffscreen($_.MainWindowHandle)
  }
}`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], () => resolve());
  });
}

// Đóng Chrome bằng WM_CLOSE (tương đương bấm X) để Windows tự gỡ nút taskbar
// sạch sẽ. taskkill /F giết process tức thì nhưng taskbar không kịp unregister
// -> để lại nút "ma" không bấm được, chỉ mất khi đăng xuất (reproduced 2026-09-29).
// Trả về danh sách PID còn sống sau graceMs để caller quyết định taskkill.
function closeChromePidsGracefullySync(pids, graceMs = 3000) {
  if (process.platform !== 'win32') return [];
  const targetPids = [...new Set((pids || [])
    .map((p) => Number.parseInt(p, 10))
    .filter((p) => Number.isInteger(p) && p > 0))];
  if (!targetPids.length) return [];
  const psScript = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class GraceCloseWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);
}' -ErrorAction SilentlyContinue
$rawTargets = @(${targetPids.join(',')})
$targets = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($p in $rawTargets) {
  if (Get-Process -Id $p -ErrorAction SilentlyContinue) { [void]$targets.Add([uint32]$p) }
}
if ($targets.Count -gt 0) {
  $cb = [GraceCloseWin+EnumProc]{
    param($h, $l)
    $procId = [uint32]0
    [void][GraceCloseWin]::GetWindowThreadProcessId($h, [ref]$procId)
    if ($targets.Contains($procId) -and [GraceCloseWin]::IsWindowVisible($h)) {
      $res = [IntPtr]::Zero
      [void][GraceCloseWin]::SendMessageTimeout($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero, 0x000A, 2000, [ref]$res)
    }
    return $true
  }
  [void][GraceCloseWin]::EnumWindows($cb, [IntPtr]::Zero)
  $deadline = [DateTime]::UtcNow.AddMilliseconds(${graceMs})
  while ([DateTime]::UtcNow -lt $deadline) {
    $anyAlive = $false
    foreach ($p in $targets) {
      if (Get-Process -Id $p -ErrorAction SilentlyContinue) { $anyAlive = $true; break }
    }
    if (-not $anyAlive) { break }
    Start-Sleep -Milliseconds 150
  }
  foreach ($p in $targets) {
    if (Get-Process -Id $p -ErrorAction SilentlyContinue) { Write-Output $p }
  }
}`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: graceMs + 8000
  });
  if (result.error) {
    console.warn('[ProcessManager] Graceful close lỗi, sẽ taskkill trực tiếp:', result.error.message);
    return targetPids;
  }
  return String(result.stdout || '')
    .split(/\r?\n/)
    .map((line) => Number.parseInt(line.trim(), 10))
    .filter((p) => targetPids.includes(p));
}

function closeChromePidsGracefullyAsync(pids, graceMs = 3000) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const targetPids = [...new Set((pids || [])
    .map((p) => Number.parseInt(p, 10))
    .filter((p) => Number.isInteger(p) && p > 0))];
  if (!targetPids.length) return Promise.resolve([]);
  const psScript = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class GraceCloseWinAsync {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);
}' -ErrorAction SilentlyContinue
$rawTargets = @(${targetPids.join(',')})
$targets = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($p in $rawTargets) {
  if (Get-Process -Id $p -ErrorAction SilentlyContinue) { [void]$targets.Add([uint32]$p) }
}
if ($targets.Count -gt 0) {
  $cb = [GraceCloseWinAsync+EnumProc]{
    param($h, $l)
    $procId = [uint32]0
    [void][GraceCloseWinAsync]::GetWindowThreadProcessId($h, [ref]$procId)
    if ($targets.Contains($procId) -and [GraceCloseWinAsync]::IsWindowVisible($h)) {
      $res = [IntPtr]::Zero
      [void][GraceCloseWinAsync]::SendMessageTimeout($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero, 0x000A, 2000, [ref]$res)
    }
    return $true
  }
  [void][GraceCloseWinAsync]::EnumWindows($cb, [IntPtr]::Zero)
  $deadline = [DateTime]::UtcNow.AddMilliseconds(${graceMs})
  while ([DateTime]::UtcNow -lt $deadline) {
    $anyAlive = $false
    foreach ($p in $targets) {
      if (Get-Process -Id $p -ErrorAction SilentlyContinue) { $anyAlive = $true; break }
    }
    if (-not $anyAlive) { break }
    Start-Sleep -Milliseconds 150
  }
  foreach ($p in $targets) {
    if (Get-Process -Id $p -ErrorAction SilentlyContinue) { Write-Output $p }
  }
}`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, encoding: 'utf8', timeout: graceMs + 8000 },
      (err, stdout) => {
        if (err) {
          resolve(targetPids);
          return;
        }
        const alive = String(stdout || '')
          .split(/\r?\n/)
          .map((line) => Number.parseInt(line.trim(), 10))
          .filter((p) => targetPids.includes(p));
        resolve(alive);
      }
    );
  });
}

// Tự động cấp quyền (Micro, Camera, Popups, Notifications) cho Facebook trong Chrome Profile Preferences
function findBundledChromePidByProfile(profileDir, chromeExecutable) {
  if (process.platform !== 'win32' || !profileDir || !chromeExecutable) return null;
  const normalizedProfile = path.resolve(profileDir).replace(/\\/g, '/').replace(/'/g, "''");
  const normalizedExecutable = path.resolve(chromeExecutable).replace(/\\/g, '/').replace(/'/g, "''");
  const psScript = `
$profile = '${normalizedProfile}'
$expectedExecutable = '${normalizedExecutable}'
$profileProcesses = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue |
  Where-Object { ($_.CommandLine -replace '\\','/') -like "*$profile*" }

# A regular/old Chrome process holding this CRM profile would make a new
# Chrome-for-Testing invocation hand the URL to that old process and exit.
# Stop only that profile's mismatched browser tree before launching CFT.
$mismatchedRoots = $profileProcesses | Where-Object {
  $_.ExecutablePath -and (($_.ExecutablePath -replace '\\','/') -ne $expectedExecutable)
}
foreach ($proc in $mismatchedRoots) {
  Write-Output "MISMATCH $($proc.ProcessId)"
}

$match = $profileProcesses | Where-Object {
  $_.ExecutablePath -and (($_.ExecutablePath -replace '\\','/') -eq $expectedExecutable)
} | Select-Object -First 1 -ExpandProperty ProcessId
if ($match) { Write-Output "MATCH $match" }
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
    encoding: 'utf8', windowsHide: true, timeout: 5000
  });
  let matchPid = null;
  const mismatchedPids = [];
  for (const line of String(result.stdout || '').split(/\r?\n/)) {
    const m = line.trim().match(/^(MISMATCH|MATCH)\s+(\d+)$/);
    if (!m) continue;
    if (m[1] === 'MATCH') matchPid = Number.parseInt(m[2], 10);
    else mismatchedPids.push(Number.parseInt(m[2], 10));
  }
  if (mismatchedPids.length) {
    const stillAlive = closeChromePidsGracefullySync(mismatchedPids, 3000);
    for (const pid of stillAlive) {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
    }
  }
  return Number.isInteger(matchPid) && matchPid > 0 ? matchPid : null;
}

function findBundledChromePidByProfileAsync(profileDir, chromeExecutable) {
  if (process.platform !== 'win32' || !profileDir || !chromeExecutable) return Promise.resolve(null);
  const normalizedProfile = path.resolve(profileDir).replace(/\\/g, '/').replace(/'/g, "''");
  const normalizedExecutable = path.resolve(chromeExecutable).replace(/\\/g, '/').replace(/'/g, "''");
  const psScript = `
$profile = '${normalizedProfile}'
$expectedExecutable = '${normalizedExecutable}'
$profileProcesses = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue |
  Where-Object { ($_.CommandLine -replace '\\','/') -like "*$profile*" }
$mismatchedRoots = $profileProcesses | Where-Object {
  $_.ExecutablePath -and (($_.ExecutablePath -replace '\\','/') -ne $expectedExecutable)
}
foreach ($proc in $mismatchedRoots) {
  & taskkill.exe /PID $proc.ProcessId /T /F 2>$null | Out-Null
}
$match = $profileProcesses | Where-Object {
  $_.ExecutablePath -and (($_.ExecutablePath -replace '\\','/') -eq $expectedExecutable)
} | Select-Object -First 1 -ExpandProperty ProcessId
if ($match) { Write-Output "MATCH $match" }
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true,
      timeout: 7000,
    }, (_err, stdout) => {
      let matchPid = null;
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const m = line.trim().match(/^MATCH\s+(\d+)$/);
        if (m) {
          matchPid = Number.parseInt(m[1], 10);
          break;
        }
      }
      resolve(Number.isInteger(matchPid) && matchPid > 0 ? matchPid : null);
    });
  });
}

function snapshotRunningChromeProfilesAsync() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const psScript = `
Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue |
  ForEach-Object {
    $cmd = ($_.CommandLine -replace '\\','/') -replace '[\\r\\n]+',' '
    $exe = ($_.ExecutablePath -replace '\\','/') -replace '[\\r\\n]+',' '
    Write-Output "$($_.ProcessId)\`t$exe\`t$cmd"
  }
`;
  const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true,
      timeout: 8000,
    }, (_err, stdout) => {
      const list = [];
      for (const line of String(stdout || '').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        const pid = Number.parseInt(parts[0], 10);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        list.push({
          pid,
          executablePath: String(parts[1] || '').toLowerCase(),
          commandLine: String(parts.slice(2).join('\t') || '').toLowerCase(),
        });
      }
      resolve(list);
    });
  });
}

function findPidInChromeSnapshot(snapshot, profileDir, chromeExecutable) {
  if (!Array.isArray(snapshot) || !snapshot.length || !profileDir) return null;
  const normalizedProfile = path.resolve(profileDir).replace(/\\/g, '/').toLowerCase();
  const normalizedExe = chromeExecutable ? path.resolve(chromeExecutable).replace(/\\/g, '/').toLowerCase() : '';
  for (const proc of snapshot) {
    if (!proc || !proc.commandLine) continue;
    if (!proc.commandLine.includes(normalizedProfile)) continue;
    if (proc.commandLine.includes('--type=')) continue;
    if (normalizedExe && proc.executablePath && proc.executablePath !== normalizedExe) continue;
    return proc.pid;
  }
  return null;
}

// Chrome cache bản unpacked extension trong profile (Extensions/ + Preferences)
// và khôi phục bản cached khi khởi động lại - kể cả khi file trên đĩa đã là bản
// mới. Hệ quả: sau khi update app, Chrome của tài khoản vẫn chạy extension cũ
// (reproduced 2026-09-18: SW thiếu hàm mới sau 2 lần build). Dọn sạch cache
// trước mỗi lần launch để installExtension luôn cài bản mới từ resources.
function readCurrentExtensionManifestVersion(extensionPath) {
  try {
    if (!extensionPath) return '';
    const mfPath = path.join(extensionPath, 'manifest.json');
    if (!fs.existsSync(mfPath)) return '';
    const version = String(JSON.parse(fs.readFileSync(mfPath, 'utf8'))?.version || '').trim();
    const bgPath = path.join(extensionPath, 'background.js');
    if (fs.existsSync(bgPath)) {
      const stat = fs.statSync(bgPath);
      return `${version}:${stat.size}:${Math.floor(stat.mtimeMs)}`;
    }
    return version;
  } catch (_) {
    return '';
  }
}

function cleanStaleInstalledExtension(profileDir, extensionPath = '') {
  try {
    const currentExtVersion = readCurrentExtensionManifestVersion(extensionPath);
    const stampPath = path.join(profileDir, '.crm-ext-version');
    if (currentExtVersion && fs.existsSync(stampPath)) {
      const stamped = String(fs.readFileSync(stampPath, 'utf8') || '').trim();
      if (stamped === currentExtVersion) {
        // Phiên bản extension không đổi -> bỏ qua việc xóa Extensions / ScriptCache / Preferences
        // nặng nề trên đĩa mỗi lần mở app, giúp máy yếu khởi động nhẹ và không nghẽn I/O.
        return;
      }
    }
    const candidateDirs = [profileDir, path.join(profileDir, 'Default')];
    for (const dir of candidateDirs) {
      const extRoot = path.join(dir, 'Extensions');
      if (fs.existsSync(extRoot)) {
        fs.rmSync(extRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 300 });
        console.log('[ProcessManager] Đã dọn Extensions cache cũ trong', dir);
      }
      // Xóa ScriptCache của MV3 Service Worker để Chrome luôn biên dịch lại background.js mới nhất
      const swScriptCache = path.join(dir, 'Service Worker', 'ScriptCache');
      if (fs.existsSync(swScriptCache)) {
        fs.rmSync(swScriptCache, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
      }
      const prefsPath = path.join(dir, 'Preferences');
      if (fs.existsSync(prefsPath)) {
        try {
          const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
          const settings = prefs && prefs.extensions && prefs.extensions.settings;
          if (settings && typeof settings === 'object') {
            let removed = 0;
            for (const key of Object.keys(settings)) {
              const entry = settings[key];
              const p = String((entry && entry.path) || '').replace(/\\/g, '/').toLowerCase();
              const mfName = String(entry?.manifest?.name || '');
              if (p.includes('/extension') || mfName === 'AutoChatbot FB Engine') {
                delete settings[key];
                removed += 1;
              }
            }
            if (removed) {
              fs.writeFileSync(prefsPath, JSON.stringify(prefs));
              console.log(`[ProcessManager] Đã gỡ ${removed} entry extension cũ khỏi ${prefsPath}`);
            }
          }
        } catch (_) { /* Preferences hỏng - bỏ qua, Chrome sẽ tự dựng lại */ }
      }
    }
    if (currentExtVersion) {
      try { fs.writeFileSync(stampPath, currentExtVersion, 'utf8'); } catch (_) {}
    }
  } catch (_) {}
}

// Chrome bị kill (taskkill/restart app) ghi exit_type='Crashed' -> lần mở sau
// hiện popup "Restore pages?" (cửa sổ phụ gây màn hình đen thứ 2). Đặt lại
// exit_type='Normal' + exited_cleanly=true + launch kèm flag chặn bubble
// => hết popup + không restore tab phiên cũ.
function suppressCrashRestoreBubble(profileDir) {
  try {
    const prefsPath = path.join(profileDir, 'Default', 'Preferences');
    if (!fs.existsSync(prefsPath)) return;
    const prefs = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    if (!prefs.profile) prefs.profile = {};
    const changed = prefs.profile.exit_type !== 'Normal' || prefs.profile.exited_cleanly !== true;
    prefs.profile.exit_type = 'Normal';
    prefs.profile.exited_cleanly = true;
    if (changed) {
      fs.writeFileSync(prefsPath, JSON.stringify(prefs));
      console.log('[ProcessManager] Ghi cờ exit sạch vào Preferences: Chrome sẽ không restore tab phiên cũ.');
    }
  } catch (_) {}
}

function ensureProfilePermissions(profileDir) {
  try {
    const defaultDir = path.join(profileDir, 'Default');
    if (!fs.existsSync(defaultDir)) {
      fs.mkdirSync(defaultDir, { recursive: true });
    }
    const prefPath = path.join(defaultDir, 'Preferences');
    let prefs = {};
    if (fs.existsSync(prefPath)) {
      try {
        prefs = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
      } catch (e) {
        prefs = {};
      }
    }

    if (!prefs.profile) prefs.profile = {};
    if (!prefs.profile.content_settings) prefs.profile.content_settings = {};

    // 1. Chuyển mặc định Default behavior thành Allow (1) cho tất cả các trang
    if (!prefs.profile.content_settings.default_content_setting_values) {
      prefs.profile.content_settings.default_content_setting_values = {};
    }
    prefs.profile.content_settings.default_content_setting_values.popups = 1; // 1 = Allow popups
    prefs.profile.content_settings.default_content_setting_values.media_stream_mic = 1; // 1 = Allow mic
    prefs.profile.content_settings.default_content_setting_values.media_stream_camera = 1; // 1 = Allow camera
    prefs.profile.content_settings.default_content_setting_values.notifications = 2; // CRM owns notifications

    // 2. Kích hoạt Developer Mode cho Extensions
    if (!prefs.extensions) prefs.extensions = {};
    if (!prefs.extensions.ui) prefs.extensions.ui = {};
    prefs.extensions.ui.developer_mode = true;

    // 3. Thêm danh sách ngoại lệ Allow riêng cho Facebook & Messenger
    if (!prefs.profile.content_settings.exceptions) prefs.profile.content_settings.exceptions = {};

    const origins = [
      'https://www.facebook.com:443,*',
      'https://facebook.com:443,*',
      'https://*.facebook.com:443,*',
      'https://www.messenger.com:443,*',
      'https://messenger.com:443,*',
      'https://*.messenger.com:443,*'
    ];

    const settingTypes = ['popups', 'media_stream_mic', 'media_stream_camera', 'notifications', 'automatic_downloads'];

    settingTypes.forEach((type) => {
      if (!prefs.profile.content_settings.exceptions[type]) {
        prefs.profile.content_settings.exceptions[type] = {};
      }
      origins.forEach((origin) => {
        prefs.profile.content_settings.exceptions[type][origin] = { setting: type === 'notifications' ? 2 : 1 };
      });
    });

    fs.writeFileSync(prefPath, JSON.stringify(prefs, null, 2), 'utf8');
    console.log(`[ProcessManager] Đã tự động cấu hình Tiện ích (Extension) & Quyền cho Facebook trong profile ${profileDir}`);
  } catch (err) {
    console.error('[ProcessManager] Lỗi tự động ghi quyền Preferences Chrome:', err.message);
  }
}

class ProcessManager {
  constructor() {
    this.processes = new Map(); // Key: account_id -> { process, profileDir }
    this.hideTimers = new Map();
    this.displayOpTokens = new Map();
    this.displayOpQueues = new Map();
    this.extensionPath = resolveExtensionPath();
    this.binChromePath = path.join(resolveBinRoot(), 'bin', 'chrome-win', 'chrome.exe');
  }

  getChromeExecutable() {
    if (process.platform === 'win32') {
      if (!fs.existsSync(this.binChromePath)) {
        throw new Error(`Không tìm thấy Chrome for Testing được đóng gói: ${this.binChromePath}`);
      }
      return this.binChromePath;
    }
    return resolveChromePath({ repoRoot: resolveBinRoot(), legacyBinChromePath: this.binChromePath });
  }

  getInteractiveSetupChromeExecutable() {
    // Ưu tiên Chrome for Testing 153 được đóng gói sẵn trong bộ cài (đảm bảo 100% tương thích
    // cài extension tự động trên mọi PC khách mà không phụ thuộc bản Chrome trên máy khách).
    return resolveChromePath({
      repoRoot: resolveBinRoot(),
      legacyBinChromePath: this.binChromePath,
      preferSystemChrome: false
    });
  }

  refreshResourcePaths() {
    this.extensionPath = resolveExtensionPath();
    this.binChromePath = path.join(resolveBinRoot(), 'bin', 'chrome-win', 'chrome.exe');
  }

  getCommonChromeArgs(profileDir = null) {
    let perf = null;
    try {
      const { getActivePerformanceProfile } = require('../runtime/performanceProfile');
      perf = getActivePerformanceProfile(this.db || null);
    } catch (_) {
      perf = null;
    }
    const diskCacheBytes = perf?.chrome?.diskCacheBytes || 0;
    const args = [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--hide-crash-restore-bubble',
      '--disable-session-crashed-bubble',
      '--start-maximized',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-mode',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=IntensiveWakeUpThrottling,CalculateNativeWinOcclusion',
      '--disable-popup-blocking',
      '--disable-notifications',
      '--unlimited-storage',
      ...(diskCacheBytes > 0 ? [`--disk-cache-size=${diskCacheBytes}`] : []),
      ...(process.platform !== 'win32' ? ['--disable-dev-shm-usage'] : []),
      '--disable-component-update',
      '--disable-domain-reliability',
      '--disable-sync',
      '--metrics-recording-only',
      '--no-pings',
      '--autoplay-policy=no-user-gesture-required'
    ];
    if (perf?.chrome?.mediaCacheBytes > 0) {
      args.push(`--media-cache-size=${perf.chrome.mediaCacheBytes}`);
    }
    if (perf?.chrome?.rendererProcessLimit > 0) {
      args.push(`--renderer-process-limit=${perf.chrome.rendererProcessLimit}`);
    }
    if (perf?.chrome?.v8MaxOldSpaceMb > 0) {
      args.push(`--js-flags=--max-old-space-size=${perf.chrome.v8MaxOldSpaceMb}`);
    }
    if (profileDir) {
      try {
        const { readProfileChromeEnv, parseProxySpec } = require('./SessionBundleImportService');
        const env = readProfileChromeEnv(profileDir);
        if (env) {
          if (env.userAgent) args.push(`--user-agent=${env.userAgent}`);
          if (env.language) args.push(`--lang=${env.language}`);
          if (env.screen?.width && env.screen?.height) {
            args.push(`--window-size=${Math.max(800, Number(env.screen.width))},${Math.max(600, Number(env.screen.height))}`);
          }
          const proxySpec = env.proxy ? parseProxySpec(env.proxy) : null;
          if (proxySpec?.server) {
            args.push(`--proxy-server=${proxySpec.server}`);
          }
        }
      } catch (_) {}
    }
    return args;
  }

  async applyProfileChromeEnvToBrowser(browser, profileDir) {
    if (!browser || !profileDir) return;
    try {
      const { readProfileChromeEnv, parseProxySpec } = require('./SessionBundleImportService');
      const env = readProfileChromeEnv(profileDir);
      if (!env) return;
      const proxySpec = env.proxy ? parseProxySpec(env.proxy) : null;
      const tz = String(env.timezone || '').trim();
      if (!proxySpec?.username && !tz) return;

      const applyToPage = async (p) => {
        if (!p) return;
        if (proxySpec?.username) {
          await p.authenticate({
            username: proxySpec.username,
            password: proxySpec.password || '',
          }).catch(() => {});
        }
        if (tz) {
          try {
            const cdp = await p.createCDPSession();
            await cdp.send('Emulation.setTimezoneOverride', { timezoneId: tz }).catch(() => {});
          } catch (_) {}
        }
      };

      const pages = await browser.pages().catch(() => []);
      for (const p of pages) {
        await applyToPage(p);
      }
      browser.on('targetcreated', async (target) => {
        try {
          if (target.type() === 'page') {
            const p = await target.page();
            await applyToPage(p);
          }
        } catch (_) {}
      });
    } catch (_) {}
  }

  async cleanupFailedCandidateProfileLock(nativeProfileDir, exePath) {
    await new Promise((r) => setTimeout(r, 450));
    try {
      const slashProfile = String(nativeProfileDir || '').replace(/\\/g, '/');
      const lingeringPid = await findBundledChromePidByProfileAsync(slashProfile, exePath);
      if (lingeringPid && process.platform === 'win32') {
        spawnSync('taskkill.exe', ['/PID', String(lingeringPid), '/T', '/F'], { windowsHide: true });
        await new Promise((r) => setTimeout(r, 250));
      }
      for (const lockName of ['lockfile', 'SingletonLock']) {
        const lockPath = path.join(nativeProfileDir, lockName);
        if (fs.existsSync(lockPath)) {
          try { fs.unlinkSync(lockPath); } catch (_) {}
        }
      }
    } catch (_) {}
  }

  async spawnDirectChromeWithExtension(nativeProfileDir, nativeExtPath, initialUrl, options = {}) {
    this.refreshResourcePaths();
    const bundledExe = resolveChromePath({
      repoRoot: resolveBinRoot(),
      legacyBinChromePath: this.binChromePath,
      preferSystemChrome: false
    });
    if (!bundledExe || !fs.existsSync(bundledExe)) {
      throw new Error(`Không tìm thấy file Chrome đóng gói tại: ${bundledExe || this.binChromePath}`);
    }
    if (!fs.existsSync(path.join(nativeExtPath, 'manifest.json'))) {
      throw new Error(`Không tìm thấy tiện ích CRM (manifest.json) tại: ${nativeExtPath}`);
    }

    await this.cleanupFailedCandidateProfileLock(nativeProfileDir, bundledExe);

    const rawArgs = this.getCommonChromeArgs(nativeProfileDir);
    const commonArgs = options?.startHidden
      ? [...rawArgs.filter((a) => a !== '--start-maximized'), '--window-position=-32000,-32000', '--window-size=1280,800']
      : rawArgs;
    const args = [
      ...commonArgs,
      '--enable-unsafe-extension-debugging',
      '--remote-debugging-port=0',
      `--user-data-dir=${nativeProfileDir}`,
      `--disable-extensions-except=${nativeExtPath}`,
      `--load-extension=${nativeExtPath}`,
      initialUrl
    ];

    const child = spawn(bundledExe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: Boolean(options?.startHidden)
    });

    await new Promise((resolve, reject) => {
      let settled = false;
      child.once('error', (e) => {
        if (!settled) { settled = true; reject(e); }
      });
      setTimeout(() => {
        if (!settled) { settled = true; resolve(); }
      }, 950);
    });

    const slashProfile = nativeProfileDir.replace(/\\/g, '/');
    let activePid = child.pid;
    let alive = false;
    if (activePid) {
      try { process.kill(activePid, 0); alive = true; } catch (_) { alive = false; }
    }
    if (!alive) {
      const detectedPid = await findBundledChromePidByProfileAsync(slashProfile, bundledExe);
      if (detectedPid) {
        activePid = detectedPid;
        alive = true;
      }
    }
    if (!alive || !activePid) {
      throw new Error('Tiến trình Chrome thoát ngay sau khi khởi chạy trực tiếp');
    }

    try { child.unref(); } catch (_) {}
    console.log(`[ProcessManager] Đã mở Chrome trực tiếp (Direct Spawn --load-extension) [PID ${activePid}]: ${bundledExe}`);
    return { child, pid: activePid, exe: bundledExe };
  }

  async findCrmExtensionWorker(browser, waitMs = 2500) {
    if (!browser || !browser.connected) return null;
    const deadline = Date.now() + Math.max(200, waitMs);
    while (Date.now() < deadline) {
      try {
        const targets = browser.targets() || [];
        for (const t of targets) {
          if (t.type() === 'service_worker' && String(t.url() || '').endsWith('/background.js')) {
            const worker = await t.worker().catch(() => null);
            if (!worker) continue;
            const isCrm = await worker.evaluate(() => {
              try {
                const mf = chrome?.runtime?.getManifest?.();
                return Boolean(mf && /AutoChatbot/i.test(mf.name || ''));
              } catch (_) {
                return false;
              }
            }).catch(() => false);
            if (isCrm) return worker;
          }
        }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
    }
    return null;
  }

  async ensureCrmExtensionLoaded(browser, nativeExtPath) {
    let worker = await this.findCrmExtensionWorker(browser, 4000);
    if (worker) return worker;
    if (typeof browser?.installExtension === 'function') {
      try {
        await browser.installExtension(nativeExtPath);
      } catch (e) {
        console.warn('[ProcessManager] installExtension fallback warning:', e?.message || e);
      }
      worker = await this.findCrmExtensionWorker(browser, 6000);
      if (worker) return worker;
    }
    throw new Error('Tiện ích CRM (AutoChatbot FB Engine) chưa được nạp vào Chrome');
  }

  async connectBrowserFromProfilePortFile(nativeProfileDir, timeoutMs = 15000) {
    const portFile = path.join(path.resolve(nativeProfileDir), 'DevToolsActivePort');
    const puppeteer = await getPuppeteer();
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    let wsUrl = null;
    while (Date.now() < deadline) {
      if (fs.existsSync(portFile)) {
        try {
          const lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
          if (lines.length >= 2 && Number(lines[0]) > 0) {
            wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
            break;
          }
        } catch (_) {}
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!wsUrl) return null;
    return await puppeteer.connect({ browserWSEndpoint: wsUrl, defaultViewport: null });
  }

  async primePendingKeyInExtension(browser, pendingKey) {
    if (!browser || !pendingKey) return false;
    try {
      const worker = await this.findCrmExtensionWorker(browser, 2500);
      if (!worker) return false;
      await worker.evaluate(async (key) => {
        try {
          if (typeof pending_key !== 'undefined') {
            pending_key = key;
          }
          if (chrome?.storage?.local) {
            await chrome.storage.local.set({ crm_pending_key: key });
          }
          if (typeof checkFacebookCookiesAndRegister === 'function') {
            await checkFacebookCookiesAndRegister();
          }
        } catch (_) {}
      }, String(pendingKey));
      return true;
    } catch (_) {
      return false;
    }
  }

  async ensurePendingSessionReady(pendingKey) {
    const entry = this.processes.get(pendingKey);
    if (!entry || this.getStatus(pendingKey) !== 'RUNNING') return false;
    if (entry.browser?.connected) {
      const worker = await this.findCrmExtensionWorker(entry.browser, 1200);
      if (worker) {
        await this.primePendingKeyInExtension(entry.browser, pendingKey);
        await this.unhideWindow(pendingKey);
        return true;
      }
    }
    console.log(`[ProcessManager] Phiên pending ${pendingKey} thiếu tiện ích CRM -> khởi động lại Chrome trên cùng profile để nhận đăng nhập.`);
    this.stopAccountProcess(pendingKey);
    return this.startNewAccountProcess(pendingKey);
  }

  async launchBrowserWithExtension(absProfileDir, absExtPath, options = {}) {
    this.refreshResourcePaths();
    const nativeProfileDir = path.resolve(absProfileDir);
    const nativeExtPath = path.resolve(absExtPath || this.extensionPath);

    if (!fs.existsSync(path.join(nativeExtPath, 'manifest.json'))) {
      const extErr = `Không tìm thấy tiện ích CRM (manifest.json) tại: ${nativeExtPath}`;
      this.lastLaunchError = extErr;
      throw new Error(extErr);
    }

    let puppeteer;
    try {
      puppeteer = await getPuppeteer();
    } catch (pupErr) {
      const msg = `Lỗi nạp thư viện điều khiển Chrome (puppeteer-core): ${pupErr?.message || pupErr}`;
      this.lastLaunchError = msg;
      throw new Error(msg);
    }

    const rawBaseArgs = this.getCommonChromeArgs(nativeProfileDir);
    const baseArgs = options?.startHidden
      ? [...rawBaseArgs.filter((a) => a !== '--start-maximized'), '--window-position=-32000,-32000', '--window-size=1600,960']
      : rawBaseArgs;
    const bundledExe = resolveChromePath({
      repoRoot: resolveBinRoot(),
      legacyBinChromePath: this.binChromePath,
      preferSystemChrome: false
    });
    const sysExe = findSystemChromePath();

    const candidates = [];
    if (bundledExe && fs.existsSync(bundledExe)) {
      candidates.push({ label: 'Bundled Chrome (Visible Pipe --load-extension)', exe: bundledExe, mode: 'flag', pipe: true });
      candidates.push({ label: 'Bundled Chrome (Visible Pipe CDP installExtension)', exe: bundledExe, mode: 'cdp', pipe: true });
      candidates.push({ label: 'Bundled Chrome (Direct Spawn + DevToolsActivePort)', exe: bundledExe, mode: 'direct-connect', pipe: false });
      candidates.push({ label: 'Bundled Chrome (WebSocket --load-extension)', exe: bundledExe, mode: 'flag', pipe: false });
    }
    if (sysExe && fs.existsSync(sysExe) && sysExe !== bundledExe) {
      candidates.push({ label: 'System Chrome (CDP installExtension)', exe: sysExe, mode: 'cdp', pipe: true });
    }
    if (!candidates.length && bundledExe) {
      candidates.push({ label: 'Fallback Chrome', exe: bundledExe, mode: 'cdp', pipe: true });
    }

    const errors = [];
    for (const cand of candidates) {
      let browser = null;
      try {
        if (cand.mode === 'direct-connect') {
          const portFile = path.join(nativeProfileDir, 'DevToolsActivePort');
          try { if (fs.existsSync(portFile)) fs.unlinkSync(portFile); } catch (_) {}
          const directChild = spawn(cand.exe, [
            ...baseArgs,
            '--enable-unsafe-extension-debugging',
            `--user-data-dir=${nativeProfileDir}`,
            `--disable-extensions-except=${nativeExtPath}`,
            `--load-extension=${nativeExtPath}`,
            '--remote-debugging-port=0',
            'about:blank'
          ], { detached: true, stdio: 'ignore', windowsHide: Boolean(options?.startHidden) });
          if (options?.startHidden && directChild?.pid) {
            hideChromeWindowFromScreen(directChild.pid, nativeProfileDir).catch(() => {});
          }
          browser = await this.connectBrowserFromProfilePortFile(nativeProfileDir, 20000);
          if (!browser) {
            if (directChild.pid && process.platform === 'win32') {
              spawnSync('taskkill.exe', ['/PID', String(directChild.pid), '/T', '/F'], { windowsHide: true });
            }
            throw new Error('Không đọc được DevToolsActivePort sau khi mở Chrome');
          }
          try { directChild.unref(); } catch (_) {}
          browser.process = () => directChild;
          await this.ensureCrmExtensionLoaded(browser, nativeExtPath);
        } else {
          const launchArgs = cand.mode === 'flag'
            ? [...baseArgs, '--remote-debugging-port=0', '--enable-unsafe-extension-debugging', `--disable-extensions-except=${nativeExtPath}`, `--load-extension=${nativeExtPath}`]
            : [...baseArgs, '--remote-debugging-port=0', '--enable-unsafe-extension-debugging'];
          browser = await launchWithWindowVisibility(() => puppeteer.launch({
            executablePath: cand.exe,
            headless: false,
            pipe: cand.pipe !== false,
            ignoreDefaultArgs: ['--enable-automation', '--disable-extensions'],
            userDataDir: nativeProfileDir,
            defaultViewport: null,
            enableExtensions: true,
            args: launchArgs
          }), Boolean(options?.startHidden));
          if (options?.startHidden) {
            const hiddenPid = browser?.process?.()?.pid;
            if (hiddenPid) {
              hideChromeWindowFromScreen(hiddenPid, nativeProfileDir).catch(() => {});
              setTimeout(() => hideChromeWindowFromScreen(hiddenPid, nativeProfileDir).catch(() => {}), 180);
              setTimeout(() => hideChromeWindowFromScreen(hiddenPid, nativeProfileDir).catch(() => {}), 800);
            }
          }
          if (cand.mode === 'cdp') {
            await browser.installExtension(nativeExtPath);
          }
          await this.ensureCrmExtensionLoaded(browser, nativeExtPath);
        }
        await this.applyProfileChromeEnvToBrowser(browser, nativeProfileDir);
        this.lastLaunchError = null;
        console.log(`[ProcessManager] Đã mở thành công qua ${cand.label}: ${cand.exe}`);
        return browser;
      } catch (err) {
        const msg = `${cand.label}: ${err?.message || err}`;
        console.warn('[ProcessManager] Thử ứng viên Chrome thất bại -> chuyển ứng viên tiếp theo:', msg);
        errors.push(msg);
        if (browser) {
          try { await browser.close(); } catch (_) {}
        }
        await this.cleanupFailedCandidateProfileLock(nativeProfileDir, cand.exe);
      }
    }

    const fullErr = errors.join(' | ') || `Không tìm thấy trình duyệt Chrome khả dụng (đường dẫn: ${bundledExe || this.binChromePath})`;
    this.lastLaunchError = fullErr;
    throw new Error(fullErr);
  }

  cancelScheduledHides(accountId) {
    const timers = this.hideTimers.get(String(accountId)) || [];
    timers.forEach((timer) => clearTimeout(timer));
    this.hideTimers.delete(String(accountId));
  }

  scheduleHide(accountId, pid, delayMs) {
    const key = String(accountId);
    const timer = setTimeout(() => {
      const current = this.processes.get(accountId);
      if (current?.pid === pid && current.displayMode === 'BACKGROUND') {
        hideChromeWindowFromScreen(pid, current.profileDir);
      }
      const remaining = (this.hideTimers.get(key) || []).filter((item) => item !== timer);
      if (remaining.length) this.hideTimers.set(key, remaining);
      else this.hideTimers.delete(key);
    }, delayMs);
    this.hideTimers.set(key, [...(this.hideTimers.get(key) || []), timer]);
  }

  getLastSessionState(accountId) {
    if (!this.lastSessionStates) return null;
    return this.lastSessionStates.get(String(accountId || '')) || null;
  }

  snapshotRunningChromeProfilesAsync() {
    return snapshotRunningChromeProfilesAsync();
  }

  // Khởi chạy Chrome Portable cho tài khoản FB (hỗ trợ chạy ngầm 100% không hiện cửa sổ + nạp cookie đã lưu)
  async startAccountProcess(accountId, customProfileDir = null, options = {}) {
    const key = String(accountId);
    if (!this._inFlightAccountStarts) this._inFlightAccountStarts = new Map();
    if (this._inFlightAccountStarts.has(key)) {
      return this._inFlightAccountStarts.get(key);
    }
    const runPromise = this._startAccountProcessInternal(accountId, customProfileDir, options)
      .finally(() => {
        if (this._inFlightAccountStarts.get(key) === runPromise) {
          this._inFlightAccountStarts.delete(key);
        }
      });
    this._inFlightAccountStarts.set(key, runPromise);
    return runPromise;
  }

  async _startAccountProcessInternal(accountId, customProfileDir = null, options = {}) {
    this.lastLaunchError = null;
    this.isShuttingDownAll = false;
    if (!this.lastSessionStates) this.lastSessionStates = new Map();
    this.refreshResourcePaths();
    const forceExtensionReload = options?.forceExtensionReload === true;
    const startHidden = options?.startHidden === true;
    const skipNavigationWait = options?.skipNavigationWait === true;
    if (this.processes.has(accountId)) {
      const existing = this.processes.get(accountId);
      const isAlive = existing.pid &&
        (() => { try { process.kill(existing.pid, 0); return true; } catch { return false; } })();
      if (isAlive && forceExtensionReload) {
        console.log(`[ProcessManager] Extension account ${accountId} offline; restarting its managed Chrome to reload the extension.`);
        this.stopAccountProcess(accountId);
      } else if (isAlive) {
        if (startHidden) {
          existing.displayMode = 'BACKGROUND';
          this.hideAccountProcess(accountId).catch(() => {});
        } else {
          existing.displayMode = 'VISIBLE';
          this.unhideWindow(accountId);
        }
        await this.ensureMessagesTabOnRunningProfile(existing.profileDir);
        console.log(`[ProcessManager] Tài khoản ${accountId} đã đang chạy (PID ${existing.pid}).`);
        return true;
      } else {
        console.log(`[ProcessManager] Phát hiện entry cũ của ${accountId} đã chết (PID ${existing.pid}). Xóa để khởi động lại.`);
        this.processes.delete(accountId);
      }
    }

    let db = null;
    let profileDir = customProfileDir;
    try {
      db = require('../database/db');
      if (!profileDir) {
        const acc = db.prepare('SELECT profile_dir FROM accounts WHERE id = ?').get(accountId);
        if (acc?.profile_dir) {
          profileDir = resolveAccountProfileDir(acc.profile_dir, accountId);
        }
      }
    } catch (e) {}

    profileDir = resolveAccountProfileDir(profileDir, accountId);

    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true });
    }
    ensureProfilePermissions(profileDir);
    cleanStaleInstalledExtension(profileDir, this.extensionPath);

    const chromeExecutable = this.getInteractiveSetupChromeExecutable();
    const absExtPath = path.resolve(this.extensionPath).replace(/\\/g, '/');
    const absProfileDir = path.resolve(profileDir).replace(/\\/g, '/');

    const runningProfilePid = Array.isArray(options?.runningChromeSnapshot)
      ? findPidInChromeSnapshot(options.runningChromeSnapshot, absProfileDir, chromeExecutable)
      : await findBundledChromePidByProfileAsync(absProfileDir, chromeExecutable);
    if (runningProfilePid && forceExtensionReload) {
      console.log(`[ProcessManager] Chrome profile ${accountId} is alive but its extension is offline; stopping PID ${runningProfilePid}.`);
      if (process.platform === 'win32') {
        await new Promise((resolve) => {
          execFile('taskkill.exe', ['/PID', String(runningProfilePid), '/T', '/F'], { windowsHide: true, timeout: 6000 }, () => resolve());
        });
      }
    } else if (runningProfilePid) {
      this.processes.set(accountId, {
        process: null,
        profileDir: absProfileDir,
        pid: runningProfilePid,
        status: 'RUNNING',
        displayMode: startHidden ? 'BACKGROUND' : 'VISIBLE'
      });
      if (startHidden) {
        this.hideAccountProcess(accountId).catch(() => {});
      } else {
        this.unhideWindow(accountId);
      }
      await this.ensureMessagesTabOnRunningProfile(absProfileDir);
      console.log(`[ProcessManager] Dùng lại Chrome đang chạy cho account ${accountId} (PID ${runningProfilePid}).`);
      return true;
    }

    // Ghi cờ exit sạch ngay trước launch (sau check Chrome đang chạy): Chrome
    // ghi đè Preferences khi tắt, ghi trước sẽ bị xóa mất.
    suppressCrashRestoreBubble(profileDir);

    const AccountCookieSessionService = require('./AccountCookieSessionService');
    const targetUrl = options?.initialUrl || 'https://www.facebook.com/messages/';

    console.log(`[ProcessManager] Khởi chạy Chrome (${startHidden ? 'BACKGROUND/COOKIE' : 'VISIBLE'}) cho account ${accountId} (Profile: ${absProfileDir})...`);
    try {
      const browser = await this.launchBrowserWithExtension(absProfileDir, absExtPath, options);
      const child = browser.process();
      if (!child?.pid) throw new Error('Puppeteer không trả về PID Chrome');

      if (typeof child.on === 'function') {
        child.on('exit', () => {
          const entry = this.processes.get(accountId);
          if (entry && entry.pid === child.pid) {
            console.log(`[ProcessManager] Chrome Stable [PID ${child.pid}] cho account ${accountId} đã tắt.`);
            this.processes.delete(accountId);
          }
        });
      }

      browser.on('disconnected', () => {
        const entry = this.processes.get(accountId);
        if (entry && entry.pid === child.pid && !entry.intentionallyDetachedDebugger) {
          console.log(`[ProcessManager] Chrome Stable [PID ${child.pid}] cho account ${accountId} đã tắt.`);
          this.processes.delete(accountId);
        }
      });

      this.processes.set(accountId, {
        process: child,
        browser,
        profileDir: absProfileDir,
        pid: child.pid,
        status: 'RUNNING',
        displayMode: startHidden ? 'BACKGROUND' : 'VISIBLE',
        launchedByThisRun: true,
        intentionallyDetachedDebugger: false
      });
      if (startHidden) {
        await this.hideAccountProcess(accountId).catch(() => {});
      }

      const pages = await browser.pages();
      const page = pages[0] || await browser.newPage();
      for (const extraPage of pages.slice(1)) {
        try {
          const u = String(extraPage.url() || '').trim();
          if (!u || u === 'about:blank') {
            await extraPage.close().catch(() => {});
          }
        } catch (_) {}
      }

      if (options?.clearCookiesForReharvest === true) {
        try {
          const cdp = await page.createCDPSession();
          await cdp.send('Network.clearBrowserCookies').catch(() => {});
          await cdp.detach().catch(() => {});
        } catch (_) {}
      } else if (options?.skipSavedCookieInjection !== true) {
        const cookiesToInject = Array.isArray(options?.savedCookies) && options.savedCookies.length
          ? options.savedCookies
          : (db ? AccountCookieSessionService.loadSavedAccountCookies(db, accountId) : null);
        if (cookiesToInject && cookiesToInject.length) {
          const injectedCount = await AccountCookieSessionService.injectCookiesIntoBrowser(browser, cookiesToInject);
          console.log(`[ProcessManager] 🍪 Đã nạp ${injectedCount}/${cookiesToInject.length} cookie đã lưu cho account ${accountId}.`);
        }
      }

      const messagesLoad = page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});

      const verifyAndHarvestSession = async () => {
        if (options?.clearCookiesForReharvest === true) return { live: true };
        const sessionState = await AccountCookieSessionService.verifyBrowserSessionAndHarvestCookies(
          browser,
          page,
          db,
          accountId,
          {
            allowCredentialRelogin: options?.allowCredentialRelogin !== false && options?.disableAutoRelogin !== true,
            processManager: this,
            io: this.io || null,
            wasStartedHidden: startHidden,
            bypassCooldown: !skipNavigationWait,
          }
        );
        this.lastSessionStates.set(String(accountId), sessionState);
        if (!sessionState.live) {
          console.warn(`[ProcessManager] ⚠️ Cookie của account ${accountId} đã DIE (${sessionState.reason})!`);
          if (db) {
            AccountCookieSessionService.markAccountCookieDie(db, accountId, sessionState.reason, sessionState.isCheckpoint);
          }
          // Chỉ tự đóng Chrome chạy ngầm nếu KHÔNG phải đang chờ người dùng xử lý CAPTCHA/Checkpoint/sai pass
          const keepWindowForManual = sessionState.reloginStatus === 'manual_required' || sessionState.reloginStatus === 'wrong_password';
          if (startHidden && !keepWindowForManual) {
            this.stopAccountProcess(accountId);
            return { live: false, stopped: true };
          }
        }
        return sessionState;
      };

      const releasePuppeteerDebuggerLock = () => {
        // Release Puppeteer's Target.setAutoAttach CDP lock on all tabs once cookie
        // injection & session verification finish, so Chrome Extension's
        // chrome.debugger.attach({ tabId }, '1.3') for image/video staging and
        // trusted text/Enter input never fails with "Another debugger is already attached".
        if (!String(accountId || '').startsWith('pending_')) {
          const activeEntry = this.processes.get(accountId);
          if (activeEntry) {
            activeEntry.intentionallyDetachedDebugger = true;
            activeEntry.browser = null;
          }
          try { browser.disconnect(); } catch (_) {}
        }
      };

      if (skipNavigationWait) {
        // Khi mở hàng loạt lúc khởi động (startupChromePool), kiểm tra session + auto-relogin chạy nền
        // để không chặn 8-20s trước khi mở Chrome tài khoản kế tiếp.
        messagesLoad
          .then(() => verifyAndHarvestSession())
          .finally(() => releasePuppeteerDebuggerLock())
          .catch(() => {});
        console.log(`[ProcessManager] Chrome Stable [PID ${child.pid}] đã khởi chạy cho account ${accountId} (xác minh phiên ở nền).`);
        return true;
      }

      await Promise.race([messagesLoad, new Promise((resolve) => setTimeout(resolve, 8000))]);
      const verified = await verifyAndHarvestSession();
      if (verified?.stopped) return false;
      releasePuppeteerDebuggerLock();

      console.log(`[ProcessManager] Chrome Stable [PID ${child.pid}] đã sẵn sàng cho account ${accountId}.`);
      return true;
    } catch (err) {
      const primaryErr = this.lastLaunchError || err?.message || String(err);
      console.error(`[ProcessManager] Lỗi khởi chạy Chrome qua Puppeteer cho ${accountId}:`, primaryErr);
      try {
        const direct = await this.spawnDirectChromeWithExtension(
          path.resolve(profileDir),
          path.resolve(this.extensionPath),
          targetUrl,
          { startHidden }
        );
        direct.child.on('exit', () => {
          const entry = this.processes.get(accountId);
          if (entry && entry.pid === direct.pid) {
            this.processes.delete(accountId);
          }
        });
        this.processes.set(accountId, {
          process: direct.child,
          browser: null,
          profileDir: absProfileDir,
          pid: direct.pid,
          status: 'RUNNING',
          displayMode: startHidden ? 'BACKGROUND' : 'VISIBLE',
          launchedByThisRun: true
        });
        if (startHidden) {
          this.hideAccountProcess(accountId).catch(() => {});
        }
        this.lastLaunchError = null;
        return true;
      } catch (fallbackErr) {
        this.lastLaunchError = `${primaryErr} | DirectSpawn: ${fallbackErr?.message || fallbackErr}`;
        console.error(`[ProcessManager] Fallback mở Chrome trực tiếp cũng thất bại cho ${accountId}:`, this.lastLaunchError);
        return false;
      }
    }
  }

  // 2026-09-30: Chrome này có phải do chính server run hiện tại khởi tạo không?
  // - launchedByThisRun=true -> extension mới tinh, auto-reconnect KHÔNG force-reload.
  // - Chrome mồ côi từ run trước (flag thiếu) -> force-reload để cập nhật extension.
  wasLaunchedByThisRun(accountId) {
    return Boolean(this.processes.get(String(accountId || ''))?.launchedByThisRun);
  }

  // 2026-10-02: Chrome đang chạy nhưng có thể THIẾU tab Messenger cá nhân
  // (bị đóng ở phiên trước). Kiểm tra qua DevToolsActivePort rồi mở tab
  // /messages/ ngay - thay vì chờ extension SW boot + register rồi mới tự
  // tạo (lệch nhiều giây sau các tab Page do server mở trực tiếp).
  async ensureMessagesTabOnRunningProfile(absProfileDir) {
    try {
      const portFile = path.join(String(absProfileDir || ''), 'DevToolsActivePort');
      if (!fs.existsSync(portFile)) return false;
      const [port] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).filter(Boolean);
      const debugPort = Number(port);
      if (!Number.isFinite(debugPort) || debugPort <= 0) return false;
      const targets = await new Promise((resolve) => {
        const req = http.get({ host: '127.0.0.1', port: debugPort, path: '/json/list' }, (res) => {
          let d = '';
          res.on('data', (c) => (d += c));
          res.on('end', () => { try { resolve(JSON.parse(d)); } catch (_) { resolve([]); } });
        });
        req.on('error', () => resolve([]));
        req.setTimeout(2500, () => { req.destroy(); resolve([]); });
      });
      if ((targets || []).some((t) => t?.type === 'page'
        && /facebook\.com\/messages(?:\/|$|\?)/i.test(String(t.url || '')))) return true;
      for (const method of ['PUT', 'GET']) {
        const opened = await new Promise((resolve) => {
          const req = http.request({
            host: '127.0.0.1',
            port: debugPort,
            path: '/json/new?https://www.facebook.com/messages/',
            method
          }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
          });
          req.on('error', () => resolve(false));
          req.setTimeout(2500, () => { req.destroy(); resolve(false); });
          req.end();
        });
        if (opened) {
          console.log(`[ProcessManager] Đã mở lại tab Messenger cá nhân qua DevTools (port ${debugPort}).`);
          return true;
        }
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  // Mở (hoặc kích hoạt) tab Business Suite cho 1 Page TRONG Chrome cá nhân của
  // account - chính sách "1 account = 1 Chrome". Không còn spawn Chrome riêng
  // cho từng Page (đã gỡ 2026-09-19).
  async openBusinessTabForPage(pageId, accountId, options = {}) {
    const safePageId = String(pageId || '').trim();
    const safeAccountId = String(accountId || '').trim();
    if (!/^\d+$/.test(safePageId) || !safeAccountId) return false;
    // ID profile/delegate 14 chữ số đầu 6155-6159: Business Suite luôn chặn
    // ("nội dung không khả dụng") - không mở tab, không ghi log thừa.
    if (/^615[5-9]\d{10}$/.test(safePageId)) {
      console.warn(`[ProcessManager] Từ chối mở tab Business Suite cho ID profile/delegate ${safePageId}.`);
      return false;
    }
    // Khoa per-account: nhieu Page goi cung luc thi xep hang, tranh race
    // startAccountProcess nhieu lan (sinh nhieu cua so Chrome).
    this._pageTabLocks = this._pageTabLocks || new Map();
    const prev = this._pageTabLocks.get(safeAccountId) || Promise.resolve();
    let release;
    const lock = new Promise((r) => { release = r; });
    this._pageTabLocks.set(safeAccountId, prev.then(() => lock));
    await prev.catch(() => {});
    const targetUrl = `https://business.facebook.com/latest/inbox/all/?asset_id=${encodeURIComponent(safePageId)}&mailbox_id=${encodeURIComponent(safePageId)}&thread_type=FB_MESSAGE`;

    let entry = this.processes.get(safeAccountId);
    const isRunningNow = Boolean(entry?.pid && this.isProcessAlive(entry.pid));
    if (!isRunningNow) {
      // Chrome cá nhân chưa chạy -> khởi động nó trước (tự mở tab Messenger).
      await this.startAccountProcess(safeAccountId, null, { startHidden: Boolean(options?.skipUnhide) });
      entry = this.processes.get(safeAccountId);
    }

    let tempBrowser = null;
    try {
      // Kết nối nền khi mở lại app (auto-reconnect) mở tab Page nhưng không
      // được bật sáng cửa sổ Chrome - nút "Mở Page" thủ công vẫn unhide như cũ.
      if (!options?.skipUnhide) this.unhideWindow(safeAccountId);
      let activeBrowser = entry?.browser?.connected ? entry.browser : null;
      if (!activeBrowser && entry?.profileDir) {
        try {
          const portFile = path.join(path.resolve(entry.profileDir), 'DevToolsActivePort');
          if (fs.existsSync(portFile)) {
            const lines = fs.readFileSync(portFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            if (lines.length >= 2 && Number(lines[0]) > 0) {
              const puppeteer = await getPuppeteer();
              tempBrowser = await puppeteer.connect({
                browserWSEndpoint: `ws://127.0.0.1:${lines[0]}${lines[1]}`,
                defaultViewport: null
              });
              activeBrowser = tempBrowser;
            }
          }
        } catch (_) {}
      }
      if (activeBrowser?.connected) {
        // Đã có tab business cho page này -> kích hoạt lại, không mở trùng.
        // Tab đã fallback sang /messages/t/<page_id>/ cũng được nhận diện.
        const openPages = await activeBrowser.pages();
        const existing = openPages.find((p) => {
          const u = String(p.url() || '');
          return u.includes(`asset_id=${safePageId}`) || u.includes(`/messages/t/${safePageId}`);
        });
        if (existing) {
          await existing.bringToFront().catch(() => {});
          await this.fallbackIfBusinessInboxBlocked(existing, safePageId);
          console.log(`[ProcessManager] Tab Business Suite cho Page ${safePageId} đã tồn tại - kích hoạt lại.`);
          return true;
        }
        const bizPage = await activeBrowser.newPage();
        await bizPage.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await this.fallbackIfBusinessInboxBlocked(bizPage, safePageId);
        console.log(`[ProcessManager] Đã mở tab Business Suite cho Page ${safePageId} trong Chrome account ${safeAccountId}.`);
        return true;
      }

      // Puppeteer không điều khiển được (Chrome mở ngoài) -> spawn thêm tab trên profile đã có.
      const profileDir = entry?.profileDir
        || db.prepare('SELECT profile_dir FROM accounts WHERE id = ?').get(safeAccountId)?.profile_dir
        || path.join(APP_DATA_ROOT, `profiles/${safeAccountId}`);
      const absProfileDir = path.isAbsolute(profileDir) ? profileDir : path.resolve(APP_DATA_ROOT, profileDir);
      const chromeExecutable = this.getInteractiveSetupChromeExecutable();
      spawn(chromeExecutable, [`--user-data-dir=${absProfileDir}`, targetUrl], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
      console.log(`[ProcessManager] Đã gửi lệnh mở Business Suite cho Page ${safePageId} trên profile ${absProfileDir}.`);
      return true;
    } catch (error) {
      console.warn(`[ProcessManager] Không thể mở Business Suite cho Page ${safePageId}:`, error.message);
      return false;
    } finally {
      if (tempBrowser) {
        try { tempBrowser.disconnect(); } catch (_) {}
      }
      release();
    }
  }

  // Business Suite chặn inbox khi tài khoản không đủ quyền trên Page hoặc
  // page_id giả lọt qua discovery: trang hiện "Rất tiếc, nội dung này hiện
  // không khả dụng". Phát hiện rồi chuyển tab sang inbox Page qua Messenger
  // (extension quan sát cả www.facebook.com) để tab không chết trắng.
  async fallbackIfBusinessInboxBlocked(page, pageId) {
    const errorPattern = /nội dung này hiện không khả dụng|content isn'?t available|content is unavailable|no longer available/i;
    for (const delay of [2500, 1500]) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        const bodyText = await page.evaluate(() => (document.body ? document.body.innerText : ''));
        if (errorPattern.test(bodyText)) {
          await page.goto(`https://www.facebook.com/messages/t/${String(pageId)}/`, { waitUntil: 'domcontentloaded', timeout: 30000 });
          console.log(`[ProcessManager] Page ${pageId}: Business Suite inbox bị chặn -> fallback /messages/t/.`);
          return true;
        }
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  // DEPRECATED (2026-09-19): trước đây mỗi Page có Chrome riêng (profile
  // page-profiles/<acc>_<page>). Giờ Page chạy dạng TAB trong Chrome cá nhân.
  async startPageProcess(pageId, accountId, options = {}) {
    return this.openBusinessTabForPage(pageId, accountId, options);
  }

  // (Đã gỡ launcher "mỗi Page 1 Chrome riêng" - Page giờ chạy dạng tab trong
  // Chrome cá nhân qua openBusinessTabForPage / startPageProcess ở trên.)

  // Alias tương thích: mở tab Business Suite cho Page trong Chrome account.
  async openPageInboxInAccountChrome(accountId, pageId) {
    return this.openBusinessTabForPage(pageId, accountId);
  }

  // Khởi chạy Chrome Portable cho phiên thêm tài khoản mới (pending session)
  async startNewAccountProcess(pendingKey, options = {}) {
    this.lastLaunchError = null;
    this.refreshResourcePaths();
    const setupUrl = options?.initialUrl || `https://www.facebook.com/messages/?crm_pending_key=${encodeURIComponent(pendingKey)}`;
    if (this.processes.has(pendingKey)) {
      console.log(`[ProcessManager] Phiên pending ${pendingKey} đã đang chạy.`);
      const existing = this.processes.get(pendingKey);
      try {
        if (existing?.browser?.connected) {
          const page = await existing.browser.newPage();
          await page.goto(setupUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch((navErr) => console.warn('[ProcessManager] Điều hướng setupUrl cảnh báo nhẹ (vẫn giữ Chrome mở):', navErr?.message));
        } else {
          spawn(this.getInteractiveSetupChromeExecutable(), [
            `--user-data-dir=${path.resolve(existing?.profileDir || path.join(APP_DATA_ROOT, `profiles/${pendingKey}`))}`,
            setupUrl
          ], { detached: true, stdio: 'ignore', windowsHide: false }).unref();
        }
      } catch (error) {
        console.warn(`[ProcessManager] Không thể mở lại URL liên kết cho ${pendingKey}:`, error.message);
      }
      this.unhideWindow(pendingKey);
      return true;
    }

    const profileDir = path.join(APP_DATA_ROOT, `profiles/${pendingKey}`);
    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true });
    }
    ensureProfilePermissions(profileDir);
    cleanStaleInstalledExtension(profileDir, this.extensionPath);

    const chromeExecutable = this.getInteractiveSetupChromeExecutable();
    const absExtPath = path.resolve(this.extensionPath).replace(/\\/g, '/');
    const absProfileDir = path.resolve(profileDir).replace(/\\/g, '/');

    // The backend can restart while the operator is still completing login.
    // Re-attach the in-memory registry to that exact Chrome/profile instead
    // of launching another browser against the same user-data directory.
    const runningProfilePid = Array.isArray(options?.runningChromeSnapshot)
      ? findPidInChromeSnapshot(options.runningChromeSnapshot, absProfileDir, chromeExecutable)
      : await findBundledChromePidByProfileAsync(absProfileDir, chromeExecutable);
    if (runningProfilePid) {
      console.log(`[ProcessManager] Đóng Chrome pending cũ (PID ${runningProfilePid}) của ${pendingKey} để khởi chạy lại kèm tiện ích CRM...`);
      if (process.platform === 'win32') {
        const stillAlive = closeChromePidsGracefullySync([runningProfilePid], 2500);
        for (const pid of stillAlive) {
          spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
        }
      }
      await this.cleanupFailedCandidateProfileLock(profileDir, chromeExecutable);
    }

    suppressCrashRestoreBubble(profileDir);

    console.log(`[ProcessManager] Khởi chạy Chrome Stable + tự cài extension cho phiên [${pendingKey}]: ${chromeExecutable}`);
    try {
      const browser = await this.launchBrowserWithExtension(absProfileDir, absExtPath, options);
      const child = browser.process();
      if (!child?.pid) throw new Error('Puppeteer không trả về PID Chrome');

      browser.on('disconnected', () => {
        const entry = this.processes.get(pendingKey);
        // Entry still sitting under pendingKey with this PID = the Chrome was
        // closed BEFORE promotePendingProcess() moved it to a real account id,
        // i.e. the operator abandoned the setup without completing login.
        if (entry && entry.pid === child.pid) {
          console.log(`[ProcessManager] Chrome setup [PID ${child.pid}] cho ${pendingKey} đã đóng.`);
          this.processes.delete(pendingKey);
          if (typeof this.onPendingSessionAbandoned === 'function') {
            try { this.onPendingSessionAbandoned(pendingKey); } catch (_) {}
          }
        }
      });

      this.processes.set(pendingKey, { launchedByThisRun: true,
        process: child,
        browser,
        profileDir,
        pid: child.pid,
        status: 'RUNNING',
        displayMode: 'VISIBLE'
      });

      await this.primePendingKeyInExtension(browser, pendingKey);

      // launch() installs the extension first; only then open Facebook so the
      // pending-key capture runs on the first Facebook document.
      const pages = await browser.pages();
      const page = pages[0] || await browser.newPage();
      for (const extraPage of pages.slice(1)) {
        try {
          const u = String(extraPage.url() || '').trim();
          if (!u || u === 'about:blank') {
            await extraPage.close().catch(() => {});
          }
        } catch (_) {}
      }
      await page.goto(setupUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(async (navErr) => {
        console.warn(`[ProcessManager] Điều hướng setupUrl cảnh báo nhẹ (vẫn giữ Chrome mở cho ${pendingKey}):`, navErr?.message || navErr);
        try {
          const curUrl = page.url();
          if (!curUrl || curUrl === 'about:blank') {
            await page.evaluate((u) => { window.location.href = u; }, setupUrl).catch(() => {});
          }
        } catch (_) {}
      });

      await this.primePendingKeyInExtension(browser, pendingKey);

      console.log(`[ProcessManager] Chrome Stable [PID ${child.pid}] đã tự cài extension và mở Facebook.`);
      return true;
    } catch (err) {
      const primaryErr = this.lastLaunchError || err?.message || String(err);
      console.error(`[ProcessManager] Lỗi khởi chạy Chrome qua Puppeteer cho phiên ${pendingKey}:`, primaryErr);
      try {
        const direct = await this.spawnDirectChromeWithExtension(
          path.resolve(profileDir),
          path.resolve(this.extensionPath),
          setupUrl
        );
        direct.child.on('exit', () => {
          const entry = this.processes.get(pendingKey);
          if (entry && entry.pid === direct.pid) {
            console.log(`[ProcessManager] Chrome setup (Direct) [PID ${direct.pid}] cho ${pendingKey} đã đóng.`);
            this.processes.delete(pendingKey);
            if (typeof this.onPendingSessionAbandoned === 'function') {
              try { this.onPendingSessionAbandoned(pendingKey); } catch (_) {}
            }
          }
        });
        const attachedDirectBrowser = await this.connectBrowserFromProfilePortFile(profileDir, 15000).catch(() => null);
        if (attachedDirectBrowser) {
          attachedDirectBrowser.process = () => direct.child;
          await this.primePendingKeyInExtension(attachedDirectBrowser, pendingKey).catch(() => {});
          await this.applyProfileChromeEnvToBrowser(attachedDirectBrowser, profileDir).catch(() => {});
        }
        this.processes.set(pendingKey, {
          launchedByThisRun: true,
          process: direct.child,
          browser: attachedDirectBrowser,
          profileDir,
          pid: direct.pid,
          status: 'RUNNING',
          displayMode: 'VISIBLE'
        });
        this.lastLaunchError = null;
        console.log(`[ProcessManager] Fallback Direct Spawn thành công cho phiên ${pendingKey} [PID ${direct.pid}].`);
        return true;
      } catch (fallbackErr) {
        this.lastLaunchError = `${primaryErr} | DirectSpawn: ${fallbackErr?.message || fallbackErr}`;
        console.error(`[ProcessManager] Fallback mở Chrome trực tiếp thất bại cho phiên ${pendingKey}:`, this.lastLaunchError);
        return false;
      }
    }
  }

  _enqueueDisplayOp(accountId, opFn) {
    if (!this.displayOpTokens) this.displayOpTokens = new Map();
    if (!this.displayOpQueues) this.displayOpQueues = new Map();
    const accId = String(accountId);
    const token = (this.displayOpTokens.get(accId) || 0) + 1;
    this.displayOpTokens.set(accId, token);

    const prevPromise = this.displayOpQueues.get(accId) || Promise.resolve();
    const runOp = async () => {
      try {
        await prevPromise;
      } catch (_) {}

      // If a newer operation was scheduled while waiting in queue, abort early
      if (this.displayOpTokens.get(accId) !== token) {
        return { success: false, error: 'OPERATION_SUPERSEDED' };
      }

      const result = await opFn(token);

      // If a newer operation arrived during execution, discard result
      if (this.displayOpTokens.get(accId) !== token) {
        return { success: false, error: 'OPERATION_SUPERSEDED' };
      }

      return result;
    };

    const currentPromise = runOp();
    this.displayOpQueues.set(
      accId,
      currentPromise.catch(() => {}).finally(() => {
        if (this.displayOpQueues.get(accId) === currentPromise) {
          this.displayOpQueues.delete(accId);
        }
      })
    );

    return currentPromise;
  }

  // Tự động ẩn cửa sổ Chrome ngầm khỏi Taskbar khi vừa hoàn tất đăng ký
  async hideAccountProcess(accountId) {
    const accId = String(accountId);
    const procInfo = this.processes.get(accId);
    if (!procInfo?.pid) return { success: false, error: 'CHROME_NOT_RUNNING' };
    if (!this.isProcessAlive(procInfo.pid)) {
      this.processes.delete(accId);
      return { success: false, error: 'CHROME_PROCESS_DEAD' };
    }
    this.cancelScheduledHides(accId);

    return this._enqueueDisplayOp(accId, async (opToken) => {
      const currentProc = this.processes.get(accId);
      if (!currentProc?.pid || !this.isProcessAlive(currentProc.pid)) {
        this.processes.delete(accId);
        return { success: false, error: 'CHROME_PROCESS_DEAD' };
      }
      await hideChromeWindowFromScreen(currentProc.pid, currentProc.profileDir);
      if (this.displayOpTokens.get(accId) === opToken) {
        currentProc.displayMode = 'BACKGROUND';
        this.scheduleHide(accId, currentProc.pid, 1500);
        console.log(`[ProcessManager] Đã ẩn Chrome của account ${accId} chạy ngầm (vẫn sống để extension đồng bộ).`);
      }
      return { success: true };
    });
  }

  // Bật sáng cửa sổ Chrome GUI khi gặp Checkpoint / OTP 2FA / Session Expired / Cuộc gọi
  async unhideWindow(accountId) {
    const accId = String(accountId);
    console.log(`[ProcessManager] Bật sáng cửa sổ Chrome cho account ${accId}!`);
    const procInfo = this.processes.get(accId);
    if (!procInfo?.pid) return { success: false, error: 'CHROME_NOT_RUNNING' };
    if (!this.isProcessAlive(procInfo.pid)) {
      this.processes.delete(accId);
      return { success: false, error: 'CHROME_PROCESS_DEAD' };
    }
    this.cancelScheduledHides(accId);

    return this._enqueueDisplayOp(accId, async (opToken) => {
      const currentProc = this.processes.get(accId);
      if (!currentProc?.pid || !this.isProcessAlive(currentProc.pid)) {
        this.processes.delete(accId);
        return { success: false, error: 'CHROME_PROCESS_DEAD' };
      }
      const pid = currentProc.pid;
      const escapedProfileDir = String(currentProc.profileDir || '').replace(/'/g, "''").replace(/\\/g, '/');
      const chromeExecutable = this.getInteractiveSetupChromeExecutable();
      const escapedChromeExecutable = String(chromeExecutable).replace(/'/g, "''");

      if (process.platform === 'win32') {
        const psScript = `
Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class Win32UnhideHelper {
  public delegate bool EnumDesktopProc(string lpszDesktop, IntPtr lParam);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll")] public static extern bool EnumDesktops(IntPtr hwinsta, EnumDesktopProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
  [DllImport("user32.dll")] public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpfn, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr hDesktop);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int n, int v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int m);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int m);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool RedrawWindow(IntPtr hWnd, IntPtr lprcUpdate, IntPtr hrgnUpdate, uint flags);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder text, int count);

  public static List<IntPtr> FindWindows(int[] pids) {
    var found = new List<IntPtr>();
    var pidSet = new HashSet<uint>();
    if (pids != null) {
      foreach (var p in pids) { if (p > 0) pidSet.Add((uint)p); }
    }
    var seen = new HashSet<IntPtr>();

    Action<IntPtr> inspectHwnd = (hWnd) => {
      if (seen.Contains(hWnd)) return;
      seen.Add(hWnd);
      uint pid;
      GetWindowThreadProcessId(hWnd, out pid);
      if (pidSet.Contains(pid)) {
        var cls = new System.Text.StringBuilder(128);
        GetClassName(hWnd, cls, 128);
        string className = cls.ToString();
        int style = GetWindowLong(hWnd, -16);
        if ((style & 0x40000000) == 0 && (className == "Chrome_WidgetWin_1" || className.StartsWith("Chrome_WidgetWin"))) {
          found.Add(hWnd);
        }
      }
    };

    try {
      EnumWindows((hWnd, lp) => { inspectHwnd(hWnd); return true; }, IntPtr.Zero);
    } catch {}

    try {
      IntPtr hInput = OpenInputDesktop(0, false, 0x01FF);
      if (hInput != IntPtr.Zero) {
        EnumDesktopWindows(hInput, (hWnd, lp) => { inspectHwnd(hWnd); return true; }, IntPtr.Zero);
        CloseDesktop(hInput);
      }
    } catch {}

    try {
      IntPtr hwinsta = GetProcessWindowStation();
      if (hwinsta != IntPtr.Zero) {
        EnumDesktops(hwinsta, (deskName, lp) => {
          IntPtr hD = OpenDesktop(deskName, 0, false, 0x01FF);
          if (hD != IntPtr.Zero) {
            EnumDesktopWindows(hD, (hWnd, lpp) => { inspectHwnd(hWnd); return true; }, IntPtr.Zero);
            CloseDesktop(hD);
          }
          return true;
        }, IntPtr.Zero);
      }
    } catch {}

    return found;
  }
}
'@ -ErrorAction SilentlyContinue

$targetPids = @(${pid || 0})
$profile = '${escapedProfileDir}'
if ($profile) {
  $profileProcesses = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object { ($_.CommandLine -replace '\\','/') -like "*$profile*" }
  foreach ($processInfo in $profileProcesses) { $targetPids += $processInfo.ProcessId }
}

$handles = [Win32UnhideHelper]::FindWindows([int[]]$targetPids)
$processedCount = 0
foreach ($handle in $handles) {
  $style = [Win32UnhideHelper]::GetWindowLong($handle, -20)
  $style = ($style -band -bnot 0x00000080) -bor 0x00040000
  [Win32UnhideHelper]::SetWindowLong($handle, -20, $style) | Out-Null
  [Win32UnhideHelper]::ShowWindow($handle, 9) | Out-Null
  try {
    $workingArea = [System.Windows.Forms.Screen]::FromHandle($handle).WorkingArea
    [Win32UnhideHelper]::SetWindowPos($handle, [IntPtr]::Zero, $workingArea.X, $workingArea.Y, $workingArea.Width, $workingArea.Height, 0x0044) | Out-Null
  } catch {
    [Win32UnhideHelper]::SetWindowPos($handle, [IntPtr]::Zero, 80, 80, 1200, 800, 0x0040) | Out-Null
  }
  [Win32UnhideHelper]::ShowWindow($handle, 3) | Out-Null
  [Win32UnhideHelper]::SetForegroundWindow($handle) | Out-Null
  # Ep Chromium ve lai: cua so tu -32000 ve man hinh thuong bi frame cu/black
  # vi GPU khong repaint - FRAMECHANGED + RedrawWindow toan bo con lại ép vẽ.
  [Win32UnhideHelper]::SetWindowPos($handle, [IntPtr]::Zero, 0, 0, 0, 0, 0x0020) | Out-Null
  [Win32UnhideHelper]::RedrawWindow($handle, [IntPtr]::Zero, [IntPtr]::Zero, 0x0585) | Out-Null
  $processedCount++
}

if ($processedCount -eq 0) {
  $apps = Get-Process -Name 'chrome' -ErrorAction SilentlyContinue | Where-Object { $targetPids -contains $_.Id -and $_.MainWindowHandle -ne 0 }
  foreach ($app in $apps) {
    $handle = $app.MainWindowHandle
    $style = [Win32UnhideHelper]::GetWindowLong($handle, -20)
    $style = ($style -band -bnot 0x00000080) -bor 0x00040000
    [Win32UnhideHelper]::SetWindowLong($handle, -20, $style) | Out-Null
    [Win32UnhideHelper]::SetWindowPos($handle, [IntPtr]::Zero, 80, 80, 1200, 800, 0x0040) | Out-Null
    [Win32UnhideHelper]::ShowWindowAsync($handle, 9) | Out-Null
    [Win32UnhideHelper]::SetForegroundWindow($handle) | Out-Null
    $processedCount++
  }
}

if ($processedCount -eq 0 -and $profile) {
  Start-Process -FilePath '${escapedChromeExecutable}' -ArgumentList @("--user-data-dir=$profile", '--new-window', 'https://www.facebook.com/messages')
  $processedCount++
}
if ($processedCount -eq 0) {
  [Console]::Error.WriteLine("NO_WINDOW_FOUND")
  exit 1
}`;

        const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
        const result = await new Promise((resolve) => {
          execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], (err, stdout, stderr) => {
            if (err) {
              const errorMsg = String(stderr || err.message || 'NO_WINDOW_FOUND').trim();
              console.error('[ProcessManager] Lỗi đưa cửa sổ Chrome lên foreground:', errorMsg);
              resolve({ success: false, error: errorMsg });
            } else {
              resolve({ success: true });
            }
          });
        });
        if (result?.success && this.displayOpTokens.get(accId) === opToken) {
          currentProc.displayMode = 'VISIBLE';
        }
        return result;
      } else {
        console.log(`[ProcessManager] (Linux/macOS) Vui lòng kiểm tra cửa sổ Chrome PID ${pid || 'unknown'}`);
        if (this.displayOpTokens.get(accId) === opToken) {
          currentProc.displayMode = 'VISIBLE';
        }
        return { success: true };
      }
    });
  }

  // Dừng tiến trình Chrome Portable
  stopAccountProcess(accountId) {
    const accId = String(accountId);
    this.cancelScheduledHides(accId);
    if (this.displayOpTokens) {
      const nextToken = (this.displayOpTokens.get(accId) || 0) + 1;
      this.displayOpTokens.set(accId, nextToken);
    }
    if (this.displayOpQueues) {
      this.displayOpQueues.delete(accId);
    }
    const procInfo = this.processes.get(accId);
    if (!procInfo?.pid) return false;

    for (const [key, entry] of this.processes) {
      if (entry?.pid === procInfo.pid) this.processes.delete(key);
    }
    try {
      if (process.platform === 'win32') {
        // Đóng nhẹ nhàng (WM_CLOSE) để taskbar gỡ nút sạch sẽ; taskkill /F
        // chỉ dành cho Chrome bị treo sau graceMs (tạo nút taskbar "ma").
        const stillAlive = closeChromePidsGracefullySync([procInfo.pid], 3000);
        for (const pid of stillAlive) {
          const result = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            encoding: 'utf8'
          });
          if (result.error) throw result.error;
          if (result.status !== 0 && result.status !== 128) {
            throw new Error(String(result.stderr || result.stdout || `taskkill exit ${result.status}`).trim());
          }
        }
      } else {
        try { process.kill(-procInfo.pid, 'SIGTERM'); }
        catch (_) { procInfo.process?.kill('SIGTERM'); }
      }
      console.log(`[ProcessManager] Đã dừng toàn bộ Chrome process tree account ${accId} (PID ${procInfo.pid}).`);
      return true;
    } catch (err) {
      console.error(`[ProcessManager] Lỗi dừng process tree ${accId}:`, err.message);
      return false;
    }
  }

  // Phiên bản bất đồng bộ cho Rotation Pool: đóng Chrome không làm đứng Node.js event loop
  async stopAccountProcessAsync(accountId) {
    const accId = String(accountId);
    this.cancelScheduledHides(accId);
    if (this.displayOpTokens) {
      const nextToken = (this.displayOpTokens.get(accId) || 0) + 1;
      this.displayOpTokens.set(accId, nextToken);
    }
    if (this.displayOpQueues) {
      this.displayOpQueues.delete(accId);
    }
    const procInfo = this.processes.get(accId);
    if (!procInfo?.pid) return false;

    for (const [key, entry] of this.processes) {
      if (entry?.pid === procInfo.pid) this.processes.delete(key);
    }
    try {
      if (process.platform === 'win32') {
        const stillAlive = await closeChromePidsGracefullyAsync([procInfo.pid], 3000);
        for (const pid of stillAlive) {
          await new Promise((resolve) => {
            execFile('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
          });
        }
      } else {
        try { process.kill(-procInfo.pid, 'SIGTERM'); }
        catch (_) { procInfo.process?.kill('SIGTERM'); }
      }
      console.log(`[ProcessManager] Đã dừng toàn bộ Chrome process tree (async) account ${accId} (PID ${procInfo.pid}).`);
      return true;
    } catch (err) {
      console.error(`[ProcessManager] Lỗi dừng (async) process tree ${accId}:`, err.message);
      return false;
    }
  }

  isProcessAlive(pid) {
    if (!pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (_) {
      return false;
    }
  }

  getStatus(accountId) {
    const procInfo = this.processes.get(accountId);
    if (!procInfo) return 'STOPPED';
    if (procInfo.pid && !this.isProcessAlive(procInfo.pid)) {
      this.processes.delete(accountId);
      return 'STOPPED';
    }
    return procInfo.status || 'STOPPED';
  }

  // Browser CDP đang gắn với process/pending key (dùng cho automation nhập cookie).
  getAttachedBrowser(key) {
    const entry = this.processes.get(String(key));
    if (!entry) return null;
    if (entry.pid && !this.isProcessAlive(entry.pid)) {
      this.processes.delete(String(key));
      return null;
    }
    return entry.browser && entry.browser.connected ? entry.browser : null;
  }

  // Đóng mọi Chrome pending_* còn treo (phiên nhập chưa promote thành account) —
  // gọi khi watchdog huỷ đợt nhập để không dồn window "ma".
  stopPendingProcesses() {
    const pendingKeys = [...this.processes.keys()].filter((key) => String(key).startsWith('pending_'));
    for (const key of pendingKeys) {
      try { this.stopAccountProcess(key); } catch (err) {
        console.warn(`[ProcessManager] Không dừng được pending process ${key}:`, err.message);
      }
    }
    return pendingKeys.length;
  }

  minimizeAccountForSync(accountId) {
    const procInfo = this.processes.get(accountId);
    if (!procInfo?.pid) return false;
    if (!this.isProcessAlive(procInfo.pid)) {
      this.processes.delete(accountId);
      return false;
    }
    if (procInfo.displayMode === 'BACKGROUND') {
      return true;
    }
    this.cancelScheduledHides(accountId);
    procInfo.displayMode = 'SYNC_MINIMIZED';
    hideChromeWindowFromScreen(procInfo.pid, procInfo.profileDir);
    console.log(`[ProcessManager] Chrome account ${accountId} ẩn chạy ngầm trong cửa sổ đồng bộ hai phút.`);
    return true;
  }

  getDisplayMode(accountId) {
    const procInfo = this.processes.get(accountId);
    if (!procInfo) return 'STOPPED';
    if (procInfo.pid && !this.isProcessAlive(procInfo.pid)) {
      this.processes.delete(accountId);
      return 'STOPPED';
    }
    return procInfo.displayMode || 'STOPPED';
  }

  stopAllAccountProcesses({ graceMs = 1500 } = {}) {
    this.isShuttingDownAll = true;
    const accountIds = [...new Set(this.processes.keys())];
    const targetPids = new Set();
    for (const accountId of accountIds) {
      this.cancelScheduledHides(String(accountId));
      const procInfo = this.processes.get(accountId);
      if (procInfo?.pid) targetPids.add(Number(procInfo.pid));
    }
    this.processes.clear();
    if (this.displayOpQueues) this.displayOpQueues.clear();

    const pidList = [...targetPids].filter((p) => Number.isInteger(p) && p > 0);
    const profilesRoot = path.resolve(APP_DATA_ROOT, 'profiles');

    if (process.platform === 'win32') {
      const escapePs = (value) => String(value).replace(/'/g, "''");
      const boundedGraceMs = Math.max(400, Math.min(3000, Number(graceMs) || 1500));
      const psScript = `
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class BatchGraceClose {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint f, uint t, out IntPtr r);
}' -ErrorAction SilentlyContinue
$profilesRoot = [IO.Path]::GetFullPath('${escapePs(profilesRoot)}').TrimEnd('\\') + '\\'
$rawTargets = @(${pidList.join(',')})
$targets = New-Object 'System.Collections.Generic.HashSet[uint32]'
foreach ($p in $rawTargets) {
  if ($p -gt 0 -and (Get-Process -Id $p -ErrorAction SilentlyContinue)) { [void]$targets.Add([uint32]$p) }
}
$managedChromes = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
  $_.CommandLine -and $_.CommandLine -match '--user-data-dir=' -and $_.CommandLine -notmatch '--type='
}
foreach ($proc in $managedChromes) {
  $match = [regex]::Match($proc.CommandLine, '--user-data-dir=(?:"([^"]+)"|([^ ]+))')
  if (-not $match.Success) { continue }
  $rawProfile = if ($match.Groups[1].Success) { $match.Groups[1].Value } else { $match.Groups[2].Value }
  try {
    $profile = [IO.Path]::GetFullPath($rawProfile).TrimEnd('\\')
    $profileWithSlash = $profile + '\\'
    if ($profileWithSlash.StartsWith($profilesRoot, [StringComparison]::OrdinalIgnoreCase) -and -not $profileWithSlash.Equals($profilesRoot, [StringComparison]::OrdinalIgnoreCase)) {
      [void]$targets.Add([uint32]$proc.ProcessId)
    }
  } catch {}
}
if ($targets.Count -gt 0) {
  $cb = [BatchGraceClose+EnumProc]{
    param($h, $l)
    $procId = [uint32]0
    [void][BatchGraceClose]::GetWindowThreadProcessId($h, [ref]$procId)
    if ($targets.Contains($procId) -and [BatchGraceClose]::IsWindowVisible($h)) {
      $res = [IntPtr]::Zero
      [void][BatchGraceClose]::SendMessageTimeout($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero, 0x000A, 500, [ref]$res)
    }
    return $true
  }
  [void][BatchGraceClose]::EnumWindows($cb, [IntPtr]::Zero)
  $deadline = [DateTime]::UtcNow.AddMilliseconds(${boundedGraceMs})
  while ([DateTime]::UtcNow -lt $deadline) {
    $anyAlive = $false
    foreach ($p in $targets) {
      if (Get-Process -Id $p -ErrorAction SilentlyContinue) { $anyAlive = $true; break }
    }
    if (-not $anyAlive) { break }
    Start-Sleep -Milliseconds 150
  }
  foreach ($p in $targets) {
    if (Get-Process -Id $p -ErrorAction SilentlyContinue) {
      & taskkill.exe /PID $p /T /F 2>$null | Out-Null
    }
  }
}
Write-Output $targets.Count`;
      const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
      return new Promise((resolve) => {
        let settled = false;
        let stdout = '';
        const finish = (fallbackErr) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (fallbackErr && pidList.length) {
            for (const pid of pidList) {
              try { spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }); } catch (__) {}
            }
          }
          const closedCount = Number.parseInt(String(stdout || '').trim().split(/\r?\n/).pop() || '', 10);
          const total = Number.isFinite(closedCount) ? closedCount : pidList.length;
          console.log(`[ProcessManager] Completed fast batch shutdown for ${total} managed Chrome process tree(s).`);
          resolve(total);
        };
        const timer = setTimeout(() => finish(null), 4500);
        if (typeof timer.unref === 'function') timer.unref();
        try {
          // Dùng detached + unref để vừa tương thích bản mới (await đóng sạch 100% trước CRM_SHUTDOWN_DONE)
          // vừa tương thích máy cũ chỉ tải Hot-Update ZIP (worker thoát sau 60ms nhưng PS vẫn chạy nốt 1.5-2s đóng sạch Chrome).
          const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
            detached: true,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore'],
          });
          child.stdout?.on('data', (chunk) => { stdout += String(chunk || ''); });
          child.once('error', (err) => finish(err));
          child.once('close', () => finish(null));
          child.unref();
        } catch (spawnErr) {
          finish(spawnErr);
        }
      });
    }

    for (const pid of pidList) {
      try { process.kill(-pid, 'SIGTERM'); } catch (_) {
        try { process.kill(pid, 'SIGTERM'); } catch (__) {}
      }
    }
    console.log(`[ProcessManager] Triggered fast batch shutdown for ${pidList.length} managed Chrome process tree(s).`);
    return Promise.resolve(pidList.length);
  }

  stopOrphanedManagedChromeProfilesAsync(allowedProfileDirs = []) {
    if (process.platform !== 'win32') return Promise.resolve(0);
    const profilesRoot = path.resolve(APP_DATA_ROOT, 'profiles');
    const allowed = allowedProfileDirs
      .filter(Boolean)
      .map((profileDir) => path.resolve(profileDir));
    const escapePs = (value) => String(value).replace(/'/g, "''");
    const allowedLiteral = allowed.map((profileDir) => `'${escapePs(profileDir)}'`).join(',');
    const psScript = `
$profilesRoot = [IO.Path]::GetFullPath('${escapePs(profilesRoot)}').TrimEnd('\\') + '\\'
$allowed = @(${allowedLiteral}) | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\\') }
$roots = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
  $_.CommandLine -and $_.CommandLine -match '--user-data-dir=' -and $_.CommandLine -notmatch '--type='
}
foreach ($proc in $roots) {
  $match = [regex]::Match($proc.CommandLine, '--user-data-dir=(?:"([^"]+)"|([^ ]+))')
  if (-not $match.Success) { continue }
  $rawProfile = if ($match.Groups[1].Success) { $match.Groups[1].Value } else { $match.Groups[2].Value }
  try {
    $profile = [IO.Path]::GetFullPath($rawProfile).TrimEnd('\\')
    $profileWithSlash = $profile + '\\'
    $insideManagedRoot = $profileWithSlash.StartsWith($profilesRoot, [StringComparison]::OrdinalIgnoreCase) -and -not $profileWithSlash.Equals($profilesRoot, [StringComparison]::OrdinalIgnoreCase)
    $isAllowed = $allowed | Where-Object { $_.Equals($profile, [StringComparison]::OrdinalIgnoreCase) }
    if ($insideManagedRoot -and -not $isAllowed) {
      & taskkill.exe /PID $proc.ProcessId /T /F 2>$null | Out-Null
      Write-Output $proc.ProcessId
    }
  } catch {}
}`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    return new Promise((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
        windowsHide: true,
        timeout: 20000,
      }, (_err, stdout) => {
        const orphanPids = String(stdout || '')
          .split(/\r?\n/)
          .map((line) => Number.parseInt(line.trim(), 10))
          .filter((p) => Number.isInteger(p) && p > 0);
        if (orphanPids.length) {
          console.log(`[ProcessManager] Stopped ${orphanPids.length} orphaned managed Chrome profile(s) asynchronously.`);
        }
        resolve(orphanPids.length);
      });
    });
  }

  stopOrphanedManagedChromeProfiles(allowedProfileDirs = []) {
    if (process.platform !== 'win32') return 0;
    const profilesRoot = path.resolve(APP_DATA_ROOT, 'profiles');
    const allowed = allowedProfileDirs
      .filter(Boolean)
      .map((profileDir) => path.resolve(profileDir));
    const escapePs = (value) => String(value).replace(/'/g, "''");
    const allowedLiteral = allowed.map((profileDir) => `'${escapePs(profileDir)}'`).join(',');
    const chromeExecutable = this.getInteractiveSetupChromeExecutable();
    const psScript = `
$profilesRoot = [IO.Path]::GetFullPath('${escapePs(profilesRoot)}').TrimEnd('\\') + '\\'
$managedChrome = [IO.Path]::GetFullPath('${escapePs(chromeExecutable)}')
$allowed = @(${allowedLiteral}) | ForEach-Object { [IO.Path]::GetFullPath($_).TrimEnd('\\') }
$roots = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" -ErrorAction SilentlyContinue | Where-Object {
  $_.ExecutablePath -and [IO.Path]::GetFullPath($_.ExecutablePath) -eq $managedChrome -and $_.CommandLine -match '--user-data-dir='
}
foreach ($proc in $roots) {
  $match = [regex]::Match($proc.CommandLine, '--user-data-dir=(?:"([^"]+)"|([^ ]+))')
  if (-not $match.Success) { continue }
  $rawProfile = if ($match.Groups[1].Success) { $match.Groups[1].Value } else { $match.Groups[2].Value }
  $profile = [IO.Path]::GetFullPath($rawProfile).TrimEnd('\\')
  $insideManagedRoot = ($profile + '\\').StartsWith($profilesRoot, [StringComparison]::OrdinalIgnoreCase)
  $isAllowed = $allowed | Where-Object { $_.Equals($profile, [StringComparison]::OrdinalIgnoreCase) }
  if ($insideManagedRoot -and -not $isAllowed) {
    Write-Output $proc.ProcessId
  }
}`;
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 20000
    });
    const orphanPids = String(result.stdout || '')
      .split(/\r?\n/)
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((p) => Number.isInteger(p) && p > 0);
    const stillAlive = closeChromePidsGracefullySync(orphanPids, 3000);
    for (const pid of stillAlive) {
      spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, encoding: 'utf8' });
    }
    const stopped = orphanPids.length;
    if (result.error) console.warn('[ProcessManager] Could not clean orphaned managed Chrome profiles:', result.error.message);
    if (stopped) console.log(`[ProcessManager] Stopped ${stopped} orphaned managed Chrome profile(s).`);
    return stopped;
  }

  promotePendingProcess(pendingKey, accountId) {
    const pending = this.processes.get(pendingKey);
    if (!pending) return false;

    const existing = this.processes.get(accountId);
    if (existing?.pid && existing.pid !== pending.pid) {
      this.stopAccountProcess(accountId);
    }

    for (const [key, entry] of this.processes) {
      if (entry?.pid === pending.pid) this.processes.delete(key);
    }
    pending.launchedByThisRun = true;
    if (!pending.displayMode) pending.displayMode = 'VISIBLE';
    this.processes.set(accountId, pending);
    return true;
  }

  resolveAccountProfileDir(storedProfileDir, accountId) {
    return resolveAccountProfileDir(storedProfileDir, accountId); } isAccountRunning(accountId) { return this.getStatus(accountId) === 'RUNNING';
  }

  hasValidFacebookProfile(profileDir) {
    if (!profileDir || typeof profileDir !== 'string') return false;
    try {
      if (!fs.existsSync(profileDir)) return false;
      const cookieCandidates = [
        path.join(profileDir, 'Default', 'Network', 'Cookies'),
        path.join(profileDir, 'Default', 'Cookies')
      ];
      return cookieCandidates.some((cookiePath) => {
        try {
          const stat = fs.statSync(cookiePath);
          return stat.isFile() && stat.size > 0;
        } catch (_) {
          return false;
        }
      });
    } catch (_) {
      return false;
    }
  }
}

function extractUserDataDirFromCommandLine(commandLine) {
  if (!commandLine || typeof commandLine !== 'string') return '';
  const match = commandLine.match(/--user-data-dir=(?:"([^"]+)"|([^\s]+))/i);
  if (!match) return '';
  return String(match[1] || match[2] || '').trim();
}

function isProfilePathInsideManagedRoot(profilePath, profilesRoot) {
  if (!profilePath || !profilesRoot) return false;
  try {
    const normalizedRoot = path.win32.resolve(String(profilesRoot)).replace(/[\\/]+$/, '').toLowerCase() + '\\';
    const normalizedProfile = path.win32.resolve(String(profilePath)).replace(/[\\/]+$/, '').toLowerCase();
    if (!normalizedProfile) return false;
    const withSlash = normalizedProfile + '\\';
    return withSlash.startsWith(normalizedRoot) && withSlash !== normalizedRoot;
  } catch (_) {
    return false;
  }
}

module.exports = new ProcessManager();
module.exports.ProcessManager = ProcessManager;
module.exports.closeChromePidsGracefullySync = closeChromePidsGracefullySync;
module.exports.resolveAccountProfileDir = resolveAccountProfileDir;
module.exports.extractUserDataDirFromCommandLine = extractUserDataDirFromCommandLine;
module.exports.isProfilePathInsideManagedRoot = isProfilePathInsideManagedRoot;
