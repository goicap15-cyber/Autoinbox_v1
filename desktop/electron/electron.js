const { app, BrowserWindow, dialog, ipcMain, session, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { fork } = require('child_process');
const Module = require('module');
const { createDesktopNotificationManager } = require('./notificationManager');

// Cho phép gói hot-update nằm ngoài app.asar nạp trực tiếp node_modules bên trong app.asar
// Tương thích cả vị trí mới (desktop/electron/electron.js) lẫn gói cũ (src/electron.js)
const appRoot = fs.existsSync(path.join(__dirname, '../package.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '../..');
const asarNodeModules = path.join(appRoot, 'node_modules');
const origNodeModulePaths = Module._nodeModulePaths;
Module._nodeModulePaths = function (from) {
  const paths = origNodeModulePaths.call(this, from);
  if (!paths.includes(asarNodeModules)) paths.push(asarNodeModules);
  return paths;
};

const instanceToken = crypto.randomUUID();
process.env.CRM_INSTANCE_TOKEN = instanceToken;
// Hybrid single-instance guard: lock chặn mở app lần 2 (máy khách bấm icon
// nhiều lần → EADDRINUSE :5050 vòng lặp 2026-10-09), nhưng sau khi kill cứng
// mutex cũ có thể sống sót chặn oan bản mới (lý do code cũ bỏ lock). Nên khi
// không lấy được lock thì probe cổng 5050: còn instance sống thì thoát im
// lặng (bản đầu nhận 'second-instance' và focus window), port trống thì coi
// mutex là rác và chạy tiếp - port binding vẫn là chủ quyền cuối cùng.
const hasSingleInstanceLock = app.requestSingleInstanceLock();

let mainWindow = null;
let tray = null;
let isQuitting = false;
let cleanupFinished = false;
let trayHintShown = false;
let backendRuntime = null;
let backendChild = null;
let cleanupStarted = false;
let startupError = null;
let backendReady = false;
let openExternalWarned = false;
let notificationManager = null;

function isBackendPortBusy(port, timeoutMs = 600) {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = new net.Socket();
      const done = (busy) => {
        socket.removeAllListeners();
        socket.destroy();
        if (busy || Date.now() - startedAt >= timeoutMs) resolve(busy);
        else setTimeout(attempt, 180);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(500, () => done(false));
      socket.connect(port, '127.0.0.1');
    };
    attempt();
  });
}

function appendDesktopLog(message) {
  try {
    const logDir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(
      path.join(logDir, 'desktop.log'),
      `${new Date().toISOString()} ${message}\n`,
      'utf8'
    );
  } catch (_) { /* Logging must never prevent the app from starting. */ }
}

function waitForBackend(url, expectedInstanceToken, timeoutMs = 45000) {
  if (startupError) return Promise.reject(startupError);
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const probe = () => {
      const request = http.get(url, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          try {
            const health = JSON.parse(body);
            if (response.statusCode === 200 && health.instance_token === expectedInstanceToken) return resolve();
          } catch (_) {}
          retry();
        });
      });
      request.setTimeout(1500, () => request.destroy());
      request.on('error', retry);
    };
    const retry = () => {
      if (Date.now() - startedAt >= timeoutMs) {
        reject(startupError || new Error(`Backend did not become ready within ${timeoutMs}ms`));
        return;
      }
      setTimeout(probe, 80);
    };
    probe();
  });
}

const SPLASH_DATA_URL = 'data:text/html;charset=utf-8,' + encodeURIComponent(`<!DOCTYPE html>
<html lang="vi"><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#0f172a;color:#e2e8f0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;align-items:center;justify-content:center;user-select:none}
.box{display:flex;flex-direction:column;align-items:center;gap:14px}
.logo{width:52px;height:52px;border-radius:14px;background:linear-gradient(135deg,#2563eb,#3b82f6);display:flex;align-items:center;justify-content:center;font-weight:800;font-size:20px;color:#fff;box-shadow:0 10px 28px rgba(37,99,235,.35)}
.spin{width:22px;height:22px;border:2.5px solid rgba(148,163,184,.25);border-top-color:#3b82f6;border-radius:50%;animation:s .7s linear infinite}
.txt{font-size:13px;color:#94a3b8;font-weight:500}
@keyframes s{to{transform:rotate(360deg)}}
</style></head><body><div class="box"><div class="logo">FB</div><div class="spin"></div><div class="txt">Đang mở EasyChat…</div></div></body></html>`);

function resolveTrayIcon() {
  const candidates = [
    path.join(appRoot, 'desktop', 'extension', 'icons', 'icon48.png'),
    path.join(appRoot, 'desktop', 'extension', 'icons', 'icon16.png'),
    process.resourcesPath ? path.join(process.resourcesPath, 'extension', 'icons', 'icon48.png') : '',
    path.join(appRoot, 'build', 'icon.ico'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const img = nativeImage.createFromPath(candidate);
        if (img && !img.isEmpty()) return img;
      }
    } catch (_) {}
  }
  return nativeImage.createEmpty();
}

function showMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }
  if (app.isReady() && !isQuitting) {
    createWindow();
  }
}

function destroySystemTray() {
  if (!tray) return;
  try {
    tray.destroy();
  } catch (_) {}
  tray = null;
}

function requestFullQuit() {
  isQuitting = true;
  app.quit();
}

function createSystemTray() {
  if (tray) return tray;
  try {
    tray = new Tray(resolveTrayIcon());
    tray.setToolTip('EasyChat CRM');
    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Mở EasyChat CRM',
        click: () => showMainWindow(),
      },
      {
        label: 'Thu nhỏ xuống khay hệ thống',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.hide();
          }
        },
      },
      { type: 'separator' },
      {
        label: 'Thoát hẳn ứng dụng (đóng toàn bộ Chrome)',
        click: () => requestFullQuit(),
      },
    ]);
    tray.setContextMenu(contextMenu);
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  } catch (err) {
    appendDesktopLog(`[tray] Không tạo được System Tray: ${err?.message || err}`);
    tray = null;
  }
  return tray;
}

function waitForBackendShutdown(timeoutMs = 5000) {
  const child = backendChild;
  if (!child || child.exitCode !== null || child.killed) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.removeListener('message', onMessage); } catch (_) {}
      try { child.removeListener('exit', onExit); } catch (_) {}
      resolve();
    };
    const onMessage = (msg) => {
      if (msg && msg.type === 'CRM_SHUTDOWN_DONE') {
        finish();
      }
    };
    const onExit = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    child.on('message', onMessage);
    child.once('exit', onExit);
    if (child.connected) {
      try {
        child.send({ type: 'CRM_SHUTDOWN' });
      } catch (_) {
        finish();
      }
    } else {
      finish();
    }
  });
}

function ensureInstantShellWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1000,
    minHeight: 650,
    title: 'EasyChat',
    backgroundColor: '#0f172a',
    autoHideMenuBar: true,
    show: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow.hide();
    if (!trayHintShown && tray && process.platform === 'win32' && typeof tray.displayBalloon === 'function') {
      trayHintShown = true;
      try {
        tray.displayBalloon({
          title: 'EasyChat đang chạy ngầm',
          content: 'EasyChat đang thu nhỏ ở khay hệ thống. Bấm chuột phải vào icon để Thoát hẳn.',
        });
      } catch (_) {}
    }
  });
  mainWindow.on('focus', () => {
    try { mainWindow.flashFrame(false); } catch (_) {}
  });
  mainWindow.loadURL(SPLASH_DATA_URL).catch(() => {});
  mainWindow.focus();
  return mainWindow;
}

async function createWindow() {
  ensureInstantShellWindow();

  // Set standard Chrome User-Agent for popup windows (Google OAuth GIS)
  mainWindow.webContents.session.webRequest.onBeforeSendHeaders((details, callback) => {
    details.requestHeaders['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    callback({ cancel: false, requestHeaders: details.requestHeaders });
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Mọi liên kết http/https (link Facebook share, Spotify...) mở bằng
    // trình duyệt hệ thống của người dùng - nơi họ đã đăng nhập Facebook,
    // cần cho các link share/v/... Yêu cầu 2026-09-18: link trong chat phải
    // bấm được. Chặn popup nội bộ trong cửa sổ CRM.
    if (/^https?:\/\//i.test(url)) {
      require('electron').shell.openExternal(url).catch((err) => {
        // shell.openExternal trả Promise - máy khách thiếu/hỏng default browser
        // (0x800401F5) không được thành unhandledRejection spam log.
        appendDesktopLog(`[openExternal] Không mở được ${url}: ${err?.message || err}`);
        if (!openExternalWarned) {
          openExternalWarned = true;
          dialog.showMessageBox({
            type: 'warning',
            title: 'Không mở được liên kết',
            message: 'Windows không tìm thấy trình duyệt để mở link này.',
            detail: 'Hãy cài Chrome/Edge và đặt làm trình duyệt mặc định (Cài đặt > Ứng dụng > Ứng dụng mặc định) rồi thử lại.'
          });
        }
      });
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.webContents.on('did-fail-load', (_event, code, description, validatedURL, isMainFrame) => {
    if (isMainFrame) appendDesktopLog(`[renderer] did-fail-load code=${code} url=${validatedURL} ${description}`);
  });

  try {
    await waitForBackend('http://127.0.0.1:5050/api/health', instanceToken);
    appendDesktopLog('[startup] Backend ready; loading CRM UI.');
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.once('dom-ready', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        }
      });
      await mainWindow.loadURL('http://127.0.0.1:5050?desktop=1');
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
    }
  } catch (err) {
    const message = err?.stack || err?.message || String(err);
    appendDesktopLog(`[startup] Failed: ${message}`);
    if (/EADDRINUSE/i.test(message)) {
      dialog.showErrorBox(
        'EasyChat đã đang chạy',
        'Đã có một cửa sổ CRM khác đang mở (cổng 5050 bận).\nHãy dùng cửa sổ đang chạy, hoặc đóng hẳn app (Task Manager → EasyChat) rồi mở lại.'
      );
    } else {
      dialog.showErrorBox(
        'Không thể khởi động EasyChat',
        `Backend không khởi động được.\n\n${err?.message || err}\n\nLog: ${path.join(app.getPath('userData'), 'logs', 'desktop.log')}`
      );
    }
    isQuitting = true;
    app.quit();
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// IPC: clear all session cookies then reload → proper logout in Electron
ipcMain.handle('crm-logout', async () => {
  try {
    const ses = session.defaultSession;
    await ses.clearStorageData({ storages: ['cookies'] });
  } catch (_) { /* ignore */ }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.reload();
  }
});

ipcMain.handle('crm:quit-app', () => {
  requestFullQuit();
  return { ok: true };
});

ipcMain.on('crm:notify-message', (_event, payload) => {
  notificationManager?.showMessagePopup(payload);
});

ipcMain.on('crm:set-unread-count', (_event, count) => {
  notificationManager?.updateUnreadBadge(count);
});

app.on('second-instance', () => {
  showMainWindow();
});

app.whenReady().then(async () => {
  const isRelaunchAfterUpdate = process.argv.includes('--relaunch-after-update');
  if (isRelaunchAfterUpdate) {
    // Chờ tiến trình cũ nhả hẳn cổng 5050 tối đa 6 giây sau khi cập nhật nóng
    const waitStart = Date.now();
    while (Date.now() - waitStart < 6000) {
      const stillBusy = await isBackendPortBusy(5050, 500);
      if (!stillBusy) break;
      await new Promise((r) => setTimeout(r, 300));
    }
  } else if (!hasSingleInstanceLock) {
    const portBusy = await isBackendPortBusy(5050);
    if (portBusy) {
      appendDesktopLog('[startup] CRM đã chạy sẵn (cổng 5050 bận) - thoát bản vừa mở.');
      isQuitting = true;
      app.quit();
      return;
    }
    appendDesktopLog('[startup] Lock singleton bị giữ bởi tiến trình đã chết - cổng 5050 trống, chạy tiếp.');
  }
  app.userAgentFallback = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 FB-CRM-Desktop';
  appendDesktopLog(`[startup] app=${app.getVersion()} packaged=${app.isPackaged} resources=${process.resourcesPath}`);
  // Hiện ngay cửa sổ giao diện khởi động (<0.3s) trước khi nạp module backend nặng
  ensureInstantShellWindow();
  createSystemTray();
  if (!notificationManager) {
    notificationManager = createDesktopNotificationManager({
      getMainWindow: () => mainWindow,
      getTray: () => tray,
      showMainWindow,
    });
  }
  await new Promise((r) => setTimeout(r, 10));
  // Start Backend Express/WebSocket Server (ưu tiên bản hot-update nếu đã tải về)
  try {
    const hotUpdateDir = process.resourcesPath ? path.join(process.resourcesPath, 'hot-update') : '';
    const hotUpdateServer = hotUpdateDir ? path.join(hotUpdateDir, 'dist', 'server', 'index.js') : '';
    const releaseBuildServer = path.join(appRoot, 'release', 'desktop', 'build', 'server', 'index.js');
    const asarDistServer = path.join(appRoot, 'dist', 'server', 'index.js');
    const distServer = fs.existsSync(asarDistServer) ? asarDistServer : releaseBuildServer;
    const desktopBackendIndex = path.join(appRoot, 'desktop', 'backend', 'index.js');
    const legacySrcServer = path.join(appRoot, 'src', 'server', 'index.js');
    const srcServer = fs.existsSync(desktopBackendIndex) ? desktopBackendIndex : legacySrcServer;

    let useHotUpdate = Boolean(hotUpdateServer && fs.existsSync(hotUpdateServer));
    if (useHotUpdate) {
      try {
        const verFile = path.join(hotUpdateDir, 'version.json');
        if (fs.existsSync(verFile)) {
          const hotVer = String(JSON.parse(fs.readFileSync(verFile, 'utf8'))?.version || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
          const appVer = String(app.getVersion() || '0.0.0').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
          for (let i = 0; i < 3; i++) {
            if ((hotVer[i] || 0) > (appVer[i] || 0)) break;
            if ((hotVer[i] || 0) < (appVer[i] || 0)) {
              useHotUpdate = false;
              appendDesktopLog(`[startup] Removing outdated hot-update (${hotVer.join('.')} < ${appVer.join('.')})`);
              try { fs.rmSync(hotUpdateDir, { recursive: true, force: true }); } catch (_) {}
              break;
            }
          }
        }
      } catch (_) {}
    }

    let targetServerEntry = '';
    if (useHotUpdate) {
      console.log('[Electron] Spawning isolated hot-updated server from resources/hot-update/dist/server/index.js');
      appendDesktopLog(`[startup] Spawning hot-update server: ${hotUpdateServer}`);
      targetServerEntry = hotUpdateServer;
    } else if (fs.existsSync(distServer)) {
      console.log('[Electron] Spawning isolated compiled server from dist/server/index.js');
      targetServerEntry = distServer;
    } else if (fs.existsSync(srcServer)) {
      console.log('[Electron] Spawning isolated server from desktop/backend/index.js');
      targetServerEntry = srcServer;
    }

    if (targetServerEntry) {
      const workerBootstrap = path.join(__dirname, 'backendWorkerBootstrap.js');
      const dataRoot = app.isPackaged
        ? path.join(app.getPath('userData'), 'data')
        : path.join(appRoot, 'data');
      await new Promise((resolveStart) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolveStart();
        };
        const child = fork(workerBootstrap, [], {
          env: {
            ...process.env,
            CRM_INSTANCE_TOKEN: instanceToken,
            CRM_BACKEND_ENTRY: targetServerEntry,
            CRM_DATA_ROOT: dataRoot,
            CRM_RESOURCES_PATH: process.resourcesPath || '',
            CRM_IS_PACKAGED: app.isPackaged ? '1' : '0',
          },
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          windowsHide: true,
        });
        backendChild = child;
        child.stdout?.on('data', (chunk) => {
          try { process.stdout.write(chunk); } catch (_) {}
        });
        child.stderr?.on('data', (chunk) => {
          const text = String(chunk || '');
          try { process.stderr.write(chunk); } catch (_) {}
          if (!backendReady && /EADDRINUSE|Error:/i.test(text)) {
            appendDesktopLog(`[backend-stderr] ${text.trim().slice(0, 500)}`);
          }
        });
        child.on('message', (msg) => {
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'CRM_BACKEND_READY') {
            backendReady = true;
            finish();
          } else if (msg.type === 'CRM_BACKEND_ERROR') {
            startupError = new Error(String(msg.error || 'Backend worker failed to start'));
            appendDesktopLog(`[backend-worker] ${startupError.message}`);
            finish();
          } else if (msg.type === 'CRM_RELAUNCH_AFTER_UPDATE') {
            isQuitting = true;
            cleanupStarted = true;
            destroySystemTray();
            try { app.releaseSingleInstanceLock(); } catch (_) {}
            waitForBackendShutdown(3000).finally(() => {
              cleanupFinished = true;
              const relaunchArgs = process.argv.slice(1).filter((a) => a !== '--relaunch-after-update');
              relaunchArgs.push('--relaunch-after-update');
              app.relaunch({ args: relaunchArgs });
              app.exit(0);
            });
          }
        });
        child.once('exit', (code) => {
          if (!backendReady && code !== 0 && !startupError) {
            startupError = new Error(`Backend worker exited early with code ${code}`);
          }
          finish();
        });
        // Không chặn mở luồng waitForBackend quá 1.2s — waitForBackend sẽ tiếp tục probe /api/health
        setTimeout(finish, 1200);
      });
    }
  } catch (err) {
    startupError = err;
    appendDesktopLog(`[backend] ${err?.stack || err?.message || err}`);
    console.error('[Electron] Error starting backend server:', err.message);
  }

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

process.on('uncaughtException', (err) => {
  startupError = err;
  appendDesktopLog(`[uncaughtException] ${err?.stack || err}`);
});

process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? (reason.stack || reason) : String(reason);
  appendDesktopLog(`[unhandledRejection] ${detail}`);
  // Chỉ gán khi backend chưa ready - rejection runtime muộn (vd openExternal
  // fail) không được poison waitForBackend làm chết app oan giữa chừng.
  if (!backendReady) startupError = reason instanceof Error ? reason : new Error(String(reason));
});

app.on('window-all-closed', () => {
  if (isQuitting && process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', (event) => {
  isQuitting = true;
  if (cleanupFinished) return;
  event.preventDefault();
  if (cleanupStarted) return;
  cleanupStarted = true;
  notificationManager?.destroy();
  destroySystemTray();
  try {
    app.releaseSingleInstanceLock();
  } catch (_) {}
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.hide(); } catch (_) {}
  }
  (async () => {
    try {
      await waitForBackendShutdown(5000);
    } catch (err) {
      appendDesktopLog(`[shutdown] Error waiting for backend shutdown: ${err?.message || err}`);
    }
    try {
      backendRuntime?.server?.close?.();
    } catch (_) {}
    try {
      await Promise.resolve(backendRuntime?.stopManagedProcesses?.());
    } catch (err) {
      console.error('[Electron] Error stopping managed Chrome processes:', err?.message || err);
    }
    cleanupFinished = true;
    app.exit(0);
  })();
});
