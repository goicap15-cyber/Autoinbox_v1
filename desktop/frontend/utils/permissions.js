export const PERMISSIONS = Object.freeze({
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

const DEFAULT_EMPLOYEE_PERMISSIONS = [
  PERMISSIONS.CHAT_REPLY,
  PERMISSIONS.SEARCH_USE,
  PERMISSIONS.ACCOUNTS_CONNECT,
];

export function isCompanyAdmin(user) {
  if (!user) return false;
  if (user.company_role === 'ADMIN') return true;
  if (user.role === 'ADMIN' && user.username === 'admin') return true;
  return user.company_role !== 'EMPLOYEE';
}

export function hasPermission(user, permission) {
  if (!user || !permission) return false;
  if (isCompanyAdmin(user)) return true;
  if (Array.isArray(user.permissions)) {
    return user.permissions.includes(permission);
  }
  return DEFAULT_EMPLOYEE_PERMISSIONS.includes(permission);
}
