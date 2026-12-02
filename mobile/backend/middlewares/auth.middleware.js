const auth = require('../services/auth.service');
module.exports = { requireMobileAuth: auth.middleware, AuthError: auth.AuthError };
