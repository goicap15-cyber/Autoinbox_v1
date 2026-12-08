const { getMachineId } = require('../utils/machineId');

function createLicenseCloudController(ctx) {
  const { authService, licenseChecker, LICENSE_SERVER_BASE_URL, isLocalDevRequest } = ctx;

  async function getLicenseStatus(req, res) {
    const machineId = getMachineId();
    try {
      if (isLocalDevRequest(req, 'LOCAL_DEV_SKIP_LICENSE')) {
        return res.json({
          success: true,
          data: {
            isLicensed: true,
            isLocalDev: true,
            reason: 'LOCAL_DEV',
            message: 'Đang dùng chế độ kiểm thử local.',
            key: 'LOCAL-DEV',
            daysRemaining: null,
            machines: null,
            machineId
          }
        });
      }
      const user = authService.getRequestUser(req);
      const savedKey = licenseChecker.getSavedKey();

      // Nếu máy này chưa/đã bị đăng xuất Key (không có savedKey) và không phải tài khoản nhân viên
      if (!savedKey && user?.company_role !== 'EMPLOYEE') {
        return res.json({
          success: true,
          data: {
            isLicensed: false,
            reason: 'NO_KEY',
            message: 'Máy này chưa kích hoạt License Key.',
            machineId
          }
        });
      }

      const licenseAbortController = new AbortController();
      const licenseTimeout = setTimeout(() => licenseAbortController.abort(), 5000);
      const response = await fetch(`${LICENSE_SERVER_BASE_URL}/api/client-auth/license-status`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: user.username, key: savedKey, machineId }),
        signal: licenseAbortController.signal
      }).finally(() => clearTimeout(licenseTimeout));
      const result = await response.json().catch(() => ({}));
      if (result.success && result.data?.valid && result.data?.key && savedKey) {
        if (licenseChecker.getSavedKey() !== result.data.key) {
          licenseChecker.saveKey(result.data.key);
        }
      }
      res.json({ success: true, data: { isLicensed: Boolean(result.data?.valid), machineId, ...result.data } });
    } catch (error) {
      res.json({ success: true, data: { isLicensed: false, reason: 'LICENSE_SERVER_UNAVAILABLE', message: 'Không thể kiểm tra gói tài khoản.', machineId } });
    }
  }

  async function activateLicense(req, res) {
    try {
      const { key } = req.body;
      if (!key) return res.status(400).json({ success: false, message: 'Thiếu mã Key' });

      const normalizedKey = key.trim();
      const machineId = getMachineId();

      const centralResponse = await fetch(`${LICENSE_SERVER_BASE_URL}/api/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: normalizedKey,
          machineId,
          deviceName: 'Máy CRM Desktop',
          clientUsername: authService.getRequestUser(req).username
        })
      });
      const centralResult = await centralResponse.json();

      if (!centralResponse.ok || !centralResult.success) {
        return res.status(400).json({
          success: false,
          message: centralResult.message || centralResult.error || 'Không thể kích hoạt Key trên License Server',
          data: centralResult
        });
      }

      licenseChecker.saveKey(normalizedKey);
      const status = await licenseChecker.verify();

      if (status.isLicensed) {
        res.json({ success: true, message: 'Kích hoạt bản quyền thành công!', data: status });
      } else {
        licenseChecker.removeKey();
        res.status(400).json({ success: false, message: status.message || 'Mã Key không hợp lệ', data: status });
      }
    } catch (e) {
      res.status(500).json({ success: false, message: 'Không thể kết nối License Server', error: e.message });
    }
  }

  async function saveLicenseCompany(req, res) {
    try {
      const companyName = String(req.body?.companyName || '').trim().replace(/\s+/g, ' ');
      if (companyName.length < 2 || companyName.length > 120) {
        return res.status(400).json({ success: false, message: 'Tên công ty phải từ 2 đến 120 ký tự' });
      }

      const savedKey = licenseChecker.getSavedKey();
      if (!savedKey) {
        return res.status(400).json({ success: false, message: 'Máy chưa có License Key đã kích hoạt' });
      }

      const centralResponse = await fetch(`${LICENSE_SERVER_BASE_URL}/api/license/company`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: savedKey, companyName })
      });
      const centralResult = await centralResponse.json();
      if (!centralResponse.ok || !centralResult.success) {
        return res.status(centralResponse.status || 400).json(centralResult);
      }
      res.json(centralResult);
    } catch (error) {
      res.status(502).json({ success: false, message: 'Không thể kết nối License Server để lưu tên công ty', error: error.message });
    }
  }

  async function deactivateLicense(req, res) {
    try {
      const key = licenseChecker.getSavedKey();
      if (key) {
        const machineId = getMachineId();
        await fetch(`${LICENSE_SERVER_BASE_URL}/api/license/deactivate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, machineId })
        }).catch(() => {});
      }
      licenseChecker.removeKey();
      res.json({ success: true, message: 'Đã hủy đăng ký bản quyền trên máy này' });
    } catch (e) {
      res.status(500).json({ success: false, error: e.message });
    }
  }

  async function proxySepayWebhook(req, res) {
    try {
      const fetchRes = await fetch(`${LICENSE_SERVER_BASE_URL}/api/sepay/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body)
      });
      const json = await fetchRes.json();
      res.status(fetchRes.status).json(json);
    } catch (err) {
      console.error('[Server 5050 Proxy SePay Error]:', err);
      res.status(500).json({ success: false, error: err.message });
    }
  }

  async function registerCloudDeviceToken(req, res) {
    try {
      const user = authService.getRequestUser(req);
      const { token, platform } = req.body || {};
      if (!token) return res.status(400).json({ success: false, message: 'Thiếu token thiết bị' });

      const centralRes = await fetch(`${LICENSE_SERVER_BASE_URL}/api/cloud/devices/register-token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          platform: platform || 'android',
          userId: user ? user.id : null
        })
      });
      const json = await centralRes.json().catch(() => ({}));
      return res.status(centralRes.status).json(json);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  async function sendTestCloudNotification(req, res) {
    try {
      const user = authService.getRequestUser(req);
      const { token, title, body } = req.body || {};

      const centralRes = await fetch(`${LICENSE_SERVER_BASE_URL}/api/cloud/notifications/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          token,
          title,
          body,
          userId: user ? user.id : null
        })
      });
      const json = await centralRes.json().catch(() => ({}));
      return res.status(centralRes.status).json(json);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  return {
    getLicenseStatus,
    activateLicense,
    saveLicenseCompany,
    deactivateLicense,
    proxySepayWebhook,
    registerCloudDeviceToken,
    sendTestCloudNotification,
  };
}

module.exports = { createLicenseCloudController };
