const express = require('express');
const users = require('../controllers/users');
const auth = require('../controllers/auth');
const employee = require('../controllers/employee');
const attendance = require('../controllers/attendance');
const leave = require('../controllers/leave');
const pay = require('../controllers/pay');
const education = require('../controllers/education');
const leavePlan = require('../controllers/leavePlan');
// Task box
const tasks = require('../controllers/tasks');
const messages = require('../controllers/messages');
const thingsToDo = require('../controllers/thingsToDo');
const selfAssessment = require('../controllers/selfAssessment');
// Request box
const leaveApplication = require('../controllers/leaveApplication');
const taskHandover = require('../controllers/taskHandover');
const resignation = require('../controllers/resignation');
const otherLeave = require('../controllers/otherLeave');
const loan = require('../controllers/loan');
const staffAdvance = require('../controllers/staffAdvance');
const travelRequest = require('../controllers/travelRequest');
const expenseClaim = require('../controllers/expenseClaim');
const leaveEncash = require('../controllers/leaveEncash');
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
router.get('/ess/reporting', requireAuth('session'), employee.getReporting);
router.get('/ess/remunerations', requireAuth('session'), employee.getRemunerations);
router.get('/ess/address', requireAuth('session'), employee.getAddress);
router.put('/ess/address', requireAuth('session'), employee.updateAddress);
router.get('/ess/attendance-history/filters', requireAuth('session'), attendance.filters);
router.get('/ess/attendance-history', requireAuth('session'), attendance.history);
router.get('/ess/leave-history/filters', requireAuth('session'), leave.filters);
router.get('/ess/leave-history', requireAuth('session'), leave.history);
router.get('/ess/pay-history/filters', requireAuth('session'), pay.filters);
router.get('/ess/pay-history', requireAuth('session'), pay.history);
router.get('/ess/education/options', requireAuth('session'), education.options);
router.get('/ess/education', requireAuth('session'), education.list);
router.post('/ess/education', requireAuth('session'), education.create);
router.put('/ess/education/:pk', requireAuth('session'), education.update);
router.delete('/ess/education/:pk', requireAuth('session'), education.remove);
router.get('/ess/education/:pk/document', requireAuth('session'), education.document);
router.get('/ess/yearly-leave-plan', requireAuth('session'), leavePlan.get);
router.put('/ess/yearly-leave-plan', requireAuth('session'), leavePlan.save);
router.delete('/ess/yearly-leave-plan', requireAuth('session'), leavePlan.remove);

// ---- Task box -------------------------------------------------------------
// Notifications (tasks sent to me), Messages, Things To Do
router.get('/ess/counts', requireAuth('session'), tasks.counts);
router.get('/ess/task-counts', requireAuth('session'), tasks.counts); // alias of /ess/counts
router.get('/ess/notifications/options', requireAuth('session'), tasks.options);
router.get('/ess/notifications', requireAuth('session'), tasks.list);
router.patch('/ess/notifications/:id', requireAuth('session'), tasks.updateStatus);
router.get('/ess/notifications/:id/attachment', requireAuth('session'), tasks.attachment);
router.get('/ess/messages', requireAuth('session'), messages.list);
router.post('/ess/messages/mark-read', requireAuth('session'), messages.markRead);
router.delete('/ess/messages/:id', requireAuth('session'), messages.remove);
router.get('/ess/things-to-do/options', requireAuth('session'), thingsToDo.options);
router.get('/ess/things-to-do', requireAuth('session'), thingsToDo.list);
router.post('/ess/things-to-do', requireAuth('session'), thingsToDo.create);
router.put('/ess/things-to-do/:pk', requireAuth('session'), thingsToDo.update);
// Self Assessment
router.get('/ess/self-assessment/options', requireAuth('session'), selfAssessment.options);
router.get('/ess/self-assessment/key-responsibilities/:keyCode', requireAuth('session'), selfAssessment.keyResponsibility);
router.get('/ess/self-assessment/print', requireAuth('session'), selfAssessment.print);
router.get('/ess/self-assessment', requireAuth('session'), selfAssessment.get);
router.put('/ess/self-assessment', requireAuth('session'), selfAssessment.save);
router.post('/ess/self-assessment/:section', requireAuth('session'), selfAssessment.addLine);
router.put('/ess/self-assessment/:section/:pk', requireAuth('session'), selfAssessment.updateLine);
router.delete('/ess/self-assessment/:section/:pk', requireAuth('session'), selfAssessment.deleteLine);

// ---- Request box ----------------------------------------------------------
// Annual Leave Application
router.get('/ess/leave-application', requireAuth('session'), leaveApplication.form);
router.post('/ess/leave-application/calculate', requireAuth('session'), leaveApplication.calculate);
router.post('/ess/leave-application', requireAuth('session'), leaveApplication.submit);
router.get('/ess/leave-application/pending', requireAuth('session'), leaveApplication.pending);
router.get('/ess/leave-application/closed', requireAuth('session'), leaveApplication.closed);
// Dashboard P / C / A grid - Leave/Encash row (App_Form 0102)
router.get('/ess/leave-encash', requireAuth('session'), leaveEncash.counts);
router.get('/ess/leave-encash/pending', requireAuth('session'), leaveApplication.pending);
router.get('/ess/leave-encash/closed', requireAuth('session'), leaveApplication.closed);
router.get('/ess/leave-encash/approvals', requireAuth('session'), leaveEncash.approvals);
// Task Handover (+ team, tasks / messages sent to team)
router.get('/ess/team', requireAuth('session'), taskHandover.team);
router.post('/ess/team/messages', requireAuth('session'), taskHandover.sendMessage);
router.get('/ess/team/tasks', requireAuth('session'), taskHandover.taskList);
router.post('/ess/team/tasks', requireAuth('session'), taskHandover.taskSend);
router.put('/ess/team/tasks/:pk', requireAuth('session'), taskHandover.taskUpdate);
router.delete('/ess/team/tasks/:pk', requireAuth('session'), taskHandover.taskRemove);
router.get('/ess/team/tasks/:pk/attachment', requireAuth('session'), taskHandover.taskAttachment);
router.get('/ess/task-handover/employees', requireAuth('session'), taskHandover.handoverEmployees);
router.get('/ess/task-handover', requireAuth('session'), taskHandover.handoverList);
router.post('/ess/task-handover', requireAuth('session'), taskHandover.handoverAdd);
router.put('/ess/task-handover', requireAuth('session'), taskHandover.handoverReplace);
router.put('/ess/task-handover/:pk', requireAuth('session'), taskHandover.handoverUpdate);
router.delete('/ess/task-handover/:pk', requireAuth('session'), taskHandover.handoverRemove);
// Resignation Notice
router.get('/ess/resignation/options', requireAuth('session'), resignation.options);
router.get('/ess/resignation', requireAuth('session'), resignation.get);
router.post('/ess/resignation', requireAuth('session'), resignation.submit);
// Other Leave Application
router.get('/ess/other-leave/pending', requireAuth('session'), otherLeave.pending);
router.get('/ess/other-leave/closed', requireAuth('session'), otherLeave.closed);
router.get('/ess/other-leave', requireAuth('session'), otherLeave.getForm);
router.post('/ess/other-leave/calculate', requireAuth('session'), otherLeave.calculate);
router.post('/ess/other-leave', requireAuth('session'), otherLeave.submit);
// Loans, Staff Advance
router.get('/ess/loans/form', requireAuth('session'), loan.form);
router.post('/ess/loans/schedule', requireAuth('session'), loan.schedule);
router.get('/ess/loans', requireAuth('session'), loan.list);
router.post('/ess/loans', requireAuth('session'), loan.create);
router.get('/ess/loans/:code', requireAuth('session'), loan.get);
router.get('/ess/staff-advance/form', requireAuth('session'), staffAdvance.form);
router.get('/ess/staff-advance', requireAuth('session'), staffAdvance.list);
router.post('/ess/staff-advance', requireAuth('session'), staffAdvance.create);
router.get('/ess/staff-advance/:code', requireAuth('session'), staffAdvance.get);
router.get('/ess/advance-loan-requests/pending', requireAuth('session'), staffAdvance.pendingRequests);
router.get('/ess/advance-loan-requests/closed', requireAuth('session'), staffAdvance.closedRequests);
// Travel Request
router.get('/ess/travel-requests/options', requireAuth('session'), travelRequest.options);
router.get('/ess/travel-requests/employees', requireAuth('session'), travelRequest.employees);
router.get('/ess/travel-requests', requireAuth('session'), travelRequest.list);
router.post('/ess/travel-requests', requireAuth('session'), travelRequest.create);
router.get('/ess/travel-requests/:applicationNo', requireAuth('session'), travelRequest.get);
// Expense Claims
router.get('/ess/expense-claims/options', requireAuth('session'), expenseClaim.options);
router.get('/ess/expense-claims', requireAuth('session'), expenseClaim.list);
router.post('/ess/expense-claims', requireAuth('session'), expenseClaim.create);
router.get('/ess/expense-claims/:claimNo', requireAuth('session'), expenseClaim.get);
router.get('/ess/expense-claims/:claimNo/lines/:pk/document', requireAuth('session'), expenseClaim.document);

router.get('/users', users.list);
router.get('/users/:id', users.get);
router.post('/users', users.create);
router.put('/users/:id', users.update);
router.delete('/users/:id', users.remove);

module.exports = router;
