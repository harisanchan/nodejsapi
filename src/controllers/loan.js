// Staff Loans ("Request" box -> Loans), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                     -> API
//   imgLoandDetails_Click (new code, today, defaults)          -> GET  /v1/ess/loans/form
//   txtLoanAmount_TextChanged (limits) + btnProceed_Click /    -> POST /v1/ess/loans/schedule
//   ddlDedNoMonth/ddlDedMonth/ddlDedYear_SelectedIndexChanged
//   (instalment grid) + btnValidateLoan_OnClick (total check)
//   btnStaffLoanUpdate_Click + InsertStaffLoanDetails          -> POST /v1/ess/loans
//   btnStaffLoanCodeSearch_Click (popup, Pending only)         -> GET  /v1/ess/loans[?status=Pending]
//   txtStaffLoanCode_TextChanged + RetreivingGridViewLoanDetails -> GET /v1/ess/loans/:code
//
// A loan is one STAFFADV row (ADV_TYPE 'Loan') plus one EMPLOANDET row per
// monthly instalment. The instalment schedule is always recomputed on the
// server; existing loans are read-only (as in the legacy page).
const { query, withTransaction } = require('../config/db');
const { str, num, ymd } = require('../utils/format');
const S = require('../utils/staffAdv');

const DOC_CODE = '13'; // DOCUMENTAPPROVAL code for staff loans
const MAX_MONTHS = 12; // legacy ddlDedNoMonth 1..12

// Legacy "basic" = first EMPREM row with ED_CODE 16/26/27 (unordered in legacy; ordered by ED_CODE here).
async function basicAmount(userId, companyCode) {
  const { rows } = await query(
    `SELECT ED_CODE, ED_AMT FROM EMPREM
      WHERE EMP_NO = :userId AND ED_CODE IN ('16', '26', '27') AND COMP_CD = :companyCode
      ORDER BY ED_CODE`,
    { userId, companyCode }
  );
  const r = rows[0];
  return r && r.ED_AMT !== null && r.ED_AMT !== undefined ? Number(r.ED_AMT) : null;
}

async function context(userId, companyCode) {
  const [dp, limits, basic] = await Promise.all([
    S.currencyDecimals(companyCode),
    S.glLimits(companyCode),
    basicAmount(userId, companyCode),
  ]);
  // Legacy only checked limits when both GLCONT and the basic EMPREM row existed.
  let maxAmount = null;
  if (limits && limits.loanLimit !== null && basic !== null) {
    maxAmount = S.round(Math.min(limits.loanLimit * basic, basic), dp);
  }
  return { dp, limits, basic, maxAmount };
}

// Legacy btnProceed_Click: equal whole-number instalments (Math.Round, half to
// even), the last one takes the balance. Months roll over into the next year.
function buildSchedule(amount, noOfMonths, startMonth, startYear, dp) {
  const instalment = S.roundHalfEven(amount / noOfMonths);
  const last = S.round(amount - instalment * (noOfMonths - 1), dp);
  const rows = [];
  let month = startMonth;
  let year = startYear;
  for (let i = 1; i <= noOfMonths; i++) {
    if (i > 1) {
      month += 1;
      if (month === 13) {
        month = 1;
        year += 1;
      }
    }
    rows.push({
      slNo: i,
      month,
      monthName: S.monthName(month),
      year,
      yrmon: `${year}${String(month).padStart(2, '0')}`,
      amount: i === noOfMonths ? last : S.round(instalment, dp),
      repayAmount: 0,
      repayMonth: 0,
      repayYear: 0,
    });
  }
  const total = S.round(rows.reduce((t, r) => t + r.amount, 0), dp);
  return { rows, total, lastNonPositive: last <= 0 };
}

// Validation shared by /schedule and submit (legacy txtLoanAmount_TextChanged,
// btnValidateLoan_OnClick and btnStaffLoanUpdate_Click).
function validate(body, ctx, requireReason) {
  const errors = [];
  const now = new Date();
  const curYear = now.getFullYear();
  const curYrmon = curYear * 100 + now.getMonth() + 1;

  const rawAmount = S.parseAmount(body.amount);
  const amount = rawAmount === null ? null : S.round(rawAmount, ctx.dp);
  if (amount === null || amount <= 0) {
    errors.push('Enter Loan Amount');
  } else if (ctx.maxAmount !== null) {
    if (amount > S.round(ctx.limits.loanLimit * ctx.basic, ctx.dp)) {
      errors.push(`Staff Loan Amount Cannot Be More than The Loan Limit : ${S.round(ctx.limits.loanLimit * ctx.basic, ctx.dp)}`);
    } else if (amount > ctx.basic) {
      errors.push(`Staff Loan Amount Cannot Be More than The Basic Amount : ${ctx.basic}`);
    }
  }

  const noOfMonths = S.parseIntIn(body.noOfMonths, 1, MAX_MONTHS);
  if (noOfMonths === null) errors.push(`Select No.Of Months (1-${MAX_MONTHS})`);

  const startMonth = S.parseIntIn(body.startMonth, 1, 12);
  if (startMonth === null) errors.push('startMonth must be 1-12');
  const startYear = S.parseIntIn(body.startYear, S.FIRST_YEAR, curYear + 1);
  if (startYear === null) errors.push(`startYear must be ${S.FIRST_YEAR}-${curYear + 1}`);
  else if (startYear < curYear) errors.push('Deduction Year Cannot Be The Previous Year');
  else if (startMonth !== null && startYear * 100 + startMonth < curYrmon) {
    errors.push('Deduction Month Cannot Be The Previous Month');
  }

  let reason;
  if (requireReason) {
    reason = str(body.reason).trim();
    if (!reason) errors.push('Enter Reason/Remarks');
    else if (reason.length > S.REASON_MAX) errors.push(`reason must be at most ${S.REASON_MAX} characters`);
  }

  let schedule;
  if (!errors.length) {
    schedule = buildSchedule(amount, noOfMonths, startMonth, startYear, ctx.dp);
    if (schedule.lastNonPositive) {
      errors.push('Loan Amount Is Too Small For The Selected No.Of Months');
    } else if (schedule.total !== amount) {
      errors.push('Entered Loan Amount Is Not Same,Cannot Update'); // legacy btnValidateLoan_OnClick
    }
  }
  return { errors, values: { amount, noOfMonths, startMonth, startYear, reason }, schedule };
}

function scheduleOut(schedule) {
  return { instalments: schedule.rows, noOfRecords: schedule.rows.length, totalAmount: schedule.total };
}

async function loadSchedule(code, userId, companyCode, dp) {
  const { rows } = await query(
    `SELECT PK, LOAN_MTH, LOAN_YEAR, LOAN_AMOUNT, REPAY_AMOUNT, REPAY_MTH, REPAY_YEAR
       FROM EMPLOANDET
      WHERE STAFFADV_CODE = :code AND EMP_NO = :userId AND COMP_CD = :companyCode
      ORDER BY PK`,
    { code, userId, companyCode }
  );
  const instalments = rows.map((r, i) => {
    const month = num(r.LOAN_MTH);
    const repayMonth = num(r.REPAY_MTH);
    return {
      slNo: i + 1,
      month,
      monthName: S.monthName(month),
      year: num(r.LOAN_YEAR),
      amount: S.round(r.LOAN_AMOUNT, dp),
      repayAmount: S.round(r.REPAY_AMOUNT, dp),
      repayMonth,
      repayMonthName: S.monthName(repayMonth) || null,
      repayYear: num(r.REPAY_YEAR),
    };
  });
  return {
    instalments,
    noOfRecords: instalments.length,
    totalAmount: S.round(instalments.reduce((t, r) => t + r.amount, 0), dp),
  };
}

async function loanView(code, userId, companyCode, dp) {
  const r = await S.findRequest('Loan', code, userId, companyCode);
  if (!r) return null;
  const data = S.detail(r, dp);
  data.schedule = await loadSchedule(data.code, userId, companyCode, dp);
  data.editable = false; // legacy disables Validate/Update for any existing loan
  if (data.status !== 'Pending') data.statusMessage = `Staff Loan Request Is : '${data.status.toUpperCase()}', Can't Be Edited`;
  return data;
}

// GET /v1/ess/loans/form
exports.form = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const e = await S.activeEmployee(userId, companyCode);
    if (!e) return S.notFound(res, 'Employee not found');
    const ctx = await context(userId, companyCode);
    const date = S.today();
    const month = date.getMonth() + 1;
    const year = date.getFullYear();
    res.json({
      success: true,
      data: {
        // Preview only: the code is generated again when the loan is submitted.
        code: await S.nextCode(query, userId, companyCode, year),
        date: ymd(date),
        status: 'Pending',
        designationCode: str(e.DESG_CODE),
        currencyDecimals: ctx.dp,
        limits: {
          loanLimitFactor: ctx.limits ? ctx.limits.loanLimit : null,
          basicAmount: ctx.basic === null ? null : S.round(ctx.basic, ctx.dp),
          maxLoanAmount: ctx.maxAmount, // null = not enforced (no GLCONT/EMPREM basic row)
        },
        defaults: { amount: 0, noOfMonths: month, startMonth: month, startYear: year },
        options: {
          noOfMonths: Array.from({ length: MAX_MONTHS }, (_, i) => i + 1),
          months: S.MONTHS.map((name, i) => ({ value: i + 1, name })),
          years: S.yearOptions(),
          statuses: S.STATUSES,
        },
        reasonMaxLength: S.REASON_MAX,
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/loans/schedule  { amount, noOfMonths, startMonth, startYear }
exports.schedule = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const ctx = await context(userId, companyCode);
    const { errors, values, schedule } = validate(req.body || {}, ctx, false);
    if (errors.length) return S.badRequest(res, errors.join('; '), errors);
    res.json({ success: true, data: { amount: values.amount, ...scheduleOut(schedule) } });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/loans  { amount, noOfMonths, startMonth, startYear, reason }
exports.create = async (req, res, next) => {
  try {
    const { userId, userName, companyCode } = req.user;
    const ctx = await context(userId, companyCode);
    const { errors, values, schedule } = validate(req.body || {}, ctx, true);
    if (errors.length) return S.badRequest(res, errors.join('; '), errors);

    const date = S.today();
    const code = await withTransaction(async (tx) => {
      // Locking the employee row serialises concurrent requests, so the
      // MAX+1 code below cannot be handed out twice.
      const e = await S.activeEmployee(userId, companyCode, tx, true);
      if (!e) return null;
      const newCode = await S.nextCode(tx, userId, companyCode, date.getFullYear());
      await S.insertStaffAdv(tx, {
        code: newCode,
        date,
        empNo: userId,
        desgCode: str(e.DESG_CODE),
        advType: 'Loan',
        amount: values.amount,
        noOfMonths: values.noOfMonths,
        startMonth: values.startMonth,
        startYear: values.startYear,
        reason: values.reason,
        approvers: await S.approvers(tx, DOC_CODE),
        companyCode,
        ucode: userName || userId,
      });
      await tx(`DELETE FROM EMPLOANDET WHERE STAFFADV_CODE = :code AND EMP_NO = :userId AND COMP_CD = :companyCode`, {
        code: newCode,
        userId,
        companyCode,
      });
      for (const r of schedule.rows) {
        await tx(
          `INSERT INTO EMPLOANDET
                  (PK, LOAN_MTH, LOAN_YEAR, LOAN_YRMON, LOAN_AMOUNT, REPAY_MTH, REPAY_YEAR, REPAY_YRMON,
                   REPAY_AMOUNT, STAFFADV_CODE, STAFFADV_DATE, EMP_NO, UCODE, UDATE, COMP_CD)
           VALUES (:pk, :month, :year, :yrmon, :amount, '0', '0', '00',
                   0, :code, :advDate, :userId, :ucode, SYSDATE, :companyCode)`,
          {
            pk: newCode + userId + r.yrmon, // legacy PK = code + empNo + YYYYMM
            month: String(r.month),
            year: String(r.year),
            yrmon: r.yrmon,
            amount: r.amount,
            code: newCode,
            advDate: date,
            userId,
            ucode: userName || userId,
            companyCode,
          }
        );
      }
      return newCode;
    });
    if (!code) return S.notFound(res, 'Employee not found');

    res.status(201).json({
      success: true,
      message: 'Loan Details Update Successfully',
      data: await loanView(code, userId, companyCode, ctx.dp),
    });
  } catch (err) {
    if (err && err.errorNum === 12899) return S.badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// GET /v1/ess/loans[?status=Pending|Approved|Paid|Closed]
exports.list = async (req, res, next) => {
  try {
    const f = S.readStatusFilter(req.query);
    if (f.error) return S.badRequest(res, f.error, [f.error]);
    const { userId, companyCode } = req.user;
    const [dp, rows] = await Promise.all([
      S.currencyDecimals(companyCode),
      S.listRequests('Loan', f.status, userId, companyCode),
    ]);
    res.json({ success: true, data: rows.map((r) => S.summary(r, dp)) });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/loans/:code
exports.get = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const dp = await S.currencyDecimals(companyCode);
    const data = await loanView(req.params.code, userId, companyCode, dp);
    if (!data) return S.notFound(res, `Invalid Staff Loan Code :${str(req.params.code).toUpperCase()}`);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

exports._buildSchedule = buildSchedule; // for tests
