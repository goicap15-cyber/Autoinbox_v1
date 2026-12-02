const express = require('express');
const { createAuthController } = require('../controllers/auth.controller');

function createAuthRouter(ctx) {
  const router = express.Router();
  const ctrl = createAuthController(ctx);

  router.post('/api/auth/register-otp', ctrl.registerOtp);
  router.post('/api/auth/reset-password-otp', ctrl.resetPasswordOtp);
  router.post('/api/auth/reset-password', ctrl.resetPassword);
  router.post('/api/auth/register', ctrl.register);
  router.post('/api/auth/login', ctrl.login);
  router.post('/api/auth/google', ctrl.loginGoogle);
  router.get('/api/auth/latest-local-session', ctrl.getLatestLocalSession);
  router.post('/api/auth/claim-token', ctrl.claimToken);
  router.get('/google-auth-external', ctrl.googleAuthExternal);
  router.get('/api/auth/me', ctrl.me);
  router.post('/api/auth/logout', ctrl.logout);
  router.get('/api/health', ctrl.health);

  return router;
}

module.exports = { createAuthRouter };
