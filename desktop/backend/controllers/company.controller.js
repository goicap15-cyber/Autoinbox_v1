const { PERMISSION_CATALOG, PERMISSION_PRESETS } = require('../utils/permissions');

const ASSIGNABLE_PERMISSION_CATALOG = PERMISSION_CATALOG.filter((p) => !p.adminOnly);

function createCompanyController({ db, enterpriseAccess, licenseServerBaseUrl }) {
  return {
    listEmployees(req, res) {
      res.json({
        success: true,
        employees: enterpriseAccess.listEmployees(req.user),
        assignments: enterpriseAccess.assignmentMap(req.user.company_id),
        accounts: enterpriseAccess.listAccounts(req.user),
        permission_catalog: ASSIGNABLE_PERMISSION_CATALOG,
        permission_presets: PERMISSION_PRESETS,
      });
    },

    async updateEmployeePermissions(req, res) {
      try {
        const employee = db.prepare("SELECT username FROM users WHERE id=? AND company_id=? AND company_role='EMPLOYEE'").get(Number(req.params.id), req.user.company_id);
        if (!employee) return res.status(404).json({ success: false, error: 'Không tìm thấy nhân viên trong công ty.' });
        const permissions = enterpriseAccess.setPermissions(req.user, req.params.id, req.body?.permissions);
        let syncedCentral = false;
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 5000);
          try {
            const centralRes = await fetch(`${licenseServerBaseUrl}/api/client-auth/company-employees/permissions`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ adminUsername: req.user.username, username: employee.username, permissions }),
              signal: ctrl.signal,
            });
            const centralJson = await centralRes.json().catch(() => ({}));
            syncedCentral = Boolean(centralRes.ok && centralJson.success);
          } finally {
            clearTimeout(timer);
          }
        } catch (syncErr) {
          console.warn('[Permissions] Central sync skipped/failed (local saved):', syncErr.message);
        }
        return res.json({ success: true, permissions, synced_central: syncedCentral });
      } catch (error) {
        return res.status(error.status || 500).json({ success: false, error: error.message || 'Không lưu được phân quyền chức năng.' });
      }
    },

    async createEmployee(req, res) {
      try {
        const centralResponse = await fetch(`${licenseServerBaseUrl}/api/client-auth/company-employees`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ adminUsername: req.user.username, username: req.body?.username, password: req.body?.password }),
        });
        const central = await centralResponse.json().catch(() => ({}));
        if (!centralResponse.ok || !central.success) {
          return res.status(centralResponse.status).json({ success: false, error: central.message || 'License Server từ chối tạo nhân viên.' });
        }
        const employee = enterpriseAccess.createEmployee(req.user, req.body || {});
        return res.status(201).json({ success: true, employee });
      } catch (error) {
        return res.status(error.status || 500).json({ success: false, error: error.message || 'Không thể tạo nhân viên.' });
      }
    },

    async deleteEmployee(req, res) {
      const employee = db.prepare("SELECT username FROM users WHERE id=? AND company_id=? AND company_role='EMPLOYEE'").get(Number(req.params.id), req.user.company_id);
      if (!employee) return res.status(404).json({ success: false, error: 'Không tìm thấy nhân viên.' });
      try {
        const centralResponse = await fetch(`${licenseServerBaseUrl}/api/client-auth/company-employees`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ adminUsername: req.user.username, username: employee.username }),
        });
        if (!centralResponse.ok && centralResponse.status !== 404) {
          throw new Error('Không thể xóa nhân viên trên License Server.');
        }
        enterpriseAccess.deleteEmployee(req.user, req.params.id);
        return res.json({ success: true });
      } catch (error) {
        return res.status(502).json({ success: false, error: error.message });
      }
    },

    updateEmployeeAccounts(req, res) {
      try {
        const accountIds = enterpriseAccess.setAssignments(req.user, req.params.id, Array.isArray(req.body?.account_ids) ? req.body.account_ids : []);
        res.json({ success: true, account_ids: accountIds });
      } catch (error) {
        res.status(error.status || 500).json({ success: false, error: error.message });
      }
    },
  };
}

module.exports = { createCompanyController };
