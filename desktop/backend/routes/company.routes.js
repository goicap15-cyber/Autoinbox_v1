const express = require('express');
const { createCompanyController } = require('../controllers/company.controller');

function createCompanyRouter(ctx) {
  const router = express.Router();
  const ctrl = createCompanyController(ctx);
  const { requireCompanyAdmin } = ctx;

  router.get('/api/company/employees', requireCompanyAdmin, ctrl.listEmployees);
  router.put('/api/company/employees/:id/permissions', requireCompanyAdmin, ctrl.updateEmployeePermissions);
  router.post('/api/company/employees', requireCompanyAdmin, ctrl.createEmployee);
  router.delete('/api/company/employees/:id', requireCompanyAdmin, ctrl.deleteEmployee);
  router.put('/api/company/employees/:id/accounts', requireCompanyAdmin, ctrl.updateEmployeeAccounts);

  return router;
}

module.exports = { createCompanyRouter };
