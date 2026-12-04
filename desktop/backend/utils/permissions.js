const PERMISSIONS = Object.freeze({
  CHAT_REPLY: 'chat.reply',
  SEARCH_USE: 'search.use',
  COMMENT_LEADS_USE: 'comment_leads.use',
  EXPORT_EXCEL: 'export.excel',
  CAMPAIGNS_MANAGE: 'campaigns.manage',
  AUTOMATION_CONFIG: 'automation.config',
  ACCOUNTS_CONNECT: 'accounts.connect',
  ACCOUNTS_ADMIN: 'accounts.admin',
  COMPANY_ADMIN: 'company.admin',
});

const PERMISSION_CATALOG = Object.freeze([
  {
    key: PERMISSIONS.CHAT_REPLY,
    label: 'Trực chat & trả lời',
    description: 'Đọc/trả lời tin nhắn, gắn nhãn và nhắc lịch trên Nick/Page được gán',
    adminOnly: false,
    defaultForEmployee: true,
  },
  {
    key: PERMISSIONS.SEARCH_USE,
    label: 'Tìm kiếm toàn văn',
    description: 'Tìm kiếm hội thoại và tin nhắn trong phạm vi tài khoản được gán',
    adminOnly: false,
    defaultForEmployee: true,
  },
  {
    key: PERMISSIONS.ACCOUNTS_CONNECT,
    label: 'Kết nối / chạy nền FB',
    description: 'Mở, tắt hoặc đồng bộ lại các Nick/Page đã được gán cho mình',
    adminOnly: false,
    defaultForEmployee: true,
  },
  {
    key: PERMISSIONS.COMMENT_LEADS_USE,
    label: 'Khách bình luận',
    description: 'Xem, quét và nhắn tin cho khách bình luận bài viết',
    adminOnly: false,
    defaultForEmployee: false,
  },
  {
    key: PERMISSIONS.CAMPAIGNS_MANAGE,
    label: 'Chiến dịch hàng loạt',
    description: 'Tạo, chỉnh sửa và chạy/dừng chiến dịch gửi tin nhắn hàng loạt',
    adminOnly: false,
    defaultForEmployee: false,
  },
  {
    key: PERMISSIONS.AUTOMATION_CONFIG,
    label: 'Cấu hình Tự động hóa & AI',
    description: 'Chỉnh sửa kịch bản Auto-Reply, Cài đặt AI và Tự động lấy SĐT',
    adminOnly: false,
    defaultForEmployee: false,
  },
  {
    key: PERMISSIONS.EXPORT_EXCEL,
    label: 'Xuất dữ liệu Excel',
    description: 'Tải file Excel danh sách khách hàng, SĐT và khách bình luận',
    adminOnly: false,
    defaultForEmployee: false,
  },
  {
    key: PERMISSIONS.ACCOUNTS_ADMIN,
    label: 'Quản trị tài khoản FB',
    description: 'Thêm/xóa Nick & Page, import VietSeeding, cấu hình Page API / App Meta',
    adminOnly: true,
    defaultForEmployee: false,
  },
  {
    key: PERMISSIONS.COMPANY_ADMIN,
    label: 'Nhân viên & Bản quyền',
    description: 'Tạo/xóa nhân viên, cấp quyền và quản lý License Key',
    adminOnly: true,
    defaultForEmployee: false,
  },
]);

const ALL_PERMISSIONS = Object.freeze(PERMISSION_CATALOG.map((p) => p.key));
const ADMIN_ONLY_PERMISSIONS = Object.freeze(PERMISSION_CATALOG.filter((p) => p.adminOnly).map((p) => p.key));
const ASSIGNABLE_PERMISSIONS = Object.freeze(PERMISSION_CATALOG.filter((p) => !p.adminOnly).map((p) => p.key));
const DEFAULT_EMPLOYEE_PERMISSIONS = Object.freeze(
  PERMISSION_CATALOG.filter((p) => !p.adminOnly && p.defaultForEmployee).map((p) => p.key)
);

const ASSIGNABLE_SET = new Set(ASSIGNABLE_PERMISSIONS);

const PERMISSION_PRESETS = Object.freeze([
  {
    id: 'sale_basic',
    label: 'Sale trực chat',
    description: 'Chỉ trực chat, tìm kiếm và kết nối tài khoản được gán (không xuất Excel)',
    permissions: [PERMISSIONS.CHAT_REPLY, PERMISSIONS.SEARCH_USE, PERMISSIONS.ACCOUNTS_CONNECT],
  },
  {
    id: 'sale_marketing',
    label: 'Sale + Bình luận & Chiến dịch',
    description: 'Trực chat, xử lý khách bình luận và chạy chiến dịch hàng loạt',
    permissions: [
      PERMISSIONS.CHAT_REPLY,
      PERMISSIONS.SEARCH_USE,
      PERMISSIONS.ACCOUNTS_CONNECT,
      PERMISSIONS.COMMENT_LEADS_USE,
      PERMISSIONS.CAMPAIGNS_MANAGE,
    ],
  },
  {
    id: 'shift_manager',
    label: 'Quản lý ca',
    description: 'Toàn bộ quyền vận hành bao gồm Tự động hóa/AI và Xuất Excel (trừ quản trị Key & Nhân viên)',
    permissions: [...ASSIGNABLE_PERMISSIONS],
  },
]);

function isAdminUser(user) {
  if (!user) return false;
  if (user.company_role === 'ADMIN') return true;
  if (user.role === 'ADMIN' && user.username === 'admin') return true;
  return false;
}

function parseStoredPermissions(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  let arr = raw;
  if (typeof raw === 'string') {
    try {
      arr = JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }
  if (!Array.isArray(arr)) return null;
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const key = String(item || '').trim();
    if (ASSIGNABLE_SET.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function sanitizeAssignablePermissions(list) {
  if (!Array.isArray(list)) {
    throw Object.assign(new Error('Danh sách quyền phải là một mảng.'), { status: 400 });
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = String(item || '').trim();
    if (!ASSIGNABLE_SET.has(key)) {
      throw Object.assign(new Error(`Mã quyền không hợp lệ hoặc chỉ dành cho Admin: ${key}`), { status: 400 });
    }
    if (!seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

function getEffectivePermissions(user) {
  if (!user) return [];
  if (isAdminUser(user)) return [...ALL_PERMISSIONS];
  const stored = parseStoredPermissions(user.permissions);
  if (stored === null) return [...DEFAULT_EMPLOYEE_PERMISSIONS];
  return stored;
}

function hasPermission(user, permission) {
  if (!user || !permission) return false;
  if (isAdminUser(user)) return true;
  return getEffectivePermissions(user).includes(permission);
}

const PERMISSION_LABELS = Object.freeze(
  PERMISSION_CATALOG.reduce((acc, item) => {
    acc[item.key] = item.label;
    return acc;
  }, {})
);

function resolveRequiredPermission(method, apiPath) {
  const m = String(method || 'GET').toUpperCase();
  const p = String(apiPath || '').split('?')[0];

  // 1. Export Excel / CSV
  if (p === '/api/comment-leads/export' || p.startsWith('/api/leads/export/')) {
    return PERMISSIONS.EXPORT_EXCEL;
  }

  // 2. Comment Leads
  if (p === '/api/comment-leads' || p.startsWith('/api/comment-leads/')) {
    return PERMISSIONS.COMMENT_LEADS_USE;
  }

  // 3. Campaigns & Broadcast
  if (
    p === '/api/campaigns' ||
    p.startsWith('/api/campaigns/') ||
    p.startsWith('/api/broadcast/') ||
    /^\/api\/accounts\/[^/]+\/broadcast(\/|$)/.test(p)
  ) {
    return PERMISSIONS.CAMPAIGNS_MANAGE;
  }

  // 4. Automation & AI config
  if (
    p.startsWith('/api/auto-replies/') ||
    /^\/api\/accounts\/[^/]+\/auto-replies(\/|$)/.test(p) ||
    /^\/api\/accounts\/[^/]+\/ai-config(\/|$)/.test(p) ||
    p === '/api/settings/phone-automation'
  ) {
    return PERMISSIONS.AUTOMATION_CONFIG;
  }

  // 5. Account Admin (VietSeeding, Page API setup/tokens/Meta apps, Auto-relogin credentials)
  if (
    p.startsWith('/api/accounts/vietseeding/') ||
    /^\/api\/accounts\/[^/]+\/login-credentials$/.test(p) ||
    (p === '/api/page-api/config' && m !== 'GET') ||
    p === '/api/page-api/import-tokens' ||
    p === '/api/page-api/register-input' ||
    p === '/api/page-api/resend-sms' ||
    /^\/api\/page-api\/accounts\/[^/]+\/(create-app|delete-app|page-setup)$/.test(p)
  ) {
    return PERMISSIONS.ACCOUNTS_ADMIN;
  }

  // 6. Account Connect (start/stop/open/background)
  if (m === 'POST' && /^\/api\/accounts\/[^/]+\/(start|stop|open|background)$/.test(p)) {
    return PERMISSIONS.ACCOUNTS_CONNECT;
  }

  // 7. Search
  if (p === '/api/search') {
    return PERMISSIONS.SEARCH_USE;
  }

  return null;
}

function requirePermission(permission) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ success: false, code: 'AUTH_REQUIRED', error: 'Vui lòng đăng nhập để tiếp tục.' });
    }
    if (hasPermission(req.user, permission)) return next();
    const label = PERMISSION_LABELS[permission] || permission;
    return res.status(403).json({
      success: false,
      code: 'PERMISSION_DENIED',
      required_permission: permission,
      error: `Bạn chưa được cấp quyền "${label}". Vui lòng liên hệ Admin doanh nghiệp.`,
    });
  };
}

function createApiPermissionGuard() {
  return (req, res, next) => {
    if (!req.user) return next();
    const fullPath = req.baseUrl ? `${req.baseUrl}${req.path}` : req.path;
    const required = resolveRequiredPermission(req.method, fullPath);
    if (!required) return next();
    return requirePermission(required)(req, res, next);
  };
}

module.exports = {
  PERMISSIONS,
  PERMISSION_CATALOG,
  PERMISSION_PRESETS,
  PERMISSION_LABELS,
  ALL_PERMISSIONS,
  ADMIN_ONLY_PERMISSIONS,
  ASSIGNABLE_PERMISSIONS,
  DEFAULT_EMPLOYEE_PERMISSIONS,
  isAdminUser,
  parseStoredPermissions,
  sanitizeAssignablePermissions,
  getEffectivePermissions,
  hasPermission,
  resolveRequiredPermission,
  requirePermission,
  createApiPermissionGuard,
};
