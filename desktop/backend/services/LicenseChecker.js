const fs = require('fs');
const path = require('path');
const { getMachineId } = require('../utils/machineId');
const { APP_DATA_ROOT } = require('../utils/appDataRoot');
const { isLocalDevRequest } = require('../utils/localDevAccess');

const DATA_DIR = APP_DATA_ROOT;
const LICENSE_FILE = path.join(DATA_DIR, 'license.json');
const LICENSE_SERVER_URL = process.env.LICENSE_SERVER_URL || 'https://easychat.vn/license_server';

async function fetchLicenseWithTimeout(url, options = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

class LicenseChecker {
  constructor() {
    this.cachedStatus = {
      isLicensed: false,
      reason: 'UNCHECKED',
      message: 'Đang kiểm tra bản quyền...',
      key: '',
      expiresAt: null,
      daysRemaining: 0
    };
    this.revision = 0;
    this.owner = '';
    this.checkTimer = null;
    this.inFlightVerify = null;
    this._warmFromDiskCache();
  }

  _warmFromDiskCache() {
    try {
      if (!fs.existsSync(LICENSE_FILE)) return;
      const data = JSON.parse(fs.readFileSync(LICENSE_FILE, 'utf8'));
      this.owner = String(data.owner || '').trim().toLowerCase();
      if (!this.owner) return;
      const savedKey = String(data?.key || '').trim();
      if (!savedKey || data?.verifiedValid !== true) return;
      const verifiedAtMs = Date.parse(data?.verifiedAt || '') || 0;
      const expiresAtMs = data?.expiresAt ? (Date.parse(data.expiresAt) || 0) : (Date.now() + 86400000);
      if (verifiedAtMs > 0 && (Date.now() - verifiedAtMs) < 72 * 3600 * 1000 && expiresAtMs > Date.now()) {
        this.cachedStatus = {
          isLicensed: true,
          reason: 'VALID_CACHED',
          message: 'Bản quyền hợp lệ',
          key: savedKey,
          expiresAt: data.expiresAt || null,
          daysRemaining: Number(data.daysRemaining || 1),
          machines: data.machines || undefined,
        };
      }
    } catch (_) {}
  }

  _persistVerifiedCache(status) {
    try {
      if (!status?.key || this.getSavedKey() !== status.key) return;
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
      let existing = {};
      if (fs.existsSync(LICENSE_FILE)) {
        try { existing = JSON.parse(fs.readFileSync(LICENSE_FILE, 'utf8')) || {}; } catch (_) {}
      }
      fs.writeFileSync(
        LICENSE_FILE,
        JSON.stringify({
          ...existing,
          key: String(status.key).trim(),
          verifiedValid: Boolean(status.isLicensed),
          expiresAt: status.expiresAt || null,
          daysRemaining: Number(status.daysRemaining || 0),
          machines: status.machines || existing.machines || undefined,
          verifiedAt: new Date().toISOString(),
        }),
        'utf8'
      );
    } catch (_) {}
  }

  // Đọc Key lưu cục bộ trong data/license.json
  getSavedKey(username = this.owner) {
    if (!this.owner || this.owner !== String(username || '').trim().toLowerCase()) return '';
    try {
      if (fs.existsSync(LICENSE_FILE)) {
        const data = JSON.parse(fs.readFileSync(LICENSE_FILE, 'utf8'));
        return data.owner === this.owner ? data.key || '' : '';
      }
    } catch (e) {
      console.error('[LicenseChecker] Error reading license.json:', e);
    }
    return '';
  }

  // Lưu Key vào data/license.json
  saveKey(key, username) {
    const owner = String(username || '').trim().toLowerCase();
    if (!owner) throw new Error('Thiếu tài khoản kích hoạt');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LICENSE_FILE, JSON.stringify({ key: key.trim(), owner, updatedAt: new Date().toISOString() }), 'utf8');
    this.revision++;
    this.owner = owner;
    this.inFlightVerify = null;
    this.cachedStatus = { isLicensed: false, reason: 'UNCHECKED', key: '' };
  }

  removeKey() {
    this.revision++;
    this.owner = '';
    this.inFlightVerify = null;
    this.cachedStatus = {
      isLicensed: false,
      reason: 'KEY_REMOVED',
      message: 'Chưa kích hoạt bản quyền',
      key: '',
      expiresAt: null,
      daysRemaining: 0
    };
    fs.rmSync(LICENSE_FILE, { force: true });
  }

  // Gọi Central License Server kiểm tra bản quyền (gộp các request đồng thời thành 1 promise duy nhất)
  async verify() {
    if (this.inFlightVerify) {
      return this.inFlightVerify;
    }
    const revision = this.revision;
    this.inFlightVerify = this._doVerify(revision).finally(() => {
      if (revision === this.revision) this.inFlightVerify = null;
    });
    return this.inFlightVerify;
  }

  async _doVerify(revision) {
    const savedKey = this.getSavedKey();
    if (!savedKey) {
      this.cachedStatus = {
        isLicensed: false,
        reason: 'NO_KEY',
        message: 'Ứng dụng chưa được kích hoạt License Key',
        key: '',
        expiresAt: null,
        daysRemaining: 0
      };
      return this.cachedStatus;
    }

    try {
      const machineId = getMachineId();
      const res = await fetchLicenseWithTimeout(`${LICENSE_SERVER_URL}/api/license/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: savedKey, machineId })
      });

      const json = await res.json();
      if (revision !== this.revision) return { isLicensed: false, reason: 'SESSION_CHANGED' };
      if (json.valid) {
        this.cachedStatus = {
          isLicensed: true,
          reason: 'VALID',
          message: 'Bản quyền hợp lệ',
          key: savedKey,
          expiresAt: json.expiresAt,
          daysRemaining: json.daysRemaining,
          machines: json.machines
        };
        this._persistVerifiedCache(this.cachedStatus);
      } else {
        this.cachedStatus = {
          isLicensed: false,
          reason: json.reason || 'INVALID',
          message: json.message || 'License Key không hợp lệ hoặc đã hết hạn',
          key: savedKey,
          expiresAt: json.expiresAt || null,
          daysRemaining: 0
        };
        this._persistVerifiedCache(this.cachedStatus);
      }
    } catch (err) {
      if (revision !== this.revision) return { isLicensed: false, reason: 'SESSION_CHANGED' };
      console.warn(`[LicenseChecker] Failed to connect to Central Server (${LICENSE_SERVER_URL}):`, err.message);
      // Nếu mất mạng tạm thời nhưng có Key cũ và trước đó đã valid ➔ Cho phép grace period 1 ngày
      if (this.cachedStatus.isLicensed) {
        console.log('[LicenseChecker] Using grace period cache.');
      } else {
        this.cachedStatus = {
          isLicensed: false,
          reason: 'SERVER_OFFLINE',
          message: 'Không thể kết nối đến License Server để xác minh bản quyền',
          key: savedKey,
          expiresAt: null,
          daysRemaining: 0
        };
      }
    }

    return this.cachedStatus;
  }

  // Middleware Express chặn tất cả API nếu chưa có bản quyền
  middleware() {
    return async (req, res, next) => {
      if (isLocalDevRequest(req, 'LOCAL_DEV_SKIP_LICENSE')) {
        return next();
      }

      // Các đường dẫn API công khai được phép gọi khi chưa kích hoạt
      const publicPaths = [
        '/api/license/status',
        '/api/license/activate',
        '/api/license/deactivate',
        '/api/orders/create',
        '/api/orders/status',
        '/api/payment/sepay-webhook'
      ];

      if (publicPaths.some(p => req.path.startsWith(p))) {
        return next();
      }

      if (req.user?.username && this.owner && this.owner !== req.user.username.trim().toLowerCase()) {
        return res.status(402).json({ success:false, code:'LICENSE_REQUIRED', message:'Vui lòng nhập key của tài khoản này.' });
      }
      // Kiểm tra cachedStatus
      if (!this.cachedStatus.isLicensed) {
        // Re-verify nhanh
        await this.verify();
      }

      if (!this.cachedStatus.isLicensed) {
        return res.status(402).json({
          success: false,
          code: 'LICENSE_REQUIRED',
          message: this.cachedStatus.message || 'Ứng dụng chưa được kích hoạt bản quyền. Vui lòng mua hoặc nhập Key.',
          status: this.cachedStatus
        });
      }

      next();
    };
  }
}

const instance = new LicenseChecker();
// Tự động kiểm tra bản quyền mỗi 10 phút
setInterval(() => instance.verify(), 10 * 60 * 1000);
instance.verify();

module.exports = instance;
