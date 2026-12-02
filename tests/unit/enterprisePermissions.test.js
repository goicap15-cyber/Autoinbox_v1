const test = require('node:test');
const assert = require('node:assert/strict');
const { getTestDatabase } = require('../helpers/testDatabase');
const { AuthService } = require('../../desktop/backend/services/AuthService');
const { EnterpriseAccessService } = require('../../desktop/backend/services/EnterpriseAccessService');
const {
  PERMISSIONS,
  ALL_PERMISSIONS,
  DEFAULT_EMPLOYEE_PERMISSIONS,
  getEffectivePermissions,
  hasPermission,
  resolveRequiredPermission,
  createApiPermissionGuard,
} = require('../../desktop/backend/utils/permissions');

function withDb(run) {
  const db = getTestDatabase(':memory:');
  try {
    return run(db);
  } finally {
    db.close();
  }
}

test('company ADMIN always receives all permissions regardless of stored column', () => withDb((db) => {
  const auth = new AuthService(db);
  const access = new EnterpriseAccessService(db);
  const admin = auth.register({ username: 'owner_one', password: 'password123' });

  assert.equal(admin.company_role, 'ADMIN');
  assert.deepEqual(admin.permissions, [...ALL_PERMISSIONS]);
  assert.equal(access.hasPermission(admin, PERMISSIONS.EXPORT_EXCEL), true);
  assert.equal(access.hasPermission(admin, PERMISSIONS.COMPANY_ADMIN), true);
}));

test('new EMPLOYEE with NULL permissions gets safe default permissions (no export/campaigns/automation)', () => withDb((db) => {
  const auth = new AuthService(db);
  const access = new EnterpriseAccessService(db);
  const admin = auth.register({ username: 'owner_two', password: 'password123' });
  const emp = access.createEmployee(admin, { username: 'sale_one', password: 'password123' });

  const session = auth.login({ username: 'sale_one', password: 'password123' });
  assert.equal(session.user.company_role, 'EMPLOYEE');
  assert.deepEqual(session.user.permissions, [...DEFAULT_EMPLOYEE_PERMISSIONS]);
  assert.equal(hasPermission(session.user, PERMISSIONS.CHAT_REPLY), true);
  assert.equal(hasPermission(session.user, PERMISSIONS.SEARCH_USE), true);
  assert.equal(hasPermission(session.user, PERMISSIONS.ACCOUNTS_CONNECT), true);
  assert.equal(hasPermission(session.user, PERMISSIONS.EXPORT_EXCEL), false);
  assert.equal(hasPermission(session.user, PERMISSIONS.CAMPAIGNS_MANAGE), false);
  assert.equal(hasPermission(session.user, PERMISSIONS.AUTOMATION_CONFIG), false);
  assert.equal(hasPermission(session.user, PERMISSIONS.ACCOUNTS_ADMIN), false);
  assert.equal(hasPermission(session.user, PERMISSIONS.COMPANY_ADMIN), false);

  const listed = access.listEmployees(admin);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, emp.id);
  assert.equal(listed[0].has_custom_permissions, false);
  assert.deepEqual(listed[0].permissions, [...DEFAULT_EMPLOYEE_PERMISSIONS]);
}));

test('setPermissions persists custom permissions and rejects admin-only or unknown keys', () => withDb((db) => {
  const auth = new AuthService(db);
  const access = new EnterpriseAccessService(db);
  const admin = auth.register({ username: 'owner_three', password: 'password123' });
  const emp = access.createEmployee(admin, { username: 'sale_two', password: 'password123' });

  // Reject admin-only permission
  assert.throws(
    () => access.setPermissions(admin, emp.id, [PERMISSIONS.CHAT_REPLY, PERMISSIONS.COMPANY_ADMIN]),
    (err) => err.status === 400
  );
  // Reject unknown permission
  assert.throws(
    () => access.setPermissions(admin, emp.id, ['unknown.perm']),
    (err) => err.status === 400
  );

  // Save valid custom permissions (including deduplication)
  const saved = access.setPermissions(admin, emp.id, [
    PERMISSIONS.CHAT_REPLY,
    PERMISSIONS.CAMPAIGNS_MANAGE,
    PERMISSIONS.CAMPAIGNS_MANAGE,
    PERMISSIONS.EXPORT_EXCEL,
  ]);
  assert.deepEqual(saved, [PERMISSIONS.CHAT_REPLY, PERMISSIONS.CAMPAIGNS_MANAGE, PERMISSIONS.EXPORT_EXCEL]);

  // Verify AuthService.getUserByToken & listEmployees reflect updated permissions
  const session = auth.login({ username: 'sale_two', password: 'password123' });
  const fromToken = auth.getUserByToken(session.token);
  assert.deepEqual(fromToken.permissions, saved);
  assert.equal(access.hasPermission(fromToken, PERMISSIONS.EXPORT_EXCEL), true);
  assert.equal(access.hasPermission(fromToken, PERMISSIONS.AUTOMATION_CONFIG), false);

  const listed = access.listEmployees(admin);
  assert.equal(listed[0].has_custom_permissions, true);
  assert.deepEqual(listed[0].permissions, saved);
}));

test('setPermissions blocks cross-company modification', () => withDb((db) => {
  const auth = new AuthService(db);
  const access = new EnterpriseAccessService(db);
  const adminA = auth.register({ username: 'owner_a', password: 'password123' });
  const adminB = auth.register({ username: 'owner_b', password: 'password123' });
  const empA = access.createEmployee(adminA, { username: 'sale_a', password: 'password123' });

  assert.throws(
    () => access.setPermissions(adminB, empA.id, [PERMISSIONS.CHAT_REPLY]),
    (err) => err.status === 404
  );
}));

test('getEffectivePermissions handles empty array explicitly (all assignable permissions revoked)', () => {
  const perms = getEffectivePermissions({ id: 2, username: 'sale', role: 'STAFF', company_role: 'EMPLOYEE', permissions: '[]' });
  assert.deepEqual(perms, []);
});

test('resolveRequiredPermission maps sensitive API routes accurately and leaves chat routes open', () => {
  // Sensitive routes
  assert.equal(resolveRequiredPermission('POST', '/api/leads/export/excel'), PERMISSIONS.EXPORT_EXCEL);
  assert.equal(resolveRequiredPermission('POST', '/api/leads/export/csv'), PERMISSIONS.EXPORT_EXCEL);
  assert.equal(resolveRequiredPermission('GET', '/api/comment-leads/export'), PERMISSIONS.EXPORT_EXCEL);
  assert.equal(resolveRequiredPermission('GET', '/api/comment-leads'), PERMISSIONS.COMMENT_LEADS_USE);
  assert.equal(resolveRequiredPermission('POST', '/api/comment-leads/scan'), PERMISSIONS.COMMENT_LEADS_USE);
  assert.equal(resolveRequiredPermission('POST', '/api/campaigns/123/start'), PERMISSIONS.CAMPAIGNS_MANAGE);
  assert.equal(resolveRequiredPermission('GET', '/api/campaigns/config'), PERMISSIONS.CAMPAIGNS_MANAGE);
  assert.equal(resolveRequiredPermission('POST', '/api/accounts/acc1/broadcast'), PERMISSIONS.CAMPAIGNS_MANAGE);
  assert.equal(resolveRequiredPermission('PUT', '/api/settings/phone-automation'), PERMISSIONS.AUTOMATION_CONFIG);
  assert.equal(resolveRequiredPermission('PUT', '/api/accounts/acc1/ai-config'), PERMISSIONS.AUTOMATION_CONFIG);
  assert.equal(resolveRequiredPermission('POST', '/api/accounts/acc1/auto-replies'), PERMISSIONS.AUTOMATION_CONFIG);
  assert.equal(resolveRequiredPermission('POST', '/api/page-api/accounts/acc1/create-app'), PERMISSIONS.ACCOUNTS_ADMIN);
  assert.equal(resolveRequiredPermission('POST', '/api/accounts/vietseeding/import'), PERMISSIONS.ACCOUNTS_ADMIN);
  assert.equal(resolveRequiredPermission('POST', '/api/accounts/acc1/start'), PERMISSIONS.ACCOUNTS_CONNECT);
  assert.equal(resolveRequiredPermission('GET', '/api/search?q=abc'), PERMISSIONS.SEARCH_USE);

  // Normal chat & attachment routes stay unblocked by feature permission guard
  assert.equal(resolveRequiredPermission('GET', '/api/threads'), null);
  assert.equal(resolveRequiredPermission('GET', '/api/threads/t1/messages'), null);
  assert.equal(resolveRequiredPermission('GET', '/api/campaign-attachments/file.jpg'), null);
  assert.equal(resolveRequiredPermission('POST', '/api/threads/t1/ai/pause'), null);
});

test('createApiPermissionGuard blocks unauthorized EMPLOYEE with 403 and allows ADMIN or granted EMPLOYEE', () => {
  const guard = createApiPermissionGuard();
  const invoke = (user, method, path) => {
    let passed = false;
    let statusCode = 200;
    let body = null;
    const req = { user, method, baseUrl: '/api', path: path.replace(/^\/api/, '') };
    const res = {
      status(code) { statusCode = code; return this; },
      json(payload) { body = payload; return this; },
    };
    guard(req, res, () => { passed = true; });
    return { passed, statusCode, body };
  };

  const defaultSale = { id: 2, username: 'sale', role: 'STAFF', company_role: 'EMPLOYEE', permissions: null };
  const admin = { id: 1, username: 'owner', role: 'STAFF', company_role: 'ADMIN', permissions: null };
  const grantedSale = { id: 3, username: 'sale_pro', role: 'STAFF', company_role: 'EMPLOYEE', permissions: [PERMISSIONS.EXPORT_EXCEL, PERMISSIONS.CAMPAIGNS_MANAGE] };

  // Default sale: blocked on export & campaigns & page-api admin, allowed on search & chat
  const blockedExport = invoke(defaultSale, 'POST', '/api/leads/export/excel');
  assert.equal(blockedExport.passed, false);
  assert.equal(blockedExport.statusCode, 403);
  assert.equal(blockedExport.body.code, 'PERMISSION_DENIED');

  const blockedCampaign = invoke(defaultSale, 'POST', '/api/campaigns/1/start');
  assert.equal(blockedCampaign.passed, false);
  assert.equal(blockedCampaign.statusCode, 403);

  assert.equal(invoke(defaultSale, 'GET', '/api/search').passed, true);
  assert.equal(invoke(defaultSale, 'GET', '/api/threads').passed, true);

  // Granted sale: allowed on export & campaigns, still blocked on accounts.admin
  assert.equal(invoke(grantedSale, 'POST', '/api/leads/export/excel').passed, true);
  assert.equal(invoke(grantedSale, 'POST', '/api/campaigns/1/start').passed, true);
  assert.equal(invoke(grantedSale, 'POST', '/api/page-api/accounts/1/create-app').statusCode, 403);

  // Admin: always allowed everywhere
  assert.equal(invoke(admin, 'POST', '/api/leads/export/excel').passed, true);
  assert.equal(invoke(admin, 'POST', '/api/page-api/accounts/1/create-app').passed, true);
});

test('live Express HTTP flow: admin updates employee permissions and effect is immediate without re-login', async () => {
  const express = require('express');
  const http = require('http');
  const db = getTestDatabase(':memory:');
  const auth = new AuthService(db);
  const access = new EnterpriseAccessService(db);

  const admin = auth.register({ username: 'live_owner', password: 'password123' });
  const emp = access.createEmployee(admin, { username: 'live_sale', password: 'password123' });
  const adminSess = auth.login({ username: 'live_owner', password: 'password123' });
  const empSess = auth.login({ username: 'live_sale', password: 'password123' });

  const app = express();
  app.use(express.json());
  app.use('/api', auth.middleware());
  app.use('/api', createApiPermissionGuard());

  const requireCompanyAdmin = (req, res, next) =>
    access.isCompanyAdmin(req.user) ? next() : res.status(403).json({ success: false, error: 'Admin only' });

  app.get('/api/auth/me', (req, res) => res.json({ success: true, user: req.user }));
  app.put('/api/company/employees/:id/permissions', requireCompanyAdmin, (req, res) => {
    try {
      const permissions = access.setPermissions(req.user, req.params.id, req.body?.permissions);
      res.json({ success: true, permissions });
    } catch (err) {
      res.status(err.status || 500).json({ success: false, error: err.message });
    }
  });
  app.post('/api/leads/export/excel', (_req, res) => res.json({ success: true, exported: true }));
  app.get('/api/comment-leads', (_req, res) => res.json({ success: true, posts: [] }));

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const call = async (token, method, path, body) => {
    const res = await fetch(baseUrl + path, {
      method,
      headers: {
        Cookie: `crm_session=${encodeURIComponent(token)}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    // 1. Employee initially blocked on export & comment-leads, and cannot edit own permissions
    assert.equal((await call(empSess.token, 'POST', '/api/leads/export/excel')).status, 403);
    assert.equal((await call(empSess.token, 'GET', '/api/comment-leads')).status, 403);
    assert.equal((await call(empSess.token, 'PUT', `/api/company/employees/${emp.id}/permissions`, { permissions: [PERMISSIONS.EXPORT_EXCEL] })).status, 403);

    // 2. Admin grants export.excel + comment_leads.use
    const grant = await call(adminSess.token, 'PUT', `/api/company/employees/${emp.id}/permissions`, {
      permissions: [PERMISSIONS.CHAT_REPLY, PERMISSIONS.EXPORT_EXCEL, PERMISSIONS.COMMENT_LEADS_USE],
    });
    assert.equal(grant.status, 200);

    // 3. Employee IMMEDIATELY has access with the SAME existing cookie (no re-login!)
    const meAfter = await call(empSess.token, 'GET', '/api/auth/me');
    assert.equal(meAfter.body.user.permissions.includes(PERMISSIONS.EXPORT_EXCEL), true);
    assert.equal((await call(empSess.token, 'POST', '/api/leads/export/excel')).status, 200);
    assert.equal((await call(empSess.token, 'GET', '/api/comment-leads')).status, 200);

    // 4. Admin revokes export.excel -> Employee immediately blocked again
    const revoke = await call(adminSess.token, 'PUT', `/api/company/employees/${emp.id}/permissions`, {
      permissions: [PERMISSIONS.CHAT_REPLY],
    });
    assert.equal(revoke.status, 200);
    assert.equal((await call(empSess.token, 'POST', '/api/leads/export/excel')).status, 403);
  } finally {
    server.close();
    db.close();
  }
});

test('multi-machine central login syncs employee permissions from centralIdentity into local SQLite', () => withDb((db) => {
  const auth = new AuthService(db);
  const synced = auth.ensureLocalUser(
    { username: 'remote_sale', password: 'password123' },
    {
      id: 99,
      company_admin_id: 10,
      company_role: 'EMPLOYEE',
      permissions: [PERMISSIONS.CHAT_REPLY, PERMISSIONS.COMMENT_LEADS_USE, PERMISSIONS.EXPORT_EXCEL],
    }
  );
  assert.equal(synced.company_role, 'EMPLOYEE');
  assert.deepEqual(synced.permissions, [PERMISSIONS.CHAT_REPLY, PERMISSIONS.COMMENT_LEADS_USE, PERMISSIONS.EXPORT_EXCEL]);
  assert.equal(hasPermission(synced, PERMISSIONS.EXPORT_EXCEL), true);
  assert.equal(hasPermission(synced, PERMISSIONS.CAMPAIGNS_MANAGE), false);
}));
