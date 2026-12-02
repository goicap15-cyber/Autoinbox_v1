const {
  PERMISSIONS,
  PERMISSION_CATALOG,
  PERMISSION_PRESETS,
  requirePermission,
  createApiPermissionGuard,
} = require('../utils/permissions');

const PUBLIC_API_PREFIXES = [
  '/payment/sepay-webhook',
  '/orders/create',
  '/orders/status',
  '/extension/reload',
  '/avatars/',
];

function createPublicOrAuthenticatedApiMiddleware(authService) {
  const requireAuthenticatedApi = authService.middleware();
  return function publicOrAuthenticatedApiMiddleware(req, res, next) {
    if (PUBLIC_API_PREFIXES.some((pathPrefix) => req.path.startsWith(pathPrefix))) {
      return next();
    }
    return requireAuthenticatedApi(req, res, next);
  };
}

function createRequireCompanyAdmin(enterpriseAccess) {
  return function requireCompanyAdmin(req, res, next) {
    if (enterpriseAccess.isCompanyAdmin(req.user) || (req.user?.role === 'ADMIN' && req.user?.username === 'admin')) {
      return next();
    }
    return res.status(403).json({ success: false, error: 'Chỉ Admin doanh nghiệp được sử dụng chức năng này.' });
  };
}

module.exports = {
  PERMISSIONS,
  PERMISSION_CATALOG,
  PERMISSION_PRESETS,
  requirePermission,
  createApiPermissionGuard,
  createPublicOrAuthenticatedApiMiddleware,
  createRequireCompanyAdmin,
};
