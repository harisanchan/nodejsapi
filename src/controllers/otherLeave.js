// Other Leave Application ("Request" box -> Other Leave Application), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                  -> API
//   imgOtherLeaveApplication_Click (active LEAVEMASTOTHER   -> GET  /v1/ess/other-leave
//   row) + BindDataLeaveTypeOther (ATTCODE dropdown) +
//   ddlCategoryType items (markup)
//   ddlLeaveTypeOtherOther_SelectedIndexChanged,            -> POST /v1/ess/other-leave/calculate
//   ddlCategoryType_SelectedIndexChanged,
//   txtLeaveStartDateOther1_TextChanged,
//   txtLeaveEndDateOther1_TextChanged
//   btnOtherLeaveDetails_Click + ValidationSaveOther        -> POST /v1/ess/other-leave
//   lnkLeaveOtherPending_Click                              -> GET  /v1/ess/other-leave/pending
//   lnkLeaveOtherClosed_Click                               -> GET  /v1/ess/other-leave/closed
//
// Leave-type specific rules are keyed on ATTCODE.ATTDESC ("Death Leave",
// "Emergency Leave", ...) exactly like the legacy code. Approvers come from the
// first DOCUMENTAPPROVAL row (by DOC_CODE) whose DOC_DIV is the employee's
// division (EMPLOYEE.CST_CODE). The legacy page sent no mail for this screen.
const { query, withTransaction } = require('../config/db');
const { str, num, ymd } = require('../utils/format');

const REMARKS_MAX = 250; // legacy txtRemarksOther MaxLength
// Legacy ddlCategoryType items; only used for "Death Leave".
const CATEGORY_TYPES = ['Father', 'Mother', 'Brother', 'Sister', 'Son', 'Daughter', 'Uncle', 'Aunt', 'Wife'];
// Legacy ddlCategoryType_SelectedIndexChanged -> DLeaveDays. "Wife" had no value
// there (so the limit stayed 0); kept as-is, see DEATH_LEAVE_DAYS[cat] ?? 0.
const DEATH_LEAVE_DAYS = { Father: 3, Mother: 3, Son: 3, Sister: 3, Daughter: 3, Brother: 3, Uncle: 2, Aunt: 2 };
const NO_CATEGORY = '0'; // legacy "Select" value, stored in LVE_CAT_DL when no category

const MSG_DATE_FORMAT = 'Invalid Date Format, Please Enter Date in dd/mm/yyyy Format';
const MSG_END_BEFORE_START = 'Leave End Date Cannot Be Less Than Leave Start Date';

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}

// Accepts "YYYY-MM-DD" or the legacy "dd/MM/yyyy"; returns a local-midnight Date,
// null when blank, or undefined when present but invalid.
function parseDate(v) {
  const s = str(v).trim();
  if (!s) return null;
  let y, m, d;
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (match) [, y, m, d] = match.map(Number);
  else if ((match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s))) [, d, m, y] = match.map(Number);
  else return undefined;
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date : undefined;
}

const today = () => {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
};
// Legacy: (End - Start).Days + 1
const inclusiveDays = (from, to) => Math.round((to - from) / 86400000) + 1;
const intOrNull = (v) => (v === null || v === undefined || str(v).trim() === '' ? null : Math.trunc(Number(v)));

// ---- Lookups --------------------------------------------------------------
async function loadEmployee(userId, companyCode) {
  const { rows } = await query(
    `SELECT EMP_NO, EMP_NAME, CST_CODE, RELIG_CODE, SEX, MAR_STAT
       FROM EMPLOYEE
      WHERE EMP_NO = :userId AND COMP_CD = :companyCode AND RETIRED = 'No'`,
    { userId, companyCode }
  );
  return rows[0] || null;
}

// Legacy BindDataLeaveTypeOther (+ MAX_ALLOWED / ALLOWED_DAYS / STATUS used by the
// date-change checks, which only apply limits of 'Active' codes).
async function loadLeaveTypes(companyCode) {
  const { rows } = await query(
    `SELECT ATTCODE, ATTDESC, ATT_REMARKS, MAX_ALLOWED, ALLOWED_DAYS, STATUS
       FROM ATTCODE
      WHERE LVE_REL = 'L' AND ATTCODE NOT IN ('4', '8', '41', '5') AND COMP_CD = :companyCode
      ORDER BY ATTDESC`,
    { companyCode }
  );
  return rows.map((r) => ({
    code: str(r.ATTCODE).trim(),
    name: str(r.ATTDESC).trim(),
    remarks: str(r.ATT_REMARKS),
    maxAllowed: intOrNull(r.MAX_ALLOWED),
    allowedDays: intOrNull(r.ALLOWED_DAYS),
    active: str(r.STATUS).trim() === 'Active',
  }));
}

// Sum of NO_OF_DAYS of this employee's other leaves of one code, optionally for
// the year of STRT_DT. Legacy counts every status (Pending/Approved/Rejected...).
async function sumDays(userId, companyCode, leaveCode, year) {
  const { rows } = await query(
    `SELECT SUM(NO_OF_DAYS) AS TOTAL
       FROM LEAVEMASTOTHER
      WHERE EMP_NO = :userId AND COMP_CD = :companyCode AND LEAVE_CODE = :leaveCode
        ${year ? 'AND EXTRACT(YEAR FROM STRT_DT) = :year' : ''}`,
    { userId, companyCode, leaveCode, ...(year && { year }) }
  );
  const t = rows[0]?.TOTAL;
  return t === null || t === undefined ? null : Math.trunc(Number(t));
}

async function previousLeaves(userId, companyCode, leaveCode) {
  const { rows } = await query(
    `SELECT COUNT(*) AS CNT, MIN(LVE_DT) AS FIRST_DT
       FROM LEAVEMASTOTHER
      WHERE EMP_NO = :userId AND COMP_CD = :companyCode AND LEAVE_CODE = :leaveCode`,
    { userId, companyCode, leaveCode }
  );
  return { count: num(rows[0]?.CNT), firstDate: ymd(rows[0]?.FIRST_DT) };
}

// Legacy: rows of EMPATT<current year> with sick (5, 9, 10) / exam (20) codes.
async function attendanceLeaveCounts(userId, companyCode) {
  const year = new Date().getFullYear(); // integer, safe to put in the table name
  try {
    const { rows } = await query(
      `SELECT SUM(CASE WHEN TRIM(ATTCODE) IN ('5', '9', '10') THEN 1 ELSE 0 END) AS SICK,
              SUM(CASE WHEN TRIM(ATTCODE) = '20' THEN 1 ELSE 0 END) AS EXAM
         FROM EMPATT${year}
        WHERE TRIM(ATTCODE) IN ('5', '9', '10', '20') AND EMP_CODE = :userId AND COMP_CD = :companyCode`,
      { userId, companyCode }
    );
    return { sick: num(rows[0]?.SICK), exam: num(rows[0]?.EXAM) };
  } catch (err) {
    if (/ORA-00942/.test(err.message)) return { sick: 0, exam: 0 }; // no table for this year yet
    throw err;
  }
}

// ---- Rule evaluation (the legacy postback handlers) ------------------------
// input: { type (leave type object|null), category, start, end }  (dates may be null)
// Returns { noOfDays, utilised, deathLeaveLimit, errors }.
async function evaluate(userId, companyCode, emp, input) {
  const { type, category, start, end } = input;
  const errors = [];
  const add = (m) => {
    if (!errors.includes(m)) errors.push(m);
  };
  let utilised = 0;
  let noOfDays = 0;
  let deathLeaveLimit = null;

  if (!type) {
    add('Select Leave Type');
    return { noOfDays, utilised, deathLeaveLimit, errors };
  }
  const name = type.name;
  const code = type.code;
  const sex = str(emp?.SEX).trim();
  const mar = str(emp?.MAR_STAT).trim();
  const relig = str(emp?.RELIG_CODE).trim();
  const notEligible = (value, sep, suffix = '') =>
    add(`The Selected Employee Is${sep} ${value}${suffix} Not Eligibile For ${name}`);

  if (start && end) {
    if (end < start) add(MSG_END_BEFORE_START);
    else noOfDays = inclusiveDays(start, end);
  }

  // --- ddlLeaveTypeOtherOther_SelectedIndexChanged ---
  let prev = null;
  const getPrev = async () => (prev = prev || (await previousLeaves(userId, companyCode, code)));
  if (name === 'Death Leave') {
    if (!CATEGORY_TYPES.includes(category)) add('Select Category For Death Leave');
    deathLeaveLimit = DEATH_LEAVE_DAYS[category] ?? 0;
  } else if (name === 'Emergency Leave') {
    if (start) {
      const t = await sumDays(userId, companyCode, code, start.getFullYear());
      if (t !== null) {
        utilised = t;
        if (t >= 6) add('Emergency Leave Cannot Be Taken More Than 6 Days');
      }
    }
  } else if (name === 'Maternity Leave') {
    if (sex !== 'Female') notEligible(sex, ' :');
    else if (mar !== 'Married') notEligible(mar, ' :');
    else if ((await getPrev()).count >= 3) add('Maternity Leave Cannot Be Taken More Than Three Times During the tenure');
  } else if (name === 'Iddah Leave') {
    if (sex !== 'Female') notEligible(sex, ' :');
    else if (mar !== 'Married') notEligible(mar, ':');
    else if (relig !== 'ISLAM') notEligible(relig, ':', ' Category');
    else if ((await getPrev()).count > 0) add(`Iddah Leave Already Taken On : ${prev.firstDate}`);
  } else if (name === 'Exam Leave') {
    if (start) {
      const t = await sumDays(userId, companyCode, code, start.getFullYear());
      if (t !== null) {
        utilised = t;
        if (t > 15) add('Exam Leave Cannot Be Taken More Than 15 Days');
      }
    }
  } else if (name === 'Sick Leave') {
    const t = await sumDays(userId, companyCode, code, null);
    if (t !== null) {
      utilised = t;
      if (t > 70) add('Sick Leave Cannot Be Taken More Than 70 Days');
    }
  } else if (name === 'Hajj Leave') {
    if (relig !== 'ISLAM') notEligible(relig, ':', ' Category');
    else if ((await getPrev()).count > 0) add(`Hajj Leave Already Taken On : ${prev.firstDate}`);
  } else if (name === 'Marriage Leave') {
    if ((await getPrev()).count > 0) add(`Marriage Leave Already Taken On : ${prev.firstDate}`);
  }

  // --- txtLeaveStartDateOther1_TextChanged ---
  if (start) {
    if (name === 'Iddah Leave') {
      if (relig === 'ISLAM' && mar === 'Married' && sex === 'Female') {
        if (noOfDays > 130) add('Iddha Leave Cannot Be More Than 130 Days');
      } else add('Not Eligible For Iddha Leave');
    } else if (name === 'Maternity Leave') {
      if (mar === 'Married' && sex === 'Female') {
        if (noOfDays > 50) add('Maternity Leave Cannot Be More Than 50 Days');
      } else add('Not Eligible For Maternity Leave');
    } else if (name === 'Sick Leave' || name === 'Exam Leave') {
      const c = await attendanceLeaveCounts(userId, companyCode);
      if (name === 'Sick Leave' && c.sick >= 71) add('Total Sick Leave Days Cannot Accept More Than 70');
      if (name === 'Exam Leave' && c.exam >= 16) add('Total Exam Leave Days Cannot Accept More Than 15');
    } else if (name === 'Hajj Leave') {
      if (relig === 'ISLAM') {
        if (noOfDays > 14) add('Hajj Leave Days Cannot Accept More Than 14');
      } else add('Not Eligible For Hajj Leave');
    } else if (name === 'Marriage Leave') {
      if (mar === 'Single') {
        if (noOfDays > 3) add('Marriage Leave Days Cannot Accept More Than 3');
      } else add('Not Eligible For Marriage Leave');
    }
    // Emergency Leave: same utilised >= 6 check as above.
  }

  // --- txtLeaveEndDateOther1_TextChanged ---
  if (start && end && end >= start) {
    const max = type.active ? type.maxAllowed : null;
    const allowed = type.active ? type.allowedDays : null;
    if (name === 'Emergency Leave') {
      if (max !== null && noOfDays + utilised > max) add(`Emergency Leave Cannot Be Taken More Than ${max}`);
      else if (allowed !== null && noOfDays > allowed)
        add(`Emergency Leave Cannot Be Taken More Than ${allowed} Days At a Time`);
    } else if (name === 'Maternity Leave') {
      if (allowed !== null && noOfDays > allowed) add(`Maternity Leave Cannot Be Taken More Than ${allowed} Days At a Time`);
    } else if (name === 'Death Leave') {
      if (noOfDays > deathLeaveLimit) add(`Death Leave Cannot Be Taken More Than ${deathLeaveLimit} Days`);
    } else if (name === 'Iddah Leave') {
      if (allowed !== null && noOfDays > allowed) add(`Iddah Leave Cannot Be Taken More Than ${allowed} Days At a Time`);
    } else if (name === 'Exam Leave') {
      if (max !== null && noOfDays + utilised > max) add(`Exam Leave Cannot Be Taken More Than ${max}`);
    } else if (name === 'Hajj Leave') {
      if (allowed !== null && noOfDays + utilised > allowed) add(`Hajj Leave Cannot Be Taken More Than ${allowed}`);
      else if ((await getPrev()).count > 0) add(`Hajj Leave Already Taken On : ${prev.firstDate}`);
    } else if (name === 'Marriage Leave') {
      if (allowed !== null && noOfDays > allowed) add(`Marriage Leave Cannot Be Taken More Than ${allowed}`);
      else if ((await getPrev()).count > 0) add(`Marriage Leave Already Taken On : ${prev.firstDate}`);
    }
  }

  return { noOfDays, utilised, deathLeaveLimit, errors };
}

// Legacy ValidationSaveOther, second half: same month, payroll, attendance.
async function periodChecks(userId, companyCode, start, end) {
  if (start.getMonth() !== end.getMonth() || start.getFullYear() !== end.getFullYear()) {
    return ['Month and Year For Leave Start Date and Leave End Date To Be Same, Cannot Enter Leave Application For These Date'];
  }
  const m = start.getMonth() + 1;
  const y = start.getFullYear();
  const payMth = m === 12 ? 1 : m + 1;
  const payYr = m === 12 ? y + 1 : y;
  const pay = await query(
    `SELECT EMPNO FROM PAYD WHERE EMPNO = :userId AND YR = :yr AND MTH = :mth AND COMP_CD = :companyCode AND ROWNUM = 1`,
    { userId, yr: payYr, mth: payMth, companyCode }
  );
  if (pay.rows.length) return ['Payroll Already Processed , Cannot Enter Leave Application For This Date'];
  const att = await query(
    `SELECT EMP_CODE FROM EMPATTVW
      WHERE EMP_CODE = :userId AND YEAR = :yr AND MTH = :mth AND STATUS IN ('Approved', 'Closed') AND ROWNUM = 1`,
    { userId, yr: y, mth: m }
  );
  if (att.rows.length) return ['Attendance Already Approved , Cannot Enter Leave Application For This Date'];
  return [];
}

// Parses the shared body fields of calculate / submit.
function readInput(body, leaveTypes) {
  const leaveCode = str(body.leaveCode).trim();
  const type = leaveCode && leaveCode !== '0' ? leaveTypes.find((t) => t.code === leaveCode) || null : null;
  const rawCategory = str(body.category).trim();
  // ddlCategoryType is only enabled for Death Leave; reset to "Select" otherwise.
  const category = type && type.name === 'Death Leave' && rawCategory ? rawCategory : NO_CATEGORY;
  return {
    leaveCode,
    type,
    category,
    start: parseDate(body.startDate),
    end: parseDate(body.endDate),
    remarks: str(body.remarks).trim(),
  };
}

const approverList = (r, names = {}) =>
  [1, 2, 3, 4, 5]
    .map((i) => ({
      level: i,
      empNo: str(r[`APPR${i}`]).trim(),
      name: names[str(r[`APPR${i}`]).trim()] || '',
      status: str(r[`STATUS${i}`]),
      signDate: ymd(r[`SIGNDT${i}`]),
    }))
    .filter((a) => a.empNo);

// ---- Handlers -------------------------------------------------------------

// GET /v1/ess/other-leave
exports.getForm = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const emp = await loadEmployee(userId, companyCode);
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });

    const [leaveTypes, active, used] = await Promise.all([
      loadLeaveTypes(companyCode),
      query(
        `SELECT * FROM (
           SELECT LVEAPP_NO, LVE_DT, DIVN, LVE_TYPE, LEAVE_CODE, ATT_REMARKS, LVE_CAT_DL, NO_OF_DAYS,
                  STRT_DT, END_DT, REMARK, SUP_REMARK, HR_REMARK, STATUS,
                  APPR1, STATUS1, SIGNDT1, APPR2, STATUS2, SIGNDT2, APPR3, STATUS3, SIGNDT3,
                  APPR4, STATUS4, SIGNDT4, APPR5, STATUS5, SIGNDT5
             FROM LEAVEMASTOTHER
            WHERE EMP_NO = :userId AND LVE_ACT = 'Y' AND COMP_CD = :companyCode
            ORDER BY LVE_DT DESC, LVEAPP_NO DESC)
          WHERE ROWNUM = 1`,
        { userId, companyCode }
      ),
      query(
        `SELECT TRIM(LEAVE_CODE) AS LEAVE_CODE, SUM(NO_OF_DAYS) AS TOTAL,
                SUM(CASE WHEN EXTRACT(YEAR FROM STRT_DT) = :year THEN NO_OF_DAYS ELSE 0 END) AS THIS_YEAR,
                COUNT(*) AS CNT
           FROM LEAVEMASTOTHER
          WHERE EMP_NO = :userId AND COMP_CD = :companyCode
          GROUP BY TRIM(LEAVE_CODE)`,
        { userId, companyCode, year: new Date().getFullYear() }
      ),
    ]);

    const usedBy = Object.fromEntries(used.rows.map((r) => [str(r.LEAVE_CODE), r]));
    let application = null;
    const a = active.rows[0];
    if (a) {
      const codes = [1, 2, 3, 4, 5].map((i) => str(a[`APPR${i}`]).trim()).filter(Boolean);
      const names = {};
      if (codes.length) {
        const binds = { companyCode };
        codes.forEach((c, i) => (binds[`a${i}`] = c));
        const { rows } = await query(
          `SELECT EMP_NO, EMP_NAME FROM EMPLOYEE
            WHERE COMP_CD = :companyCode AND EMP_NO IN (${codes.map((_, i) => `:a${i}`).join(', ')})`,
          binds
        );
        rows.forEach((r) => (names[str(r.EMP_NO).trim()] = str(r.EMP_NAME)));
      }
      const code = str(a.LEAVE_CODE).trim();
      application = {
        applicationNo: str(a.LVEAPP_NO),
        applicationDate: ymd(a.LVE_DT),
        division: str(a.DIVN),
        leaveCode: code,
        leaveType: str(a.LVE_TYPE),
        leaveRemarks: str(a.ATT_REMARKS) || leaveTypes.find((t) => t.code === code)?.remarks || '',
        category: str(a.LVE_CAT_DL) === NO_CATEGORY ? '' : str(a.LVE_CAT_DL),
        noOfDays: a.NO_OF_DAYS === null ? null : Number(a.NO_OF_DAYS),
        startDate: ymd(a.STRT_DT),
        endDate: ymd(a.END_DT),
        remarks: str(a.REMARK),
        supervisorRemarks: str(a.SUP_REMARK),
        hrRemarks: str(a.HR_REMARK),
        status: str(a.STATUS),
        approvers: approverList(a, names),
      };
    }

    res.json({
      success: true,
      data: {
        employee: {
          empNo: str(emp.EMP_NO),
          name: str(emp.EMP_NAME),
          division: str(emp.CST_CODE),
          sex: str(emp.SEX),
          maritalStatus: str(emp.MAR_STAT),
          religion: str(emp.RELIG_CODE),
        },
        application,
        leaveTypes: leaveTypes.map((t) => {
          const u = usedBy[t.code];
          return {
            code: t.code,
            name: t.name,
            remarks: t.remarks,
            maxAllowed: t.active ? t.maxAllowed : null,
            allowedDays: t.active ? t.allowedDays : null,
            requiresCategory: t.name === 'Death Leave',
            utilisedTotal: u ? num(u.TOTAL) : 0,
            utilisedThisYear: u ? num(u.THIS_YEAR) : 0,
            applications: u ? num(u.CNT) : 0,
          };
        }),
        categoryTypes: CATEGORY_TYPES.map((c) => ({ value: c, maxDays: DEATH_LEAVE_DAYS[c] ?? 0 })),
        remarksMaxLength: REMARKS_MAX,
      },
      ...(!application && { message: 'Records Not Found' }),
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/other-leave/calculate  { leaveCode, category?, startDate?, endDate? }
// Always 200 (except malformed dates): returns the computed values and the
// legacy messages the postbacks would show, with valid=false if any.
exports.calculate = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const leaveTypes = await loadLeaveTypes(companyCode);
    const input = readInput(req.body || {}, leaveTypes);
    if (input.start === undefined || input.end === undefined) return badRequest(res, MSG_DATE_FORMAT, [MSG_DATE_FORMAT]);
    if (input.leaveCode && input.leaveCode !== '0' && !input.type) return badRequest(res, 'Invalid Leave Type', ['Invalid Leave Type']);

    const emp = await loadEmployee(userId, companyCode);
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });

    const r = await evaluate(userId, companyCode, emp, input);
    if (input.start && input.end && input.end >= input.start && !r.errors.length) {
      r.errors.push(...(await periodChecks(userId, companyCode, input.start, input.end)));
    }
    res.json({
      success: true,
      data: {
        leaveCode: input.type?.code || '',
        leaveType: input.type?.name || '',
        leaveRemarks: input.type?.remarks || '',
        category: input.category === NO_CATEGORY ? '' : input.category,
        startDate: ymd(input.start),
        endDate: ymd(input.end),
        noOfDays: r.noOfDays,
        utilised: r.utilised,
        deathLeaveLimit: r.deathLeaveLimit,
        valid: r.errors.length === 0,
        errors: r.errors,
      },
      ...(r.errors.length && { message: r.errors[0] }),
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/other-leave  { leaveCode, category?, startDate, endDate, remarks? }
exports.submit = async (req, res, next) => {
  try {
    const { userId, userName, companyCode } = req.user;
    const leaveTypes = await loadLeaveTypes(companyCode);
    const input = readInput(req.body || {}, leaveTypes);

    // ValidationSaveOther (first half)
    const errors = [];
    if (!input.type) errors.push(input.leaveCode && input.leaveCode !== '0' ? 'Invalid Leave Type' : 'Select Leave Type');
    if (input.start === undefined || input.end === undefined) errors.push(MSG_DATE_FORMAT);
    if (input.start === null) errors.push('Leave Start Date Cannot Be Blank');
    if (input.end === null) errors.push('Leave End Date Cannot Be Blank');
    if (input.start && input.end && input.end < input.start) errors.push(MSG_END_BEFORE_START);
    if (input.remarks.length > REMARKS_MAX) errors.push(`Remarks Cannot Exceed ${REMARKS_MAX} Characters`);
    if (errors.length) return badRequest(res, errors[0], errors);

    const emp = await loadEmployee(userId, companyCode);
    if (!emp) return res.status(404).json({ success: false, message: 'Employee not found' });

    // Recompute everything server-side (no. of days, utilised, per-type rules).
    const r = await evaluate(userId, companyCode, emp, input);
    if (!r.errors.length) r.errors.push(...(await periodChecks(userId, companyCode, input.start, input.end)));
    if (r.errors.length) return badRequest(res, r.errors[0], r.errors);

    // Legacy: application date is today, or the start date if that is earlier.
    const appDate = input.start < today() ? input.start : today();

    const result = await withTransaction(async (tx) => {
      // Lock the employee row so two submits can't take the same number.
      const lock = await tx(
        `SELECT CST_CODE FROM EMPLOYEE
          WHERE EMP_NO = :userId AND COMP_CD = :companyCode AND RETIRED = 'No' FOR UPDATE`,
        { userId, companyCode }
      );
      const divisionCode = str(lock.rows[0]?.CST_CODE);

      const appr = await tx(
        `SELECT APPR1, APPR2, APPR3, APPR4, APPR5 FROM (
           SELECT APPR1, APPR2, APPR3, APPR4, APPR5 FROM DOCUMENTAPPROVAL
            WHERE DOC_DIV = :divisionCode ORDER BY DOC_CODE)
          WHERE ROWNUM = 1`,
        { divisionCode }
      );
      const ap = appr.rows[0] || {};
      const approvers = {};
      for (let i = 1; i <= 5; i++) {
        const e = str(ap[`APPR${i}`]).trim();
        approvers[`appr${i}`] = e || null;
        approvers[`status${i}`] = e ? 'Pending' : null;
      }

      // Legacy: MAX(LVEAPP_NO)+1 for this employee, else YY + empNo + "501".
      // For a non-numeric empNo that number is not numeric, so the suffix after
      // YY + empNo is incremented instead.
      const nums = await tx(
        `SELECT TRIM(LVEAPP_NO) AS NO FROM LEAVEMASTOTHER WHERE EMP_NO = :userId AND COMP_CD = :companyCode`,
        { userId, companyCode }
      );
      const all = nums.rows.map((x) => str(x.NO));
      const numeric = all.filter((n) => /^[0-9]+$/.test(n)).map(BigInt);
      const prefix = `${String(new Date().getFullYear()).slice(2)}${userId}`;
      let applicationNo;
      if (numeric.length && /^[0-9]+$/.test(userId)) {
        applicationNo = (numeric.reduce((a, b) => (b > a ? b : a)) + 1n).toString();
      } else {
        const sufs = all
          .filter((n) => n.startsWith(prefix) && /^[0-9]+$/.test(n.slice(prefix.length)))
          .map((n) => Number(n.slice(prefix.length)));
        applicationNo = `${prefix}${sufs.length ? Math.max(...sufs) + 1 : 501}`;
      }

      await tx(
        `INSERT INTO LEAVEMASTOTHER
                (LVEAPP_NO, LVE_DT, EMP_NO, DIVN, LEAVE_CODE, LVE_TYPE, ATT_REMARKS, STRT_DT, END_DT, LSTDY_WRK,
                 LVE_CAT_DL, NO_OF_DAYS, REMARK, LVE_ACT,
                 APPR1, STATUS1, SIGNDT1, APPR2, STATUS2, SIGNDT2, APPR3, STATUS3, SIGNDT3,
                 APPR4, STATUS4, SIGNDT4, APPR5, STATUS5, SIGNDT5,
                 STATUS, COMP_CD, UCODE, UDATE)
         VALUES (:applicationNo, :appDate, :userId, :divisionCode, :leaveCode, :leaveType, :attRemarks, :startDate, :endDate, NULL,
                 :category, :noOfDays, :remarks, 'Y',
                 :appr1, :status1, NULL, :appr2, :status2, NULL, :appr3, :status3, NULL,
                 :appr4, :status4, NULL, :appr5, :status5, NULL,
                 'Pending', :companyCode, :ucode, SYSDATE)`,
        {
          applicationNo,
          appDate,
          userId,
          divisionCode,
          leaveCode: input.type.code,
          leaveType: input.type.name,
          attRemarks: input.type.remarks,
          startDate: input.start,
          endDate: input.end,
          category: input.category,
          noOfDays: r.noOfDays,
          remarks: input.remarks,
          ...approvers,
          companyCode,
          ucode: userName || userId,
        }
      );
      return { applicationNo, divisionCode, approvers };
    });

    res.status(201).json({
      success: true,
      message: `Other Leave Application : ${result.applicationNo} Submitted Successfully!`,
      data: {
        applicationNo: result.applicationNo,
        applicationDate: ymd(appDate),
        division: result.divisionCode,
        leaveCode: input.type.code,
        leaveType: input.type.name,
        leaveRemarks: input.type.remarks,
        category: input.category === NO_CATEGORY ? '' : input.category,
        startDate: ymd(input.start),
        endDate: ymd(input.end),
        noOfDays: r.noOfDays,
        utilised: r.utilised,
        remarks: input.remarks,
        status: 'Pending',
        approvers: approverList(
          Object.fromEntries(Object.entries(result.approvers).map(([k, v]) => [k.toUpperCase(), v]))
        ),
      },
    });
  } catch (err) {
    next(err);
  }
};

function listRows(rows) {
  return rows.map((r) => ({
    applicationNo: str(r.LVEAPP_NO),
    type: str(r.LVE_TYPE),
    applicationDate: ymd(r.LVE_DT),
    startDate: ymd(r.STRT_DT),
    endDate: ymd(r.END_DT),
    noOfDays: r.NO_OF_DAYS === null || r.NO_OF_DAYS === undefined ? null : Number(r.NO_OF_DAYS),
    status: str(r.STATUS),
  }));
}

// GET /v1/ess/other-leave/pending   (legacy lnkLeaveOtherPending_Click)
exports.pending = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT LVEAPP_NO, LVE_TYPE, LVE_DT, STRT_DT, END_DT, NO_OF_DAYS, STATUS
         FROM LEAVEMASTOTHER
        WHERE STATUS = 'Pending' AND EMP_NO = :userId AND COMP_CD = :companyCode
        ORDER BY LVEAPP_NO`,
      { userId, companyCode }
    );
    res.json({ success: true, data: listRows(rows) });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/other-leave/closed   (legacy lnkLeaveOtherClosed_Click: Approved, current year)
exports.closed = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT LVEAPP_NO, LVE_TYPE, LVE_DT, STRT_DT, END_DT, NO_OF_DAYS, STATUS
         FROM LEAVEMASTOTHER
        WHERE STATUS = 'Approved' AND EXTRACT(YEAR FROM LVE_DT) = :year
          AND EMP_NO = :userId AND COMP_CD = :companyCode
        ORDER BY LVEAPP_NO`,
      { userId, companyCode, year: new Date().getFullYear() }
    );
    res.json({ success: true, data: listRows(rows) });
  } catch (err) {
    next(err);
  }
};
