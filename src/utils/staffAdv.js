// Shared helpers for the STAFFADV requests (Loans and Staff Advance), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx.cs. Loans (ADV_TYPE 'Loan') and
// advances (ADV_TYPE 'Advance') live in the same STAFFADV table and share one
// STAFFADV_CODE sequence per employee.
const { query } = require('../config/db');
const { str, num, ymd } = require('./format');
const { MONTHS, monthName } = require('./period');

const STATUSES = ['Pending', 'Approved', 'Paid', 'Closed']; // legacy ddlLoanStatus / ddlAdvStatus
const FIRST_YEAR = 2017; // legacy ddlDedYear / ddlYearStaffAdvance: 2017 .. next year
const REASON_MAX = 255; // legacy txtReason / txtReasonStaffAdv MaxLength

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}

const notFound = (res, message) => res.status(404).json({ success: false, message });

// Today at local midnight (legacy: DateTime.Now.Date).
function today() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
}

const round = (v, dp) => Math.round(num(v) * 10 ** dp) / 10 ** dp;

// .NET Math.Round(double) rounds half to even (used for the loan instalment).
function roundHalfEven(v) {
  const f = Math.floor(v);
  const diff = v - f;
  if (Math.abs(diff - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(v);
}

// Accepts a number or numeric string; returns a finite number or null.
function parseAmount(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().replace(/,/g, '');
  if (!s || !/^-?\d*\.?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseIntIn(v, min, max) {
  const n = Number(v);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

// Company currency decimals (legacy FormatParamDecimals / FormatCurrDecimals); default 3.
async function currencyDecimals(companyCode) {
  const { rows } = await query(`SELECT GCURR_DEC FROM PARAMDET WHERE COMP_CD = :companyCode`, { companyCode });
  const v = rows[0] && rows[0].GCURR_DEC;
  return v === null || v === undefined ? 3 : num(v);
}

// GLCONT limits. A NULL limit (legacy threw and silently did nothing) is treated as "no limit".
async function glLimits(companyCode) {
  const { rows } = await query(`SELECT ADV_LIMIT, LOAN_LIMIT FROM GLCONT WHERE COMP_CD = :companyCode`, {
    companyCode,
  });
  const r = rows[0];
  if (!r) return null;
  const n = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  return { advLimit: n(r.ADV_LIMIT), loanLimit: n(r.LOAN_LIMIT) };
}

// Active employee (legacy: retired='No') with designation.
async function activeEmployee(userId, companyCode, run = query, forUpdate = false) {
  const { rows } = await run(
    `SELECT EMP_NO, EMP_NAME, DESG_CODE FROM EMPLOYEE
      WHERE EMP_NO = :userId AND RETIRED = 'No' AND COMP_CD = :companyCode${forUpdate ? ' FOR UPDATE' : ''}`,
    { userId, companyCode }
  );
  return rows[0] || null;
}

// ---- STAFFADV_CODE generation ---------------------------------------------
// Legacy: MAX(StaffAdv_Code) of this employee's requests dated this year, + 1;
// none -> YY + EmpNo + "001". Computed in JS so a non-numeric emp_no (where the
// legacy Convert.ToInt64 crashed) or a "...999" -> "...1000" rollover still works.
function nextCodeFrom(codes, userId, year) {
  const prefix = String(year).slice(2, 4) + userId;
  const list = codes.map(str).filter(Boolean);
  let next;
  if (list.length && list.every((c) => /^\d+$/.test(c))) {
    next = (list.map(BigInt).reduce((a, b) => (b > a ? b : a)) + 1n).toString();
  } else {
    const seqs = list
      .filter((c) => c.startsWith(prefix) && /^\d+$/.test(c.slice(prefix.length)))
      .map((c) => Number(c.slice(prefix.length)));
    next = prefix + String((seqs.length ? Math.max(...seqs) : 0) + 1).padStart(3, '0');
  }
  return next.toUpperCase();
}

async function nextCode(run, userId, companyCode, year) {
  const { rows } = await run(
    `SELECT STAFFADV_CODE FROM STAFFADV
      WHERE EMP_NO = :userId AND COMP_CD = :companyCode AND EXTRACT(YEAR FROM STAFFADV_DATE) = :year`,
    { userId, companyCode, year }
  );
  return nextCodeFrom(rows.map((r) => r.STAFFADV_CODE), userId, year);
}

// Approvers from DOCUMENTAPPROVAL (legacy: doc code '13' = Loan, '12' = Advance).
// All five statuses are 'Pending' when the row exists, empty (NULL) otherwise.
async function approvers(run, docCode) {
  const { rows } = await run(
    `SELECT APPR1, APPR2, APPR3, APPR4, APPR5 FROM DOCUMENTAPPROVAL WHERE DOC_CODE = :docCode ORDER BY DOC_CODE`,
    { docCode }
  );
  const r = rows[0];
  const out = {};
  for (let i = 1; i <= 5; i++) {
    out[`appr${i}`] = r ? str(r[`APPR${i}`]) || null : null;
    out[`status${i}`] = r ? 'Pending' : null;
  }
  return out;
}

async function insertStaffAdv(run, v) {
  await run(
    `INSERT INTO STAFFADV
            (STAFFADV_CODE, STAFFADV_DATE, EMP_NO, DESG_CODE, ADV_TYPE, AMOUNT, STATUS,
             DED_MONTH, DED_START_MTH, DED_START_YEAR, REASON,
             APPR1, STATUS1, SIGNDT1, APPR2, STATUS2, SIGNDT2, APPR3, STATUS3, SIGNDT3,
             APPR4, STATUS4, SIGNDT4, APPR5, STATUS5, SIGNDT5, COMP_CD, UCODE, UDATE)
     VALUES (:code, :advDate, :empNo, :desgCode, :advType, :amount, 'Pending',
             :dedMonths, :startMonth, :startYear, :reason,
             :appr1, :status1, NULL, :appr2, :status2, NULL, :appr3, :status3, NULL,
             :appr4, :status4, NULL, :appr5, :status5, NULL, :companyCode, :ucode, SYSDATE)`,
    {
      code: v.code,
      advDate: v.date,
      empNo: v.empNo,
      desgCode: v.desgCode,
      advType: v.advType,
      amount: v.amount,
      dedMonths: String(v.noOfMonths),
      startMonth: String(v.startMonth),
      startYear: String(v.startYear),
      reason: v.reason,
      ...v.approvers,
      companyCode: v.companyCode,
      ucode: v.ucode,
    }
  );
}

// ---- Reads -----------------------------------------------------------------
const SELECT_COLS = `a.STAFFADV_CODE, a.STAFFADV_DATE, a.DESG_CODE, a.ADV_TYPE, a.AMOUNT, a.REASON, a.STATUS,
       a.DED_MONTH, a.DED_START_MTH, a.DED_START_YEAR,
       a.APPR1, a.STATUS1, a.SIGNDT1, a.APPR2, a.STATUS2, a.SIGNDT2, a.APPR3, a.STATUS3, a.SIGNDT3,
       a.APPR4, a.STATUS4, a.SIGNDT4, a.APPR5, a.STATUS5, a.SIGNDT5, a.UDATE, a.EUDATE`;

const approverNames = [1, 2, 3, 4, 5]
  .map(
    (i) =>
      `(SELECT MAX(e.EMP_NAME) FROM EMPLOYEE e WHERE e.EMP_NO = a.APPR${i} AND e.COMP_CD = a.COMP_CD) AS APPR${i}_NAME`
  )
  .join(',\n       ');

async function findRequest(advType, code, userId, companyCode) {
  const { rows } = await query(
    `SELECT ${SELECT_COLS},
       ${approverNames}
       FROM STAFFADV a
      WHERE a.ADV_TYPE = :advType AND a.STAFFADV_CODE = :code AND a.EMP_NO = :userId AND a.COMP_CD = :companyCode`,
    { advType, code: str(code).trim().toUpperCase(), userId, companyCode }
  );
  return rows[0] || null;
}

async function listRequests(advType, status, userId, companyCode) {
  const binds = { advType, userId, companyCode };
  let filter = '';
  if (status) {
    filter = ' AND a.STATUS = :status';
    binds.status = status;
  }
  const { rows } = await query(
    `SELECT ${SELECT_COLS}
       FROM STAFFADV a
      WHERE a.ADV_TYPE = :advType AND a.EMP_NO = :userId AND a.COMP_CD = :companyCode${filter}
      ORDER BY a.STAFFADV_CODE`,
    binds
  );
  return rows;
}

// Optional ?status= filter; returns { status } or { error }.
function readStatusFilter(q) {
  const s = str(q && q.status).trim();
  if (!s) return { status: null };
  const match = STATUSES.find((x) => x.toLowerCase() === s.toLowerCase());
  return match ? { status: match } : { error: `status must be one of ${STATUSES.join(', ')}` };
}

const intOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function summary(r, dp) {
  const startMonth = intOrNull(r.DED_START_MTH);
  return {
    code: str(r.STAFFADV_CODE),
    date: ymd(r.STAFFADV_DATE),
    type: str(r.ADV_TYPE),
    amount: round(r.AMOUNT, dp),
    status: str(r.STATUS),
    noOfMonths: intOrNull(r.DED_MONTH),
    deductionStart: { month: startMonth, monthName: monthName(startMonth), year: intOrNull(r.DED_START_YEAR) },
  };
}

function detail(r, dp) {
  const approvals = [];
  for (let i = 1; i <= 5; i++) {
    const empNo = str(r[`APPR${i}`]);
    if (!empNo) continue;
    approvals.push({
      level: i,
      empNo,
      name: str(r[`APPR${i}_NAME`]) || null,
      status: str(r[`STATUS${i}`]) || null,
      signDate: ymd(r[`SIGNDT${i}`]),
    });
  }
  return {
    ...summary(r, dp),
    designationCode: str(r.DESG_CODE),
    reason: str(r.REASON),
    approvals,
    createdOn: ymd(r.UDATE),
    updatedOn: ymd(r.EUDATE),
  };
}

// Plain request list (legacy lnkAdvLoanPending/Closed popups).
async function requestsByStatus(status, userId, companyCode, year) {
  const binds = { status, userId, companyCode };
  let yearFilter = '';
  if (year) {
    yearFilter = ' AND EXTRACT(YEAR FROM STAFFADV_DATE) = :year';
    binds.year = year;
  }
  const { rows } = await query(
    `SELECT STAFFADV_CODE, ADV_TYPE, STAFFADV_DATE, STATUS FROM STAFFADV
      WHERE STATUS = :status AND EMP_NO = :userId AND COMP_CD = :companyCode${yearFilter}
      ORDER BY STAFFADV_CODE`,
    binds
  );
  return rows.map((r) => ({
    code: str(r.STAFFADV_CODE),
    type: str(r.ADV_TYPE),
    date: ymd(r.STAFFADV_DATE),
    status: str(r.STATUS),
  }));
}

function yearOptions() {
  const years = [];
  for (let y = FIRST_YEAR; y <= new Date().getFullYear() + 1; y++) years.push(y);
  return years;
}

module.exports = {
  STATUSES,
  FIRST_YEAR,
  REASON_MAX,
  MONTHS,
  monthName,
  badRequest,
  notFound,
  today,
  round,
  roundHalfEven,
  parseAmount,
  parseIntIn,
  currencyDecimals,
  glLimits,
  activeEmployee,
  nextCodeFrom,
  nextCode,
  approvers,
  insertStaffAdv,
  findRequest,
  listRequests,
  readStatusFilter,
  summary,
  detail,
  requestsByStatus,
  yearOptions,
};
