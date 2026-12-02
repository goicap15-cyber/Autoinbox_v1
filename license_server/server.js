const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const licenseService = require('./services/licenseService');
const clientUserService = require('./services/clientUserService');
const registrationOtpService = require('./services/registrationOtpService');
const cloudRelayService = require('./services/cloudRelayService');
const pushNotificationService = require('./services/pushNotificationService');

const app = express();
const PORT = process.env.PORT || 5055;
const adminSessions = new Set();

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// CloudLinux Passenger may keep the public base URI in req.url instead of
// stripping it before forwarding to Express. Support both hosting and local URLs.
const PUBLIC_BASE_PATH = String(process.env.BASE_PATH || '/license_server').replace(/\/$/, '');
app.use((req, _res, next) => {
  if (PUBLIC_BASE_PATH && (req.url === PUBLIC_BASE_PATH || req.url.startsWith(`${PUBLIC_BASE_PATH}/`))) {
    req.url = req.url.slice(PUBLIC_BASE_PATH.length) || '/';
  }
  next();
});

function isAdminRequest(req) {
  const pass = process.env.ADMIN_PASSWORD || 'admin123';
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return token === pass || adminSessions.has(token);
}

function requireAdmin(req, res, next) {
  if (!isAdminRequest(req)) return res.status(401).json({ success: false, message: 'Mật khẩu Admin không đúng' });
  next();
}

app.post('/api/admin/login', async (req, res) => {
  const pass = process.env.ADMIN_PASSWORD || 'admin123';
  if (String(req.body?.password || '') !== pass) {
    return res.status(401).json({ success: false, message: 'Mật khẩu Admin không đúng' });
  }
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.add(token);
  res.json({ success: true, token });
});

app.post('/api/client-auth/register-otp', async (req, res) => {
  try {
    const result = await registrationOtpService.send(req.body?.email);
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) {
    console.error('[Registration OTP]', error);
    res.status(error.code === 'OTP_MAIL_NOT_CONFIGURED' ? 503 : 500).json({ success: false, code: error.code || 'OTP_SEND_FAILED', message: error.message || 'Không thể gửi mã OTP.' });
  }
});

app.post('/api/client-auth/reset-password-otp', async (req, res) => {
  try {
    const email = registrationOtpService.normalizeGmail(req.body?.email);
    if (!email) return res.status(400).json({ success: false, code: 'INVALID_GMAIL', message: 'Vui lòng nhập địa chỉ @gmail.com hợp lệ.' });
    const userCheck = await clientUserService.accountStatus({ username: email });
    if (!userCheck.success) {
      return res.status(404).json({ success: false, code: 'USER_NOT_FOUND', message: 'Email này chưa được đăng ký trong hệ thống.' });
    }
    const result = await registrationOtpService.send(email);
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) {
    console.error('[Reset Password OTP]', error);
    res.status(error.code === 'OTP_MAIL_NOT_CONFIGURED' ? 503 : 500).json({ success: false, code: error.code || 'OTP_SEND_FAILED', message: error.message || 'Không thể gửi mã OTP.' });
  }
});

app.post('/api/client-auth/reset-password', async (req, res) => {
  try {
    const email = registrationOtpService.normalizeGmail(req.body?.email || req.body?.username);
    const verified = registrationOtpService.verify(email, req.body?.otp);
    if (!verified.success) return res.status(verified.status || 400).json(verified);
    const result = await clientUserService.resetPasswordByOtp({ ...req.body, email });
    if (result.success) registrationOtpService.verify(email, req.body?.otp, true);
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) {
    res.status(500).json({ success: false, code: 'AUTH_SERVER_ERROR', message: 'Không thể đặt lại mật khẩu.' });
  }
});

app.post('/api/client-auth/register', async (req, res) => {
  try {
    const email = registrationOtpService.normalizeGmail(req.body?.email || req.body?.username);
    const verified = registrationOtpService.verify(email, req.body?.otp);
    if (!verified.success) return res.status(verified.status || 400).json(verified);
    const result = await clientUserService.register({ ...req.body, username: email, email });
    if (result.success) registrationOtpService.verify(email, req.body?.otp, true);
    res.status(result.success ? 201 : result.status || 400).json(result);
  } catch (error) { res.status(500).json({ success: false, code: 'AUTH_SERVER_ERROR', message: 'Không thể đăng ký tài khoản.' }); }
});

app.post('/api/client-auth/login', async (req, res) => {
  try {
    const result = await clientUserService.login(req.body);
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) { res.status(500).json({ success: false, code: 'AUTH_SERVER_ERROR', message: 'Không thể đăng nhập tài khoản.' }); }
});

app.post('/api/client-auth/google', async (req, res) => {
  try {
    const result = await clientUserService.loginGoogle(req.body || {});
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) {
    console.error('[Google Auth]', error);
    res.status(500).json({ success: false, code: 'GOOGLE_AUTH_SERVER_ERROR', message: 'Không thể đăng nhập bằng Google.' });
  }
});

app.post('/api/client-auth/license-status', async (req, res) => {
  res.json({ success: true, data: await clientUserService.licenseStatus(req.body || {}) });
});

app.post('/api/client-auth/account-status', async (req, res) => {
  const result = await clientUserService.accountStatus(req.body || {});
  res.status(result.success ? 200 : result.status || 400).json(result);
});

app.post('/api/client-auth/company-employees', async (req, res) => {
  try {
    const result = await clientUserService.createCompanyEmployee(req.body || {});
    res.status(result.success ? 201 : result.status || 400).json(result);
  } catch (error) { res.status(500).json({ success: false, message: 'Không thể tạo nhân viên doanh nghiệp.' }); }
});

app.delete('/api/client-auth/company-employees', async (req, res) => {
  try {
    const result = await clientUserService.removeCompanyEmployee(req.body || {});
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) { res.status(500).json({ success: false, message: 'Không thể xóa nhân viên doanh nghiệp.' }); }
});

app.put('/api/client-auth/company-employees/permissions', async (req, res) => {
  try {
    const result = await clientUserService.updateCompanyEmployeePermissions(req.body || {});
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) { res.status(500).json({ success: false, message: 'Không thể đồng bộ quyền nhân viên doanh nghiệp.' }); }
});

app.get('/api/admin/client-users', requireAdmin, async (req, res) => {
  res.json({ success: true, data: await clientUserService.list() });
});

app.patch('/api/admin/client-users/:id/status', requireAdmin, async (req, res) => {
  try {
    const result = await clientUserService.setStatus(req.params.id, req.body.status);
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) { res.status(500).json({ success: false, message: 'Không thể cập nhật tài khoản.' }); }
});

app.patch('/api/admin/client-users/:id/password', requireAdmin, async (req, res) => {
  try {
    const result = await clientUserService.resetPassword(req.params.id, req.body.password);
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) { res.status(500).json({ success: false, message: 'Không thể đặt lại mật khẩu.' }); }
});

app.delete('/api/admin/client-users', requireAdmin, async (req, res) => {
  try { res.json(await clientUserService.removeAll()); }
  catch (error) { res.status(500).json({ success: false, message: 'Không thể xóa tất cả tài khoản.' }); }
});

app.delete('/api/admin/client-users/:id', requireAdmin, async (req, res) => {
  try {
    const result = await clientUserService.remove(req.params.id);
    res.status(result.success ? 200 : result.status || 400).json(result);
  } catch (error) { res.status(500).json({ success: false, message: 'Không thể xóa tài khoản.' }); }
});

// Trang chủ health check
app.get('/', async (req, res) => {
  res.json({
    status: 'online',
    service: 'FB Personal Messenger CRM - Central License Server',
    time: new Date().toISOString()
  });
});

/**
 * Bảng giá công khai cho màn hình thanh toán
 */
app.get('/api/pricing', async (req, res) => {
  try {
    res.json({ success: true, data: await licenseService.getPricingSettings() });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Không thể tải bảng giá', error: error.message });
  }
});

/**
 * 1. API Tạo đơn hàng thanh toán
 * Body: { months: 1, machines: 2 }
 */
app.post('/api/orders/create', async (req, res) => {
  try {
    const { months, machines, licenseKey } = req.body;
    const orderInfo = await licenseService.createOrder({ months, machines, licenseKey });
    res.json({ success: true, data: orderInfo });
  } catch (error) {
    console.error('[API Create Order Error]:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 2. API Kiểm tra trạng thái đơn hàng (Polling từ App Client)
 * GET /api/orders/status/:orderCode
 */
app.get('/api/orders/status/:orderCode', async (req, res) => {
  try {
    const { orderCode } = req.params;
    const order = await licenseService.getOrder(orderCode);

    if (!order) {
      return res.status(404).json({ success: false, message: 'Không tìm thấy đơn hàng' });
    }

    res.json({
      success: true,
      data: {
        orderCode: order.order_code,
        status: order.status,
        totalAmount: order.total_amount,
        keyValue: order.key_value || null,
        expiresAt: order.expires_at || null,
        paidAt: order.paid_at || null
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 3. Webhook nhận thông báo tiền vào từ SePay 24/7
 * POST /api/sepay/webhook
 */
app.post('/api/sepay/webhook', async (req, res) => {
  try {
    const payload = req.body;
    console.log('[SePay Webhook Received]:', JSON.stringify(payload));

    // SePay gửi payload dạng: { transferAmount: 198000, content: "FB889234 CHUYEN TIEN", ... }
    const content = [payload.content, payload.description, payload.referenceCode, payload.transactionContent]
      .filter(Boolean).join(' ');
    const rawAmount = payload.transferAmount ?? payload.amount ?? payload.transfer_amount ?? payload.creditAmount ?? 0;
    const transferAmount = Number(String(rawAmount).replace(/[^0-9.-]/g, ''));

    // Tìm mã đơn hàng FBXXXXXX trong nội dung chuyển khoản
    const match = String(content).replace(/\s+/g, '').match(/FB\d{6}/i);

    if (!match) {
      console.log('[SePay Webhook] Không tìm thấy mã đơn FBxxxxxx trong nội dung:', content);
      return res.json({ success: true, message: 'Bỏ qua - Không có mã đơn hàng hợp lệ' });
    }

    const orderCode = match[0].toUpperCase();
    const result = await licenseService.fulfillPayment(orderCode, transferAmount);

    if (result.success) {
      return res.json({ success: true, message: 'Xử lý thanh toán và sinh Key thành công', data: result });
    } else {
      return res.status(400).json({ success: false, message: result.reason || 'Xử lý thất bại' });
    }
  } catch (error) {
    console.error('[SePay Webhook Error]:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 4. API Kích hoạt License Key cho 1 máy tính
 * Body: { key: "KEY-XXXX", machineId: "CPU-1234", deviceName: "PC-Sales" }
 */
app.post('/api/license/activate', async (req, res) => {
  try {
    const { key, machineId, deviceName, clientUsername } = req.body;
    const result = await licenseService.activateLicense({ key, machineId, deviceName });

    if (result.success) {
      if (clientUsername) await clientUserService.bindLicense(clientUsername, key);
      res.json(result);
    } else {
      res.status(400).json(result);
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 4b. Lưu tên công ty gắn với License Key sau thanh toán
 * Body: { key: "KEY-XXXX", companyName: "Tên công ty" }
 */
app.post('/api/license/company', async (req, res) => {
  try {
    const result = await licenseService.setCompanyName(req.body || {});
    if (!result.success) return res.status(result.status || 400).json(result);
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, message: 'Không thể lưu tên công ty', error: error.message });
  }
});

/**
 * 5. API Hủy kích hoạt / Đăng xuất Key khỏi 1 máy
 * Body: { key: "KEY-XXXX", machineId: "CPU-1234" }
 */
app.post('/api/license/deactivate', async (req, res) => {
  try {
    const { key, machineId } = req.body;
    const result = await licenseService.deactivateDevice({ key, machineId });
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 6. API Verify bản quyền khi App Client khởi động
 * Body: { key: "KEY-XXXX", machineId: "CPU-1234" }
 */
app.post('/api/license/verify', async (req, res) => {
  try {
    const { key, machineId } = req.body;
    const result = await licenseService.verifyLicense({ key, machineId });
    res.json(result);
  } catch (error) {
    res.status(500).json({ valid: false, error: error.message });
  }
});

/**
 * 7. Admin API: Lấy danh sách Keys & Devices
 */
app.get('/api/admin/licenses', async (req, res) => {
  try {
    if (!isAdminRequest(req)) {
      return res.status(401).json({ success: false, message: 'Mật khẩu Admin không đúng' });
    }
    const licenses = await licenseService.getAllLicenses();
    res.json({ success: true, data: licenses });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

app.get('/api/admin/pricing', async (req, res) => {
  if (!isAdminRequest(req)) {
    return res.status(401).json({ success: false, message: 'Mật khẩu Admin không đúng' });
  }
  res.json({ success: true, data: await licenseService.getPricingSettings() });
});

app.put('/api/admin/pricing', async (req, res) => {
  try {
    if (!isAdminRequest(req)) {
      return res.status(401).json({ success: false, message: 'Mật khẩu Admin không đúng' });
    }
    const result = await licenseService.updatePricingSettings(req.body);
    if (!result.success) return res.status(result.status || 400).json(result);
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, message: 'Không thể cập nhật bảng giá', error: error.message });
  }
});

/**
 * 8. Admin API: Xóa / Gỡ thiết bị thủ công
 */
app.post('/api/admin/remove-device', async (req, res) => {
  try {
    if (!isAdminRequest(req)) {
      return res.status(401).json({ success: false, message: 'Mật khẩu Admin không đúng' });
    }
    const { deviceId } = req.body;
    const result = await licenseService.removeDeviceAdmin(deviceId);
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * 9. Admin API: Xóa vĩnh viễn License Key
 */
app.delete('/api/admin/licenses/:licenseId', async (req, res) => {
  try {
    if (!isAdminRequest(req)) {
      return res.status(401).json({ success: false, message: 'Mật khẩu Admin không đúng' });
    }

    const licenseId = Number(req.params.licenseId);
    if (!Number.isInteger(licenseId) || licenseId <= 0) {
      return res.status(400).json({ success: false, message: 'License ID không hợp lệ' });
    }

    const result = await licenseService.deleteLicenseAdmin(licenseId);
    if (!result.success) return res.status(result.status || 400).json(result);
    res.json(result);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// =========================================================================
// CLOUD RELAY 24/7 ENDPOINTS (Cho Mobile & Webhook độc lập khi PC tắt)
// =========================================================================

/**
 * 10a. Xác thực Webhook với Meta (GET /api/webhook/facebook)
 */
app.get('/api/webhook/facebook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expectedToken = (process.env.WEBHOOK_VERIFY_TOKEN || 'crmwb_verify_token').trim();

  if (mode === 'subscribe' && (token === expectedToken || String(token).startsWith('crmwb_'))) {
    console.log('[Cloud Webhook] Xác thực Webhook Meta thành công!');
    return res.status(200).send(challenge);
  }
  res.status(403).send('Forbidden: Invalid verify token');
});

/**
 * 10b. Tiếp nhận Webhook tin nhắn từ Meta 24/24 (POST /api/webhook/facebook)
 */
app.post('/api/webhook/facebook', async (req, res) => {
  // Trả về 200 ngay lập tức cho Meta theo chuẩn yêu cầu
  res.status(200).send('EVENT_RECEIVED');
  try {
    const result = await cloudRelayService.ingestWebhookEvent(req.body);
    if (result.ingested > 0) {
      console.log(`[Cloud Webhook 24/7] Đã tiếp nhận ${result.ingested} tin nhắn vào Cloud Cache.`);
    }
  } catch (err) {
    console.error('[Cloud Webhook Error]:', err.message);
  }
});

/**
 * 11. Đăng ký / Lưu Page Access Token lên Cloud Server
 * Body: { pageId, pageName, accessToken, companyAdminId }
 */
app.post('/api/cloud/pages/register', async (req, res) => {
  try {
    const { pageId, pageName, accessToken, companyAdminId } = req.body || {};
    if (!pageId || !accessToken) {
      return res.status(400).json({ success: false, message: 'Thiếu pageId hoặc accessToken' });
    }
    await cloudRelayService.registerPageToken({ pageId, pageName, accessToken, companyAdminId });
    res.json({ success: true, message: 'Đăng ký Page Token lên Cloud thành công' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 12. Lấy danh sách Page đã đăng ký trên Cloud
 */
app.get('/api/cloud/pages', async (req, res) => {
  try {
    const companyAdminId = req.query.companyAdminId ? Number(req.query.companyAdminId) : null;
    const pages = await cloudRelayService.listPageTokens(companyAdminId);
    res.json({ success: true, data: pages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 13. Gửi tin nhắn Fanpage trực tiếp qua Meta Graph API 24/24 (Dành cho Mobile)
 * Body: { pageId, recipientPsid, text, mediaUrl, mediaType }
 */
app.post('/api/cloud/page/send-message', async (req, res) => {
  try {
    const { pageId, recipientPsid, text, mediaUrl, mediaType } = req.body || {};
    if (!pageId || !recipientPsid || (!text && !mediaUrl)) {
      return res.status(400).json({ success: false, message: 'Thiếu thông tin gửi tin nhắn (pageId, recipientPsid, text/media)' });
    }
    const result = await cloudRelayService.sendPageMessage({ pageId, recipientPsid, text, mediaUrl, mediaType });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 14. Lấy tin nhắn mới từ Cloud Cache (cho Mobile đọc và PC đồng bộ khi khởi động)
 * Query: ?pageId=...&sinceTimestamp=...&limit=...
 */
app.get('/api/cloud/messages', async (req, res) => {
  try {
    const { pageId, sinceTimestamp, limit } = req.query;
    const messages = await cloudRelayService.getRecentMessages({
      pageId,
      sinceTimestamp: Number(sinceTimestamp) || 0,
      limit: Math.min(200, Number(limit) || 50)
    });
    res.json({ success: true, data: messages });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 15. Đăng ký FCM Device Token cho thiết bị di động
 * Body: { userId, token, platform }
 */
app.post('/api/cloud/devices/register-token', async (req, res) => {
  try {
    const { userId, token, platform } = req.body || {};
    if (!token) return res.status(400).json({ success: false, message: 'Thiếu token' });
    await cloudRelayService.saveDeviceToken({ userId, token, platform });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * 16. Bắn thông báo thử nghiệm tới thiết bị di động
 * Body: { token, title, body, userId }
 */
app.post('/api/cloud/notifications/test', async (req, res) => {
  try {
    const { token, title, body, userId } = req.body || {};
    const result = await pushNotificationService.sendTestNotification({ token, title, body, userId });
    res.json({ success: true, result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Serve Admin UI Dashboard HTML
app.get('/admin', async (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

async function start() {
  await require('./db').ready;
  app.listen(PORT, () => {
  console.log(`=======================================================`);
  console.log(`🚀 Central License Server đang chạy tại: http://localhost:${PORT}`);
  console.log(`🌐 Admin Dashboard: http://localhost:${PORT}/admin`);
  console.log(`=======================================================`);
  });
}

start().catch((error) => {
  console.error('[Startup] MySQL initialization failed:', error);
  process.exitCode = 1;
});
