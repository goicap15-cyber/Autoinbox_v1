const { BrowserWindow, screen, nativeImage, ipcMain, app } = require('electron');
const zlib = require('zlib');

// Minimal 5x7 bitmap font for digits 0-9 and '+' so we can render a crisp
// Windows taskbar overlay badge PNG without any external canvas dependency.
const GLYPHS_5X7 = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodeRgbaToPng(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter: None
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function createUnreadBadgePng(count) {
  const size = 32;
  const rgba = Buffer.alloc(size * size * 4, 0);
  const cx = (size - 1) / 2;
  const cy = (size - 1) / 2;
  const outerR = 15.2;
  const innerR = 13.4;

  const setPixel = (x, y, r, g, b, a) => {
    if (x < 0 || x >= size || y < 0 || y >= size) return;
    const idx = (y * size + x) * 4;
    rgba[idx] = r;
    rgba[idx + 1] = g;
    rgba[idx + 2] = b;
    rgba[idx + 3] = a;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dist = Math.hypot(x - cx, y - cy);
      if (dist <= innerR) {
        setPixel(x, y, 239, 68, 68, 255); // #EF4444
      } else if (dist <= outerR) {
        const alpha = dist > outerR - 0.8 ? Math.max(0, Math.round(((outerR - dist) / 0.8) * 255)) : 255;
        setPixel(x, y, 255, 255, 255, alpha);
      }
    }
  }

  const label = count > 99 ? '99+' : String(Math.max(1, Math.floor(count)));
  const scale = label.length >= 3 ? 1 : 2;
  const charW = 5 * scale;
  const charH = 7 * scale;
  const gap = scale === 2 ? 2 : 1;
  const totalW = label.length * charW + (label.length - 1) * gap;
  const startX = Math.round((size - totalW) / 2);
  const startY = Math.round((size - charH) / 2);

  for (let ci = 0; ci < label.length; ci += 1) {
    const glyph = GLYPHS_5X7[label[ci]];
    if (!glyph) continue;
    const ox = startX + ci * (charW + gap);
    for (let gy = 0; gy < 7; gy += 1) {
      for (let gx = 0; gx < 5; gx += 1) {
        if (glyph[gy][gx] !== '1') continue;
        for (let sy = 0; sy < scale; sy += 1) {
          for (let sx = 0; sx < scale; sx += 1) {
            setPixel(ox + gx * scale + sx, startY + gy * scale + sy, 255, 255, 255, 255);
          }
        }
      }
    }
  }

  return encodeRgbaToPng(size, size, rgba);
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildPopupHtml({ title, body, avatarUrl, channelLabel }) {
  const safeTitle = escapeHtml(title || 'Tin nhắn mới');
  const safeBody = escapeHtml(body || 'Bạn có tin nhắn mới');
  const safeChannel = escapeHtml(channelLabel || 'Messenger');
  const isPage = /page/i.test(String(channelLabel || ''));
  const initials = escapeHtml(
    String(title || 'E')
      .trim()
      .split(/\s+/)
      .slice(-2)
      .map((part) => part.charAt(0).toUpperCase())
      .join('') || 'E'
  );
  const safeAvatar = /^https?:\/\/|^data:image\//i.test(String(avatarUrl || '')) ? escapeHtml(avatarUrl) : '';

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    user-select: none;
  }
  .card {
    position: relative;
    display: flex;
    align-items: center;
    gap: 12px;
    width: 344px;
    height: 82px;
    margin: 4px;
    padding: 12px 30px 12px 12px;
    background: #ffffff;
    border-radius: 10px;
    border: 1px solid rgba(15, 23, 42, 0.1);
    box-shadow: 0 8px 24px rgba(15, 23, 42, 0.18), 0 2px 6px rgba(15, 23, 42, 0.08);
    cursor: pointer;
    animation: slideIn 180ms ease-out;
  }
  .card:hover {
    background: #f8fafc;
  }
  @keyframes slideIn {
    from { opacity: 0; transform: translateY(10px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .avatar-wrap {
    position: relative;
    width: 46px;
    height: 46px;
    border-radius: 50%;
    flex-shrink: 0;
    background: linear-gradient(135deg, #2563eb, #4f46e5);
    color: #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 700;
    font-size: 16px;
    overflow: hidden;
  }
  .avatar-wrap img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
  .content {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .header-row {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .title {
    font-size: 13.5px;
    font-weight: 700;
    color: #0f172a;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .badge {
    flex-shrink: 0;
    font-size: 10px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 999px;
    color: ${isPage ? '#1d4ed8' : '#4338ca'};
    background: ${isPage ? '#dbeafe' : '#e0e7ff'};
  }
  .body {
    font-size: 12.5px;
    color: #475569;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .close-btn {
    position: absolute;
    top: 6px;
    right: 6px;
    width: 22px;
    height: 22px;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: #64748b;
    font-size: 15px;
    line-height: 22px;
    text-align: center;
    cursor: pointer;
  }
  .close-btn:hover {
    background: rgba(15, 23, 42, 0.08);
    color: #0f172a;
  }
</style>
</head>
<body>
  <div class="card" id="card">
    <div class="avatar-wrap">
      ${safeAvatar ? `<img src="${safeAvatar}" onerror="this.remove()" />` : initials}
    </div>
    <div class="content">
      <div class="header-row">
        <div class="title">${safeTitle}</div>
        <span class="badge">${safeChannel}</span>
      </div>
      <div class="body">${safeBody}</div>
    </div>
    <button class="close-btn" id="closeBtn" title="Đóng">×</button>
  </div>
  <script>
    const { ipcRenderer } = require('electron');
    document.getElementById('closeBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      ipcRenderer.send('crm:popup-close');
    });
    document.getElementById('card').addEventListener('click', () => {
      ipcRenderer.send('crm:popup-click');
    });
  </script>
</body>
</html>`;
}

function createDesktopNotificationManager({ getMainWindow, getTray, showMainWindow }) {
  let popupWindow = null;
  let hideTimer = null;
  let activeThreadId = null;
  let lastUnreadCount = -1;
  const badgeCache = new Map();

  function positionPopup(win) {
    try {
      const { workArea } = screen.getPrimaryDisplay();
      const width = 352;
      const height = 90;
      const x = Math.round(workArea.x + workArea.width - width - 12);
      const y = Math.round(workArea.y + workArea.height - height - 12);
      win.setBounds({ x, y, width, height });
    } catch (_) {}
  }

  function ensurePopupWindow() {
    if (popupWindow && !popupWindow.isDestroyed()) return popupWindow;
    popupWindow = new BrowserWindow({
      width: 352,
      height: 90,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      show: false,
      webPreferences: {
        nodeIntegration: true,
        contextIsolation: false,
      },
    });
    try {
      popupWindow.setAlwaysOnTop(true, 'screen-saver');
      popupWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch (_) {}
    popupWindow.on('closed', () => {
      popupWindow = null;
    });
    return popupWindow;
  }

  function hidePopup() {
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (popupWindow && !popupWindow.isDestroyed()) {
      try { popupWindow.hide(); } catch (_) {}
    }
  }

  ipcMain.on('crm:popup-close', () => {
    hidePopup();
  });

  ipcMain.on('crm:popup-click', () => {
    const targetThreadId = activeThreadId;
    hidePopup();
    if (typeof showMainWindow === 'function') showMainWindow();
    const mainWin = getMainWindow?.();
    if (targetThreadId && mainWin && !mainWin.isDestroyed()) {
      try {
        mainWin.webContents.send('crm:open-thread', String(targetThreadId));
      } catch (_) {}
    }
  });

  function updateUnreadBadge(rawCount) {
    const count = Math.max(0, Number.parseInt(rawCount, 10) || 0);
    if (count === lastUnreadCount) return;
    lastUnreadCount = count;

    const mainWin = getMainWindow?.();
    const tray = getTray?.();

    if (tray && typeof tray.setToolTip === 'function') {
      try {
        tray.setToolTip(count > 0 ? `EasyChat CRM — ${count} tin nhắn chưa đọc` : 'EasyChat CRM');
      } catch (_) {}
    }

    if (typeof app.setBadgeCount === 'function') {
      try { app.setBadgeCount(count); } catch (_) {}
    }

    if (mainWin && !mainWin.isDestroyed() && typeof mainWin.setOverlayIcon === 'function') {
      try {
        if (count <= 0) {
          mainWin.setOverlayIcon(null, '');
        } else {
          const cacheKey = count > 99 ? 100 : count;
          let icon = badgeCache.get(cacheKey);
          if (!icon) {
            icon = nativeImage.createFromBuffer(createUnreadBadgePng(count));
            badgeCache.set(cacheKey, icon);
          }
          mainWin.setOverlayIcon(icon, `${count} tin nhắn chưa đọc`);
        }
      } catch (_) {}
    }
  }

  function showMessagePopup(payload = {}) {
    const mainWin = getMainWindow?.();
    const isHidden = !mainWin || mainWin.isDestroyed() || !mainWin.isVisible();
    const isMinimized = Boolean(mainWin && !mainWin.isDestroyed() && mainWin.isMinimized());
    const isUnfocused = Boolean(mainWin && !mainWin.isDestroyed() && !mainWin.isFocused());

    // Only show desktop popup when user closed to tray, minimized to taskbar, or app is in background.
    if (!isHidden && !isMinimized && !isUnfocused) return false;

    if (mainWin && !mainWin.isDestroyed() && !isHidden && (isMinimized || isUnfocused)) {
      try { mainWin.flashFrame(true); } catch (_) {}
    }

    activeThreadId = payload.threadId ? String(payload.threadId) : null;
    const win = ensurePopupWindow();
    positionPopup(win);
    const html = buildPopupHtml({
      title: payload.title,
      body: payload.body,
      avatarUrl: payload.avatarUrl,
      channelLabel: payload.channelLabel,
    });
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
      if (!win || win.isDestroyed()) return;
      positionPopup(win);
      try {
        win.showInactive();
      } catch (_) {
        win.show();
      }
    }).catch(() => {});

    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => hidePopup(), 6000);
    return true;
  }

  function destroy() {
    hidePopup();
    if (popupWindow && !popupWindow.isDestroyed()) {
      try { popupWindow.destroy(); } catch (_) {}
      popupWindow = null;
    }
  }

  return {
    updateUnreadBadge,
    showMessagePopup,
    hidePopup,
    destroy,
  };
}

module.exports = {
  createDesktopNotificationManager,
  createUnreadBadgePng,
  buildPopupHtml,
};
