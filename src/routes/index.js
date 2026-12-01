const express = require('express');
const users = require('../controllers/users');
const auth = require('../controllers/auth');
const employee = require('../controllers/employee');
const attendance = require('../controllers/attendance');
const leave = require('../controllers/leave');
const pay = require('../controllers/pay');
const { requireAuth } = require('../middleware/auth');
const pkg = require('../../package.json');
const { testConnection } = require('../config/db');

const router = express.Router();

router.get('/health', (req, res) => {
  res.json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// Confirms which build is live: bump "version" in package.json (or set the
// BUILD_VERSION env var) on each deploy, then check this after restarting.
const startedAt = new Date().toISOString();
router.get('/version', (req, res) => {
  res.json({
    version: process.env.BUILD_VERSION || pkg.version,
    startedAt,
    node: process.version,
    environment: process.env.NODE_ENV || 'development',
  });
});

// Verifies the Oracle connection (see src/config/db.js).
router.get('/db-test', async (req, res) => {
  try {
    const info = await testConnection();
    res.json({ success: true, data: info });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

// Login (ported from ndsc_hari/Login.aspx.cs, see src/controllers/auth.js)
router.get('/auth/login-info', auth.loginInfo);
router.post('/auth/check-user', auth.checkUser);
router.post('/auth/login', auth.login);
router.post('/auth/select-company', requireAuth('login'), auth.selectCompany);
router.get('/auth/me', requireAuth('session'), auth.me);

// Employee Self Service (ported from NDSCCentralESS/EmployeeSelfService1.aspx.cs)
router.get('/ess/getuser', requireAuth('session'), employee.getUser);
router.get('/ess/remunerations', requireAuth('session'), employee.getRemunerations);
router.get('/ess/attendance-history/filters', requireAuth('session'), attendance.filters);
router.get('/ess/attendance-history', requireAuth('session'), attendance.history);
router.get('/ess/leave-history/filters', requireAuth('session'), leave.filters);
router.get('/ess/leave-history', requireAuth('session'), leave.history);
router.get('/ess/pay-history/filters', requireAuth('session'), pay.filters);
router.get('/ess/pay-history', requireAuth('session'), pay.history);

router.get('/users', users.list);
router.get('/users/:id', users.get);
router.post('/users', users.create);
router.put('/users/:id', users.update);
router.delete('/users/:id', users.remove);

module.exports = router;
