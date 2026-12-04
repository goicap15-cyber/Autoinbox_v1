const fs = require('fs');
const path = require('path');
const express = require('express');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');
const { PERMISSIONS, requirePermission } = require('../utils/permissions');

function resolveDesktopClientDistPath() {
  const releaseClientDistPath = path.join(__dirname, '../../../release/desktop/build/client');
  const legacyClientDistPath = path.join(__dirname, '../../../dist/client');
  return fs.existsSync(path.join(releaseClientDistPath, 'index.html'))
    ? releaseClientDistPath
    : legacyClientDistPath;
}

function getHotUpdateClientPath() {
  if (process.resourcesPath) {
    return path.join(process.resourcesPath, 'hot-update', 'dist', 'client');
  }
  const mvcsHotClient = path.join(path.resolve(__dirname, '../../../release/desktop/hot-updates'), 'hot-update', 'dist', 'client');
  if (fs.existsSync(mvcsHotClient)) return mvcsHotClient;
  return path.join(path.resolve(__dirname, '../../../updates'), 'hot-update', 'dist', 'client');
}

function staticCacheHeaders(res, filePath) {
  if (filePath.endsWith('index.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  } else if (filePath.endsWith('.jpg') || filePath.endsWith('.jpeg') || filePath.endsWith('.png')) {
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
  }
}

function mountStaticAssets(app, { authService }) {
  const clientDistPath = resolveDesktopClientDistPath();

  app.use((req, res, next) => {
    const hotClient = getHotUpdateClientPath();
    if (fs.existsSync(hotClient)) {
      return express.static(hotClient, { setHeaders: staticCacheHeaders })(req, res, next);
    }
    return next();
  });

  app.use(express.static(clientDistPath, {
    setHeaders: staticCacheHeaders
  }));

  app.use('/data', authService.middleware());
  app.use('/data/media', express.static(path.join(APP_DATA_ROOT, 'media')));
  app.use('/data/exports', (req, res, next) => requirePermission(PERMISSIONS.EXPORT_EXCEL)(req, res, next), express.static(path.join(APP_DATA_ROOT, 'exports')));

  const mobileDistPath = path.join(__dirname, '../../../release/mobile/web-build');
  const mobileIndexPath = path.join(mobileDistPath, 'index.html');
  if (fs.existsSync(mobileIndexPath)) {
    app.use('/m', express.static(mobileDistPath, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('index.html') || filePath.endsWith('.webmanifest') || filePath.endsWith('sw.js')) {
          res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        } else if (filePath.includes(`${path.sep}assets${path.sep}`) && /\.(js|css)$/.test(filePath)) {
          res.set('Cache-Control', 'public, max-age=31536000, immutable');
        }
      }
    }));
    app.get('/m/*', (req, res) => {
      res.sendFile(mobileIndexPath);
    });
  }

  return { clientDistPath, getHotUpdateClientPath };
}

function mountSpaCatchAll(app, { clientDistPath, getHotUpdateClientPath: resolveHotClient = getHotUpdateClientPath }) {
  app.get('*', (req, res) => {
    const hotIndex = path.join(resolveHotClient(), 'index.html');
    if (fs.existsSync(hotIndex)) return res.sendFile(hotIndex);
    res.sendFile(path.join(clientDistPath, 'index.html'));
  });
}

module.exports = { mountStaticAssets, mountSpaCatchAll, resolveDesktopClientDistPath, getHotUpdateClientPath };
