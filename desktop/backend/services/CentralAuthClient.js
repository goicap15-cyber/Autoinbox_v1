const { getMachineId } = require('../utils/machineId');

const { isIP } = require('node:net');

// Do not send credentials to the trace endpoint or follow redirects.
async function lookupPublicIp(baseUrl) {
  try {
    const url = new URL('/cdn-cgi/trace', baseUrl);
    if (url.protocol !== 'https:') return;
    const res = await fetch(url, { signal: AbortSignal.timeout(2000), redirect: 'error',
      cache: 'no-store', credentials: 'omit' });
    if (!res.ok || !res.headers.get('content-type')?.startsWith('text/plain')) return;
    const ip = /^ip=([a-fA-F0-9:.]{2,45})\r?$/m.exec(await res.text())?.[1];
    if (ip && isIP(ip)) return ip;
  } catch { /* Optional metadata must never block authentication. */ }
}

class CentralAuthError extends Error {
  constructor(code, message, status = 400) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

class CentralAuthClient {
  constructor(baseUrl = process.env.LICENSE_SERVER_URL || 'https://easychat.vn/license_server') {
    this.baseUrl = String(baseUrl).replace(/\/$/, '');
  }

  async request(path, credentials) {
    const payload = { ...credentials, machineId: getMachineId() };
    delete payload.desktopIp;
    if (['/api/client-auth/register','/api/client-auth/login','/api/client-auth/google'].includes(path)) {
      payload.desktopIp = await lookupPublicIp(this.baseUrl);
    }
    let response;
    try {
      response = await fetch(this.baseUrl + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    } catch (error) {
      throw new CentralAuthError('CENTRAL_AUTH_UNAVAILABLE', 'Không thể kết nối máy chủ tài khoản.', 503);
    }
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body.success) throw new CentralAuthError(body.code || 'CENTRAL_AUTH_FAILED', body.message || 'Máy chủ tài khoản từ chối yêu cầu.', response.status);
    return body.data;
  }

  register(credentials) { return this.request('/api/client-auth/register', credentials); }
  requestRegistrationOtp(email) { return this.request('/api/client-auth/register-otp', { email }); }
  requestResetPasswordOtp(email) { return this.request('/api/client-auth/reset-password-otp', { email }); }
  resetPassword(data) { return this.request('/api/client-auth/reset-password', data); }
  login(credentials) { return this.request('/api/client-auth/login', credentials); }
  google(credential) { return this.request('/api/client-auth/google', { credential }); }
  accountStatus(username) { return this.request('/api/client-auth/account-status', { username }); }
}

module.exports = { CentralAuthClient, CentralAuthError };
