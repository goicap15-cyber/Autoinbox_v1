const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  extractUserDataDirFromCommandLine,
  isProfilePathInsideManagedRoot,
} = require('../../backend/services/ProcessManager');

const ROOT = path.resolve(__dirname, '../../..');

test('extractUserDataDirFromCommandLine parses quoted and unquoted --user-data-dir arguments', () => {
  const quoted = '"C:\\Program Files\\Google\\Chrome\\chrome.exe" --user-data-dir="C:\\Users\\ADMIN\\AppData\\Roaming\\FB Messenger CRM\\data\\profiles\\acc_1" --no-first-run';
  assert.equal(
    extractUserDataDirFromCommandLine(quoted),
    'C:\\Users\\ADMIN\\AppData\\Roaming\\FB Messenger CRM\\data\\profiles\\acc_1'
  );

  const unquoted = 'chrome.exe --user-data-dir=C:\\crm\\data\\profiles\\acc_2 --lang=vi';
  assert.equal(
    extractUserDataDirFromCommandLine(unquoted),
    'C:\\crm\\data\\profiles\\acc_2'
  );

  assert.equal(extractUserDataDirFromCommandLine('chrome.exe --headless'), '');
});

test('isProfilePathInsideManagedRoot strictly matches CRM data/profiles and NEVER matches personal Chrome', () => {
  const managedRoot = 'C:\\Users\\ADMIN\\AppData\\Roaming\\FB Messenger CRM\\data\\profiles';

  // Must match managed CRM profiles
  assert.equal(
    isProfilePathInsideManagedRoot('C:\\Users\\ADMIN\\AppData\\Roaming\\FB Messenger CRM\\data\\profiles\\account_10001', managedRoot),
    true
  );
  assert.equal(
    isProfilePathInsideManagedRoot('c:/users/admin/appdata/roaming/fb messenger crm/data/profiles/pending_abc/', managedRoot),
    true
  );

  // Must NEVER match user personal Chrome
  assert.equal(
    isProfilePathInsideManagedRoot('C:\\Users\\ADMIN\\AppData\\Local\\Google\\Chrome\\User Data', managedRoot),
    false
  );
  assert.equal(
    isProfilePathInsideManagedRoot('C:\\Users\\ADMIN\\AppData\\Local\\Google\\Chrome\\User Data\\Default', managedRoot),
    false
  );

  // Must NEVER match sibling prefix, root itself, or path traversal
  assert.equal(
    isProfilePathInsideManagedRoot('C:\\Users\\ADMIN\\AppData\\Roaming\\FB Messenger CRM\\data\\profiles_backup\\account_1', managedRoot),
    false
  );
  assert.equal(
    isProfilePathInsideManagedRoot(managedRoot, managedRoot),
    false
  );
  assert.equal(
    isProfilePathInsideManagedRoot('C:\\Users\\ADMIN\\AppData\\Roaming\\FB Messenger CRM\\data\\profiles\\..\\..\\other', managedRoot),
    false
  );
});

test('electron.js implements System Tray, minimize-to-tray on X, and clean before-quit waiting for CRM_SHUTDOWN_DONE', () => {
  const src = fs.readFileSync(path.join(ROOT, 'desktop', 'electron', 'electron.js'), 'utf8');

  assert.match(src, /Tray,\s*Menu,\s*nativeImage/);
  assert.match(src, /function createSystemTray\(\)/);
  assert.match(src, /mainWindow\.on\('close',\s*\(event\)\s*=>/);
  assert.match(src, /if\s*\(isQuitting\)\s*return;\s*[\r\n]+\s*event\.preventDefault\(\);\s*[\r\n]+\s*mainWindow\.hide\(\);/);
  assert.match(src, /ipcMain\.handle\('crm:quit-app'/);
  assert.match(src, /app\.on\('second-instance',\s*\(\)\s*=>\s*\{\s*showMainWindow\(\);/s);
  assert.match(src, /app\.on\('before-quit',\s*\(event\)\s*=>/);
  assert.match(src, /event\.preventDefault\(\)/);
  assert.match(src, /waitForBackendShutdown\(5000\)/);
  assert.match(src, /msg\.type === 'CRM_SHUTDOWN_DONE'/);
  assert.match(src, /destroySystemTray\(\)/);
  assert.match(src, /app\.exit\(0\)/);
});

test('backendWorkerBootstrap.js awaits stopManagedProcesses and sends CRM_SHUTDOWN_DONE', () => {
  const src = fs.readFileSync(path.join(ROOT, 'desktop', 'electron', 'backendWorkerBootstrap.js'), 'utf8');

  assert.match(src, /async function shutdownCleanly\(\)/);
  assert.match(src, /await Promise\.resolve\(backendRuntime\?\.stopManagedProcesses\?\.\(\)\)/);
  assert.match(src, /process\.send\(\{\s*type:\s*'CRM_SHUTDOWN_DONE'\s*\}\)/);
});

test('preload.js and AppSidebar.jsx wire Electron-only quitApp button safely', () => {
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'electron', 'preload.js'), 'utf8');
  assert.match(preloadSrc, /quitApp:\s*\(\)\s*=>\s*ipcRenderer\.invoke\('crm:quit-app'\)/);

  const sidebarSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'frontend', 'components', 'AppSidebar.jsx'), 'utf8');
  assert.match(sidebarSrc, /window\.electronAPI\?\.quitApp === 'function'/);
  assert.match(sidebarSrc, /Thoát hẳn app/);
});

test('ProcessManager batch shutdown stays detached for Hot-Update compatibility and startup orphan cleanup runs unconditionally', () => {
  const pmSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'backend', 'services', 'ProcessManager.js'), 'utf8');
  assert.match(pmSrc, /detached:\s*true,\s*[\r\n]+\s*windowsHide:\s*true/);
  assert.match(pmSrc, /child\.once\('close'/);
  assert.match(pmSrc, /child\.unref\(\)/);

  const wiringSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'backend', 'bootstrap', 'workerAndSyncWiring.js'), 'utf8');
  const orphanIdx = wiringSrc.indexOf('stopOrphanedManagedChromeProfilesAsync');
  const autoReconnectIdx = wiringSrc.indexOf("FB_CRM_AUTO_RECONNECT_ON_START === '1'");
  assert.ok(orphanIdx > 0 && autoReconnectIdx > 0 && orphanIdx < autoReconnectIdx, 'Orphan cleanup must run outside FB_CRM_AUTO_RECONNECT_ON_START');
});

test('2026-12-16: Zalo-style desktop popup and Windows taskbar unread badge are wired end-to-end', () => {
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'electron', 'preload.js'), 'utf8');
  assert.match(preloadSrc, /notifyIncomingMessage:\s*\(payload\)\s*=>\s*ipcRenderer\.send\('crm:notify-message',\s*payload\)/);
  assert.match(preloadSrc, /setUnreadCount:\s*\(count\)\s*=>\s*ipcRenderer\.send\('crm:set-unread-count',\s*count\)/);
  assert.match(preloadSrc, /onOpenThread:/);

  const electronSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'electron', 'electron.js'), 'utf8');
  assert.match(electronSrc, /createDesktopNotificationManager/);
  assert.match(electronSrc, /ipcMain\.on\('crm:notify-message'/);
  assert.match(electronSrc, /ipcMain\.on\('crm:set-unread-count'/);
  assert.match(electronSrc, /notificationManager\?\.destroy\(\)/);

  const notifSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'electron', 'notificationManager.js'), 'utf8');
  assert.match(notifSrc, /setOverlayIcon/);
  assert.match(notifSrc, /flashFrame\(true\)/);
  assert.match(notifSrc, /showInactive\(\)/);

  const appSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'frontend', 'App.jsx'), 'utf8');
  assert.match(appSrc, /window\.electronAPI\.setUnreadCount\(unreadTotal\)/);
  assert.match(appSrc, /window\.electronAPI\.onOpenThread/);

  const socketSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'frontend', 'hooks', 'useCrmSocketEvents.js'), 'utf8');
  assert.match(socketSrc, /window\.electronAPI\?\.notifyIncomingMessage\?\./);
  assert.match(socketSrc, /channelLabel:\s*isPageThread \? 'Page' : 'Cá nhân'/);
  assert.doesNotMatch(socketSrc, /delivery_channel[\s\S]{0,40}=== 'graph'/);

  const gwSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'backend', 'ws', 'extension.gateway.js'), 'utf8');
  assert.match(gwSrc, /if \(!cookieDieDetected && !browserVerifiedLive && accRow\)/);

  const contentSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'extension', 'content.js'), 'utf8');
  assert.match(contentSrc, /type:\s*'SW_KEEPALIVE'/);
  const bgSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'extension', 'background.js'), 'utf8');
  assert.match(bgSrc, /message\?\.type === 'SW_KEEPALIVE'/);
});
