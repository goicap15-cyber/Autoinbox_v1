module.exports = {
  ok: (res, data = {}) => res.json({ success: true, ...data }),
  fail: (res, status, code, message) => res.status(status).json({ success: false, code, message }),
};
