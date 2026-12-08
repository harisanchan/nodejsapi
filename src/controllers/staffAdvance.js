// Staff Advance ("Request" box -> Staff Advance) and the Advance/Loan status
// lists, ported from NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                   -> API
//   imgStaffAdvance_Click (new code, today, defaults) +      -> GET  /v1/ess/staff-advance/form
//   txtAdvAmount_TextChanged (deduction = 1 month, next month)
//   btnUpdateStaffAdvance_Click + ValidationSaveStaffAdvance -> POST /v1/ess/staff-advance
//   btnStaffAdvCodeSearch_Click (popup, Pending only)        -> GET  /v1/ess/staff-advance[?status=Pending]
//   txtStaffAdvCode_TextChanged                              -> GET  /v1/ess/staff-advance/:code
//   lnkAdvLoanPending_Click                                  -> GET  /v1/ess/advance-loan-requests/pending
//   lnkAdvLoanClosed_Click (this year only)                  -> GET  /v1/ess/advance-loan-requests/closed
//
// An advance is one STAFFADV row (ADV_TYPE 'Advance'), deducted in one month:
// the month after the request date (the legacy deduction dropdowns are disabled,
// so the server always computes them).
const { query, withTransaction } = require('../config/db');
const { str, ymd } = require('../utils/format');
const S = require('../utils/staffAdv');

const DOC_CODE = '12'; // DOCUMENTAPPROVAL code for staff advances

// Legacy txtAdvAmount_TextChanged: 1 month, starting the month after the advance date.
function deductionFor(date) {
  const m = date.getMonth() + 1;
  return m === 12
    ? { noOfMonths: 1, startMonth: 1, startYear: date.getFullYear() + 1 }
    : { noOfMonths: 1, startMonth: m + 1, startYear: date.getFullYear() };
}

const deductionOut = (d) => ({
  noOfMonths: d.noOfMonths,
  startMonth: d.startMonth,
  startMonthName: S.monthName(d.startMonth),
  startYear: d.startYear,
});

async function advanceView(code, userId, companyCode, dp) {
  const r = await S.findRequest('Advance', code, userId, companyCode);
  if (!r) return null;
  const data = S.detail(r, dp);
  data.editable = false; // legacy disables Update for any existing advance
  if (data.status !== 'Pending') {
    data.statusMessage = `Staff Advance Request Is : '${data.status.toUpperCase()}', Can't Be Updated`;
  }
  return data;
}

// GET /v1/ess/staff-advance/form
exports.form = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const e = await S.activeEmployee(userId, companyCode);
    if (!e) return S.notFound(res, 'Employee not found');
    const [dp, limits] = await Promise.all([S.currencyDecimals(companyCode), S.glLimits(companyCode)]);
    const date = S.today();
    res.json({
      success: true,
      data: {
        // Preview only: the code is generated again when the advance is submitted.
        code: await S.nextCode(query, userId, companyCode, date.getFullYear()),
        date: ymd(date),
        status: 'Pending',
        designationCode: str(e.DESG_CODE),
        currencyDecimals: dp,
        advanceLimit: limits && limits.advLimit !== null ? S.round(limits.advLimit, dp) : null, // null = not enforced
        deduction: deductionOut(deductionFor(date)),
        statuses: S.STATUSES,
        reasonMaxLength: S.REASON_MAX,
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/staff-advance  { amount, reason }
exports.create = async (req, res, next) => {
  try {
    const body = req.body || {};
    const { userId, userName, companyCode } = req.user;
    const [dp, limits] = await Promise.all([S.currencyDecimals(companyCode), S.glLimits(companyCode)]);

    // Legacy ValidationSaveStaffAdvance (+ required-field validators).
    const errors = [];
    const raw = S.parseAmount(body.amount);
    const amount = raw === null ? null : S.round(raw, dp);
    if (amount === null || amount <= 0) errors.push('Enter Advance Amount');
    else if (limits && limits.advLimit !== null && amount > limits.advLimit) {
      errors.push(`Staff Advance Amount Cannot Be More than The Advance Limit : ${S.round(limits.advLimit, dp)}`);
    }
    const reason = str(body.reason).trim();
    if (!reason) errors.push('Enter Reason/Remarks');
    else if (reason.length > S.REASON_MAX) errors.push(`reason must be at most ${S.REASON_MAX} characters`);
    if (errors.length) return S.badRequest(res, errors.join('; '), errors);

    const date = S.today();
    const ded = deductionFor(date); // always after the advance date, so the legacy start month/year checks hold

    const code = await withTransaction(async (tx) => {
      const e = await S.activeEmployee(userId, companyCode, tx, true); // lock: serialises code generation
      if (!e) return null;
      const newCode = await S.nextCode(tx, userId, companyCode, date.getFullYear());
      await S.insertStaffAdv(tx, {
        code: newCode,
        date,
        empNo: userId,
        desgCode: str(e.DESG_CODE),
        advType: 'Advance',
        amount,
        noOfMonths: ded.noOfMonths,
        startMonth: ded.startMonth,
        startYear: ded.startYear,
        reason,
        approvers: await S.approvers(tx, DOC_CODE),
        companyCode,
        ucode: userName || userId,
      });
      return newCode;
    });
    if (!code) return S.notFound(res, 'Employee not found');

    res.status(201).json({
      success: true,
      message: 'Staff Advance Request Updated Successfully!',
      data: await advanceView(code, userId, companyCode, dp),
    });
  } catch (err) {
    if (err && err.errorNum === 12899) return S.badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// GET /v1/ess/staff-advance[?status=Pending|Approved|Paid|Closed]
exports.list = async (req, res, next) => {
  try {
    const f = S.readStatusFilter(req.query);
    if (f.error) return S.badRequest(res, f.error, [f.error]);
    const { userId, companyCode } = req.user;
    const [dp, rows] = await Promise.all([
      S.currencyDecimals(companyCode),
      S.listRequests('Advance', f.status, userId, companyCode),
    ]);
    res.json({ success: true, data: rows.map((r) => S.summary(r, dp)) });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/staff-advance/:code
exports.get = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const dp = await S.currencyDecimals(companyCode);
    const data = await advanceView(req.params.code, userId, companyCode, dp);
    if (!data) return S.notFound(res, `Invalid Staff Advance Code :${str(req.params.code).toUpperCase()}`);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/advance-loan-requests/pending  (all years, like the legacy popup)
exports.pendingRequests = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    res.json({ success: true, data: await S.requestsByStatus('Pending', userId, companyCode) });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/advance-loan-requests/closed  (requests dated this year)
exports.closedRequests = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const year = new Date().getFullYear();
    res.json({ success: true, data: await S.requestsByStatus('Closed', userId, companyCode, year) });
  } catch (err) {
    next(err);
  }
};

exports._deductionFor = deductionFor; // for tests
