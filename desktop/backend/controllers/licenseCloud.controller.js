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
      const revision = licenseChecker.revision;
      const savedKey = user?.username ? licenseChecker.getSavedKey(user.username) : '';
      // A status request with an empty key would automatically re-allocate a slot.
      // Employees inherit their company license and have no manual key entry UI.
      if (!user?.username || (!savedKey && user.company_role !== 'EMPLOYEE')) {
        return res.json({success:true, data:{isLicensed:false, reason:'NO_KEY',
          message:'Vui lòng nhập License Key cho tài khoản này.', machineId}});
      }

      const os = require('os');
      const deviceName = `Máy CRM (${user.username} - ${os.hostname()})`.slice(0, 120);
      const licenseAbortController = new AbortController();
      const licenseTimeout = setTimeout(() => licenseAbortController.abort(), 5000);
      const response = await fetch(`${LICENSE_SERVER_BASE_URL}/api/client-auth/license-status`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: user.username, key: savedKey, machineId, deviceName }),
        signal: licenseAbortController.signal
      }).finally(() => clearTimeout(licenseTimeout));
      const result = await response.json().catch(() => ({}));
      if (revision !== licenseChecker.revision) return res.status(409).json({success:false,message:'Phiên đã thay đổi.'});
      if (result.success && result.data?.valid && result.data?.key) {
        if (licenseChecker.getSavedKey() !== result.data.key) {
          licenseChecker.saveKey(result.data.key, user.username);
        }
        const verified = await licenseChecker.verify();
        if (!verified.isLicensed) return res.json({success:true,data:{...verified,machineId}});
      } else if (result.success && result.data && result.data.valid === false) {
        // Nếu quá giới hạn slot máy (10/10) hoặc Key hết hạn/không thuộc tài khoản:
        // xóa hiệu lực cache local ngay lập tức để máy thứ 11 không lách qua được.
        const blockReasons = new Set(['MAX_DEVICES_REACHED', 'SLOTS_FULL', 'EXPIRED', 'WRONG_ACCOUNT_LICENSE', 'NO_PACKAGE']);
        if (blockReasons.has(String(result.data.reason || ''))) {
          licenseChecker.cachedStatus = {
            isLicensed: false,
            reason: result.data.reason,
            message: result.data.message || 'Gói License không hợp lệ hoặc đã đầy thiết bị.',
            key: savedKey || '',
            expiresAt: result.data.expiresAt || null,
            daysRemaining: 0,
          };
          licenseChecker._persistVerifiedCache(licenseChecker.cachedStatus);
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

      const user = authService.getRequestUser(req);
      if (!user?.username) return res.status(401).json({success:false,message:'Vui lòng đăng nhập.'});
      const revision = licenseChecker.revision;
      const normalizedKey = key.trim();
      const machineId = getMachineId();

      const centralResponse = await fetch(`${LICENSE_SERVER_BASE_URL}/api/license/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: normalizedKey,
          machineId,
          deviceName: 'Máy CRM Desktop',
          clientUsername: user.username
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

      if (revision !== licenseChecker.revision) return res.status(409).json({success:false,message:'Phiên đã thay đổi.'});
      licenseChecker.saveKey(normalizedKey, user.username);
      const activation = licenseChecker.revision;
      const status = await licenseChecker.verify();

      if (activation !== licenseChecker.revision) return res.status(409).json({success:false,message:'Phiên đã thay đổi.'});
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

      const savedKey = licenseChecker.getSavedKey(authService.getRequestUser(req)?.username || '');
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
      const user = authService.getRequestUser(req);
      if (!user?.username) return res.status(401).json({success:false,message:'Vui lòng đăng nhập.'});
      const revision = licenseChecker.revision;
      const key = licenseChecker.getSavedKey(user.username);
      if (key) {
        const response = await fetch(`${LICENSE_SERVER_BASE_URL}/api/license/deactivate`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(8000),
          body: JSON.stringify({key, machineId:getMachineId()})
        });
        const result = await response.json();
        if (!response.ok || result.success !== true) {
          return res.status(502).json({success:false,message:result.message || 'Máy chủ chưa xác nhận giải phóng slot.'});
        }
      }
      if (revision !== licenseChecker.revision || (licenseChecker.owner && !key)) {
        return res.status(409).json({success:false,message:'Phiên đã thay đổi.'});
      }
      licenseChecker.removeKey();
      if (user.company_role === 'EMPLOYEE') {
        authService.revokeRequestSession(req);
        res.setHeader('Set-Cookie', authService.clearCookie());
      }
      res.json({success:true});
    } catch (error) {
      res.status(502).json({success:false,message:'Không thể xác nhận đăng xuất key. Hãy kiểm tra kết nối và thử lại.'});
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
