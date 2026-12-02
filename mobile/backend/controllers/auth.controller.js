const express = require('express');
const auth = require('../services/auth.service');

const ah = (fn) => (req, res, next) => fn(req, res, next).catch(next);
const router = express.Router();

router.post('/login', ah(async (req, res) => {
  const { username, password } = req.body || {};
  const result = await auth.login(username, password);
  res.setHeader('Set-Cookie', auth.sessionCookie(result.token));
  res.json({ success: true, user: result.user, expires_at: result.expiresAt.toISOString() });
}));

router.get('/me', auth.middleware(), (req, res) => {
  res.json({ success: true, user: req.user });
});

router.post('/logout', auth.middleware(), ah(async (req, res) => {
  await auth.revokeSession(req.sessionToken);
  res.setHeader('Set-Cookie', auth.clearSessionCookie());
  res.json({ success: true });
}));

module.exports = router;
