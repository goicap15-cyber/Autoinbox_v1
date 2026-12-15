const path = require('path');
const fs = require('fs');
const Module = require('module');

const appRoot = fs.existsSync(path.join(__dirname, '../package.json'))
  ? path.resolve(__dirname, '..')
  : path.resolve(__dirname, '../..');
const asarNodeModules = path.join(appRoot, 'node_modules');
const extraResModules = process.env.CRM_RESOURCES_PATH
  ? path.join(process.env.CRM_RESOURCES_PATH, 'node_modules')
  : '';

const origNodeModulePaths = Module._nodeModulePaths;
Module._nodeModulePaths = function patchedNodeModulePaths(from) {
  const paths = origNodeModulePaths.call(this, from);
  if (!paths.includes(asarNodeModules)) paths.push(asarNodeModules);
  if (extraResModules && !paths.includes(extraResModules)) paths.push(extraResModules);
  return paths;
};

let backendRuntime = null;
let shuttingDown = false;

async function shutdownCleanly() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    backendRuntime?.server?.close?.();
  } catch (_) {}
  try {
    await Promise.resolve(backendRuntime?.stopManagedProcesses?.());
  } catch (_) {}
  try {
    if (typeof process.send === 'function' && process.connected) {
      process.send({ type: 'CRM_SHUTDOWN_DONE' });
    }
  } catch (_) {}
  setTimeout(() => process.exit(0), 60).unref();
}

process.on('message', (msg) => {
  if (msg && msg.type === 'CRM_SHUTDOWN') {
    shutdownCleanly().catch(() => process.exit(0));
  }
});

// Nếu tiến trình cửa sổ Electron cha bị đóng hoặc kill từ Task Manager, tự thoát ngay để nhả cổng 5050
process.on('disconnect', () => {
  shutdownCleanly().catch(() => process.exit(0));
});

(async () => {
  try {
    const entry = process.env.CRM_BACKEND_ENTRY;
    if (!entry || !fs.existsSync(entry)) {
      throw new Error(`Không tìm thấy backend entry: ${entry}`);
    }
    backendRuntime = require(entry);
    if (backendRuntime?.startupPromise) {
      const info = await backendRuntime.startupPromise;
      if (typeof process.send === 'function') {
        process.send({ type: 'CRM_BACKEND_READY', info });
      }
    }
  } catch (err) {
    const detail = err?.stack || err?.message || String(err);
    console.error('[BackendWorker] Fatal startup error:', detail);
    if (typeof process.send === 'function') {
      try {
        process.send({ type: 'CRM_BACKEND_ERROR', error: detail });
      } catch (_) {}
    }
    process.exit(1);
  }
})();
