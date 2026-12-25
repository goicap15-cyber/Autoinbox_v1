const { CentralAuthError } = require('../services/CentralAuthClient');
const { isLocalDevRequest } = require('../utils/localDevAccess');
const { sendAuthError, renderGoogleAuthExternalPage } = require('../views/apiResponse.view');

function createAuthController({
  authService,
  licenseChecker,
  centralAuthClient,
  enterpriseAccess,
  io,
  getIo,
  extensionConnections,
  getActiveExtensionsCount,
  runtimeVersion,
}) {
  let latestLocalSession = null;
  function beginSession(session) {
    latestLocalSession = null;
    if (licenseChecker && !licenseChecker.getSavedKey(session.user.username)) licenseChecker.removeKey();
  }
  const resolveIo = () => (typeof getIo === 'function' ? getIo() : io);
  const resolveActiveExtensions = () => (
    typeof getActiveExtensionsCount === 'function'
      ? getActiveExtensionsCount()
      : (extensionConnections?.size || 0)
  );

  return {
    async registerOtp(req, res) {
      try {
        const data = await centralAuthClient.requestRegistrationOtp(req.body?.email);
        res.json({ success: true, data });
      } catch (error) {
        sendAuthError(res, error);
      }
    },

    async resetPasswordOtp(req, res) {
      try {
        const data = await centralAuthClient.requestResetPasswordOtp(req.body?.email);
        res.json({ success: true, data });
      } catch (error) {
        sendAuthError(res, error);
      }
    },

    async resetPassword(req, res) {
      try {
        const data = await centralAuthClient.resetPassword(req.body || {});
        res.json({ success: true, message: data?.message || 'Đặt lại mật khẩu thành công!' });
      } catch (error) {
        sendAuthError(res, error);
      }
    },

    async register(req, res) {
      try {
        const user = await authService.registerManaged(req.body || {}, centralAuthClient);
        const session = authService.login(req.body || {});
        beginSession(session);
        res.setHeader('Set-Cookie', authService.sessionCookie(session.token));
        res.status(201).json({ success: true, user });
      } catch (error) {
        sendAuthError(res, error);
      }
    },

    async login(req, res) {
      try {
        const session = isLocalDevRequest(req, 'LOCAL_DEV_AUTH')
          ? authService.login(req.body || {})
          : await authService.loginManaged(req.body || {}, centralAuthClient);
        beginSession(session);
        res.setHeader('Set-Cookie', authService.sessionCookie(session.token));
        res.json({ success: true, user: session.user });
      } catch (error) {
        sendAuthError(res, error);
      }
    },

    async loginGoogle(req, res) {
      try {
        const session = await authService.loginGoogleManaged(req.body || {}, centralAuthClient);
        beginSession(session);
        res.setHeader('Set-Cookie', authService.sessionCookie(session.token));
        latestLocalSession = { token: session.token, user: session.user, expiresAt: Date.now() + 60000 };
        const liveIo = resolveIo();
        if (liveIo) liveIo.emit('AUTH_SUCCESS', { user: session.user, token: session.token });
        res.json({ success: true, user: session.user });
      } catch (error) {
        sendAuthError(res, error);
      }
    },

    getLatestLocalSession(req, res) {
      if (latestLocalSession && Date.now() < latestLocalSession.expiresAt) {
        const sessionData = latestLocalSession;
        latestLocalSession = null;
        res.setHeader('Set-Cookie', authService.sessionCookie(sessionData.token));
        return res.json({ success: true, user: sessionData.user, token: sessionData.token });
      }
      return res.status(404).json({ success: false });
    },

    claimToken(req, res) {
      const { token } = req.body || {};
      if (!token) return res.status(400).json({ success: false, message: 'Thiếu token' });
      res.setHeader('Set-Cookie', authService.sessionCookie(token));
      return res.json({ success: true });
    },

    googleAuthExternal(req, res) {
      res.send(renderGoogleAuthExternalPage());
    },

    async me(req, res) {
      const user = authService.getRequestUser(req);
      if (!user) return res.status(401).json({ success: false, code: 'AUTH_REQUIRED' });
      if (isLocalDevRequest(req, 'LOCAL_DEV_AUTH')) {
        return res.json({ success: true, user });
      }
      try {
        const status = await centralAuthClient.accountStatus(user.username);
        if (status?.data?.company_role && status.data.company_role !== user.company_role) {
          authService.db.prepare('UPDATE users SET company_role=? WHERE id=?').run(status.data.company_role, user.id);
          user.company_role = status.data.company_role;
        }
        if (Array.isArray(status?.data?.permissions) && user.company_role === 'EMPLOYEE') {
          const serialized = JSON.stringify(status.data.permissions);
          authService.db.prepare('UPDATE users SET permissions=? WHERE id=?').run(serialized, user.id);
          user.permissions = enterpriseAccess.getEffectivePermissions({ ...user, permissions: status.data.permissions });
        }
      } catch (error) {
        if (error instanceof CentralAuthError && ['USER_NOT_FOUND', 'ACCOUNT_BLOCKED'].includes(error.code)) {
          authService.revokeRequestSession(req);
          res.setHeader('Set-Cookie', authService.clearCookie());
          return res.status(401).json({ success: false, code: error.code, message: error.message });
        }
      }
      return res.json({ success: true, user });
    },

    logout(req, res) {
      const user = authService.getRequestUser(req);
      latestLocalSession = null;
      if (user && licenseChecker && (!licenseChecker.owner || licenseChecker.getSavedKey(user.username))) {
        try { licenseChecker.removeKey(); }
        catch { return res.status(500).json({success:false,message:'Không thể xóa key trên máy.'}); }
      }
      authService.revokeRequestSession(req);
      res.setHeader('Set-Cookie', authService.clearCookie());
      res.json({ success: true });
    },

    health(req, res) {
      res.json({
        status: 'OK',
        uptime: process.uptime(),
        db: 'SQLite WAL Mode',
        activeExtensions: resolveActiveExtensions(),
        instance_token: process.env.CRM_INSTANCE_TOKEN || null,
        runtime_version: runtimeVersion,
        pid: process.pid,
      });
    },
  };
}

module.exports = { createAuthController };
