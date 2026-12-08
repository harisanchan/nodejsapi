// Annual Leave Application ("Request" box -> imgLeaveApplication), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                  -> API
//   btnRequestLeaveApplication_Click (loads the active      -> GET  /v1/ess/leave-application
//   application + status images), Page_Load/EmployeeDetails
//   (last leave return, lv_days, wrk_days, Pre_bal),
//   BindDataLeaveType, BindDataCarrier, TestPro (balance
//   preview when a leave type is picked)
//   txtLeaveStartDate_TextChanged, txtLastDayWorkDate_       -> POST /v1/ess/leave-application/calculate
//   TextChanged, ValidationSave, btnProcess_Click ("Proceed")
//   btnLeaveApplicationSubmit_Click (LEAVEMAST insert with   -> POST /v1/ess/leave-application
//   approvers APPR1..APPR5 from DOCUMENTAPPROVAL)
//   lnkLeavePending_Click                                   -> GET  /v1/ess/leave-application/pending
//   lnkLeaveClosed_Click                                    -> GET  /v1/ess/leave-application/closed
//
// Only the leave types the legacy dropdown offered are accepted: ATTCODE 4
// (Annual Leave) and 41 (Leave Encashment), LVE_REL = 'L'.
// The legacy code sent no mail on submit ("//DAC.SendMail(); //need to send email").
const { query, withTransaction } = require('../config/db');
const { str, num, ymd } = require('../utils/format');

const ANNUAL = '4';
const ENCASHMENT = '41';
const LEAVE_CODES = [ANNUAL, ENCASHMENT];

// Legacy markup MaxLengths / radio-button lists.
const CONTACT_MAX = 12; // txtEmergencyNo (NumberOnly)
const REMARKS_MAX = 150; // txtRemarks
const REQUIRED_LEAVE_MAX = 99; // txtRequiredLeave MaxLength=2
const YES_NO = ['Yes', 'No'];
const TASK_OPTIONS = ['Yes', 'No', 'N/A']; // rbtnlTask
const TICKET_TYPES = [
  { value: 'OneWay', label: 'OneWay' },
  { value: 'Two Way', label: 'Return' },
]; // rbtnlDeparture
const NOT_SELECTED = '0'; // value of the legacy "-Select-" dropdown item

// Leave status images, in order; reaching a stage ticks it and all before it.
const STAGES = ['Pending', 'Processed', 'Approved', 'Settlement', 'Paid', 'Closed'];
// An active application in one of these does not stop a new one (assumption:
// only "Closed" is set by the legacy code; the others are guarded just in case).
const FINISHED = ['Closed', 'Rejected', 'Cancelled'];

// Legacy btnRequestLeaveApplication_Click mapping of LVE_TYPE text -> ATTCODE,
// used for old rows without LEAVE_CODE.
const LEGACY_TYPE_CODES = {
  Annual: '4',
  'Sick Leave': '5',
  Unpaid: '8',
  'Special Leave - Hajj': '13',
  'Special Leave - Exam': '20',
  'Maternity Leave': '22',
  'Special Leave - Marriage': '24',
  Emergency: '25',
  'Special Leave - Death': '28',
};

const MSG = {
  selectType: 'Select Leave Type',
  requiredDays: 'Enter Required Leave Days',
  lastDayWork: 'Enter Last Day Of Work',
  startDate: 'Enter Leave Start Date',
  badDate: 'Invalid Date Format, Please Enter Date in dd/mm/yyyy Format',
  holiday: 'Leave Start Date Selected Is A Holiday..Change The Date',
  encashFuture: 'Leave Encashment Date Cannot be More than Current Date',
  ticket: 'Employee Is Not Having Ticket Eligibility..Cannot Select Ticket Encashment as Yes',
};

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}

// ---- Dates / numbers ------------------------------------------------------
// Accepts "YYYY-MM-DD" or the legacy "dd/MM/yyyy"; returns a local-midnight Date or null.
function parseDate(v) {
  const s = str(v).trim();
  let y, m, d;
  let match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (match) [, y, m, d] = match.map(Number);
  else if ((match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s))) [, d, m, y] = match.map(Number);
  else return null;
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? date : null;
}

const toDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const today = () => toDay(new Date());
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
// Whole days from a to b (TimeSpan.Days in the legacy code); rounding absorbs DST shifts.
const daysBetween = (a, b) => Math.round((toDay(b) - toDay(a)) / 86400000);

// .NET Math.Round(double) rounds half to even ("banker's rounding").
function roundHalfEven(x) {
  if (!Number.isFinite(x)) return 0;
  return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x);
}

const isBlank = (v) => v === undefined || v === null || str(v).trim() === '';

// ---- Lookups --------------------------------------------------------------
async function loadEmployee(userId, companyCode) {
  const { rows } = await query(
    `SELECT e.EMP_NO, e.EMP_NAME, e.CST_CODE, e.DOJ, e.LAST_LEAVE, e.LV_DAYS, e.WRK_DAYS,
            e.PRE_BAL, e.PAY_STAT, e.TKT_FLAG, e.RELIG_CODE,
            (SELECT MAX(c.CCNAME) FROM CSTCEN c WHERE c.CCCODE = e.CST_CODE AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME
       FROM EMPLOYEE e
      WHERE e.EMP_NO = :userId AND e.RETIRED = 'No' AND e.COMP_CD = :companyCode`,
    { userId, companyCode }
  );
  return rows[0] || null;
}

// BindDataLeaveType
async function loadLeaveTypes(companyCode) {
  const { rows } = await query(
    `SELECT ATTCODE, ATTDESC, ATT_REMARKS FROM ATTCODE
      WHERE ATTCODE IN ('4', '41') AND LVE_REL = 'L' AND COMP_CD = :companyCode
      ORDER BY ATTDESC`,
    { companyCode }
  );
  return rows.map((r) => ({ code: str(r.ATTCODE), name: str(r.ATTDESC), remarks: str(r.ATT_REMARKS) }));
}

// BindDataCarrier: airlines, and the employee's own sector(s) from SECTFARE.
async function loadCarriers() {
  const { rows } = await query(`SELECT NAME FROM AIRLINE ORDER BY NAME`);
  return rows.map((r) => str(r.NAME));
}

async function loadSectors(userId, companyCode) {
  const { rows } = await query(
    `SELECT SECT_CODE, SECT_FRM, SECT_TO FROM SECTFARE
      WHERE SECT_CODE IN (SELECT SECT_CODE FROM EMPLOYEE WHERE EMP_NO = :userId AND COMP_CD = :companyCode)
      ORDER BY SECT_CODE`,
    { userId, companyCode }
  );
  return rows.map((r) => ({ code: str(r.SECT_CODE), from: str(r.SECT_FRM), to: str(r.SECT_TO) }));
}

// Approvers: first DOCUMENTAPPROVAL row (by DOC_CODE) for the employee's division
// (legacy: select * from DOCUMENTAPPROVAL order by DOC_CODE, then Select("Doc_Div = ...")).
async function loadApprovers(divisionCode, companyCode) {
  const { rows } = await query(
    `SELECT APPR1, APPR2, APPR3, APPR4, APPR5 FROM DOCUMENTAPPROVAL
      WHERE DOC_DIV = :divisionCode
      ORDER BY DOC_CODE
      FETCH FIRST 1 ROWS ONLY`,
    { divisionCode: str(divisionCode) }
  );
  const r = rows[0] || {};
  const levels = [1, 2, 3, 4, 5].map((level) => ({ level, empNo: str(r[`APPR${level}`]).trim() }));
  const empNos = [...new Set(levels.map((a) => a.empNo).filter(Boolean))];
  const names = {};
  if (empNos.length) {
    const binds = { companyCode };
    const keys = empNos.map((e, i) => {
      binds[`e${i}`] = e;
      return `:e${i}`;
    });
    const res = await query(
      `SELECT EMP_NO, EMP_NAME FROM EMPLOYEE WHERE COMP_CD = :companyCode AND EMP_NO IN (${keys.join(', ')})`,
      binds
    );
    for (const e of res.rows) names[str(e.EMP_NO)] = str(e.EMP_NAME);
  }
  return levels.map((a) => ({
    ...a,
    name: a.empNo ? names[a.empNo] || null : null,
    status: a.empNo ? 'Pending' : '', // legacy txtStatusN
  }));
}

async function holidayOn(date, companyCode) {
  const { rows } = await query(
    `SELECT HDESC FROM HOLIDAY
      WHERE COMP_CD = :companyCode AND TRUNC(HDATE) = :day AND TYPE IN ('H', 'O', 'E', 'D')`,
    { companyCode, day: date }
  );
  return rows.length ? str(rows[0].HDESC) || 'Holiday' : null;
}

// ---- Active application / status ------------------------------------------
const ACTIVE_COLUMNS = `LVEAPP_NO, LVE_DT, LVE_TYPE, LEAVE_CODE, STATUS, CON_PHONE, NO_DYS, PRV_BAL, WRK_DYS,
  ERD_LVE, GRT_LVE, PRS_BAL, ACCU_LEAVE_DAYS, STRT_DT, END_DT, LSTDY_WRK, LVEFRST_DY, LVELAST_DY, DEP_DY,
  LAST_LEAVE, FLGT_BOOK, FLGT_NO, FLGT_FRM, FLGT_TO, FAMTKT_BOOK, BKTYPE, ATT_REMARKS, TASK_HAND,
  LEAVE_ENCASH, NVL(LEAVE_REMARKS, REM) AS REMARKS, CONFORMS_SERVICE, CLEAR_DEPT, CLEAR_ACCT,
  APPR1, STATUS1, SIGNDT1, APPR2, STATUS2, SIGNDT2, APPR3, STATUS3, SIGNDT3,
  APPR4, STATUS4, SIGNDT4, APPR5, STATUS5, SIGNDT5`;

// Legacy btnRequestLeaveApplication_Click / lnkLeavePending_Click filter.
const ACTIVE_WHERE = `EMP_NO = :userId AND COMP_CD = :companyCode
  AND LVE_ACT = 'Y' AND LEAVE_STATUS = 'Y' AND ACT_RTN IS NULL`;

function stages(status) {
  const reached = STAGES.indexOf(status);
  return STAGES.map((name, i) => ({ name, done: reached >= 0 && i <= reached }));
}

const optNum = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const sel = (v) => (str(v) === NOT_SELECTED ? '' : str(v));

function toApplication(r) {
  const status = str(r.STATUS);
  return {
    applicationNo: str(r.LVEAPP_NO),
    applicationDate: ymd(r.LVE_DT),
    leaveTypeCode: str(r.LEAVE_CODE) || LEGACY_TYPE_CODES[str(r.LVE_TYPE)] || null,
    leaveType: str(r.LVE_TYPE),
    leaveRemarks: str(r.ATT_REMARKS),
    status,
    stages: stages(status),
    contactNo: str(r.CON_PHONE),
    requiredLeave: optNum(r.NO_DYS),
    previousBalance: optNum(r.PRV_BAL),
    daysWorked: optNum(r.WRK_DYS),
    earnedLeave: optNum(r.ERD_LVE),
    approvedLeave: optNum(r.GRT_LVE),
    newBalance: optNum(r.PRS_BAL),
    accumulatedLeaveDays: optNum(r.ACCU_LEAVE_DAYS),
    leaveStartDate: ymd(r.STRT_DT),
    leaveEndDate: ymd(r.END_DT),
    lastDayWorkDate: ymd(r.LSTDY_WRK),
    firstDayLeaveDate: ymd(r.LVEFRST_DY),
    lastDayLeaveDate: ymd(r.LVELAST_DY) || ymd(r.LAST_LEAVE),
    departureDate: ymd(r.DEP_DY),
    bookingRequired: YES_NO.includes(str(r.FLGT_BOOK)) ? str(r.FLGT_BOOK) : 'No',
    carrier: sel(r.FLGT_NO),
    fromSector: sel(r.FLGT_FRM),
    toSector: sel(r.FLGT_TO),
    familyTicket: str(r.FAMTKT_BOOK) || 'No',
    ticketType: str(r.BKTYPE),
    ticketEncashment: str(r.LEAVE_ENCASH) || 'No',
    taskHandover: str(r.TASK_HAND) || 'No',
    remarks: str(r.REMARKS),
    confirmsServiceAgreement: str(r.CONFORMS_SERVICE),
    clearanceDepartment: str(r.CLEAR_DEPT) || 'No',
    clearanceAccounts: str(r.CLEAR_ACCT) || 'No',
    approvers: [1, 2, 3, 4, 5].map((n) => ({
      level: n,
      empNo: str(r[`APPR${n}`]),
      status: str(r[`STATUS${n}`]),
      signDate: ymd(r[`SIGNDT${n}`]),
    })),
  };
}

const blocksNewApplication = (r) => !FINISHED.includes(str(r.STATUS));
const alreadyEnteredMessage = (r) =>
  `The Leave Application Entered Already and Status Is : ${str(r.STATUS)}, Cannot Edit/Delete`;

// ---- Calculation ----------------------------------------------------------
// Last leave return date: EMPLOYEE.LAST_LEAVE, else date of joining (EmployeeDetails).
const lastLeaveReturn = (e) =>
  e.LAST_LEAVE instanceof Date ? toDay(e.LAST_LEAVE) : e.DOJ instanceof Date ? toDay(e.DOJ) : null;

// TestPro / btnProcess_Click balance figures for a given last day of work.
function balances(e, lastDayWork, approvedLeave = 0) {
  const returned = lastLeaveReturn(e);
  const leaveDays = num(e.LV_DAYS); // EMPLOYEE.LV_DAYS (leave days per WRK_DAYS worked)
  const workDays = num(e.WRK_DAYS);
  const daysWorked = daysBetween(returned, lastDayWork) + 1;
  // Legacy reads Pre_bal with "pay_stat='Y'"; otherwise the field stays 0.
  const previousBalance = str(e.PAY_STAT) === 'Y' ? num(e.PRE_BAL) : 0;
  let accumulatedLeaveDays = 0;
  let earnedLeave = 0;
  if (daysWorked > 0 && workDays > 0) {
    accumulatedLeaveDays = roundHalfEven((daysWorked / workDays) * leaveDays);
    earnedLeave = roundHalfEven(roundHalfEven((leaveDays * daysWorked) / workDays) + previousBalance);
  }
  // Legacy: New Balance is only worked out once leave has been approved (GRT_LVE);
  // on a new application Approved Leave is 0 and New Balance stays 0.
  const newBalance = approvedLeave ? earnedLeave - approvedLeave : 0;
  return {
    lastLeaveReturnDate: ymd(returned),
    leaveDaysEntitlement: leaveDays,
    workDaysBasis: workDays,
    daysWorked,
    previousBalance,
    accumulatedLeaveDays,
    earnedLeave,
    approvedLeave,
    newBalance,
  };
}

// Reads the date fields, fills the defaults the legacy TextChanged handlers set,
// runs ValidationSave and btnProcess_Click. Returns { errors } or { errors: [], result }.
async function calculate(body, e, leaveTypes, companyCode) {
  const errors = [];
  const add = (m) => {
    if (!errors.includes(m)) errors.push(m);
  };

  const code = str(body.leaveTypeCode).trim();
  const type = leaveTypes.find((t) => t.code === code);
  if (!type) add(MSG.selectType);

  const dates = {};
  for (const f of ['leaveStartDate', 'leaveEndDate', 'lastDayWorkDate', 'departureDate', 'firstDayLeaveDate', 'lastDayLeaveDate']) {
    if (isBlank(body[f])) continue;
    const d = parseDate(body[f]);
    if (!d) add(`${MSG.badDate} (${f})`);
    else dates[f] = d;
  }

  let requiredLeave = null;
  if (!isBlank(body.requiredLeave)) {
    requiredLeave = Number(body.requiredLeave);
    if (!Number.isInteger(requiredLeave) || requiredLeave < 1 || requiredLeave > REQUIRED_LEAVE_MAX) {
      add(`${MSG.requiredDays} (1-${REQUIRED_LEAVE_MAX})`);
      requiredLeave = null;
    }
  }

  const start = dates.leaveStartDate;
  if (!start && isBlank(body.leaveStartDate)) add(MSG.startDate);
  if (start && !dates.leaveEndDate && !requiredLeave && isBlank(body.leaveEndDate)) add(MSG.requiredDays);
  if (errors.length || !start || !type) return { errors };

  // txtLeaveStartDate_TextChanged checks.
  const holiday = await holidayOn(start, companyCode);
  if (holiday) add(MSG.holiday);
  if (code === ENCASHMENT && start > today()) add(MSG.encashFuture);

  // Defaults set by txtLeaveStartDate_TextChanged / txtLastDayWorkDate_TextChanged.
  const end = dates.leaveEndDate || addDays(start, requiredLeave - 1);
  // Leave Encashment: Last Day Of Work / Departure are disabled and forced to start - 1.
  const lastDayWork = code === ENCASHMENT ? addDays(start, -1) : dates.lastDayWorkDate || addDays(start, -1);
  const departure = code === ENCASHMENT ? lastDayWork : dates.departureDate || lastDayWork;
  const firstDay = dates.firstDayLeaveDate || start;
  const lastDay = dates.lastDayLeaveDate || end;

  // ValidationSave (one message per rule; the legacy code repeated some rules).
  if (+start === +lastDayWork) add('Last Day Of Work And Leave Start Date Cannot Be Same');
  if (departure < lastDayWork) add('Departure Date Cannot Be Less Than Last Day Of Work');
  if (start < lastDayWork) add('Leave Start Date Cannot Be Less Than Last Day Of Work');
  if (end < start) add('Leave Start Date Entered Is Greater Than Leave End Date');
  if (firstDay < start) add('Leave Start Date Entered Is Greater Than First Day Of Leave');
  if (lastDay < start) add('Leave Start Date Entered Is Greater Than Last Day Of Leave');
  if (departure > start) add('Departure Day Cannot Be Greater Than Leave Start Date');
  if (firstDay > end) add('Leave End Date Entered Is Less Than First Day Of Leave');
  if (lastDay > end) add('Leave End Date Entered Is Less Than Last Day Of Leave');
  if (lastDayWork > end) add('Leave End Date Entered Is Less Than Last Day Of Work');
  if (departure > end) add('Leave End Date Entered Is Less Than Departure Date');
  if (lastDay < firstDay) add('First Day Of Leave Entered Is Greater Than Last Day Of Leave');
  if (lastDayWork > firstDay) add('First Day Of Leave Entered Is Less Than Last Day Of Work');

  const ticketEncashment = str(body.ticketEncashment).trim() || 'No';
  if (ticketEncashment === 'Yes' && str(e.TKT_FLAG) !== 'Yes') add(MSG.ticket);

  if (!lastLeaveReturn(e)) add('Last Leave Return Date / Date Of Joining Is Not Set For The Employee');
  if (errors.length) return { errors };

  // btnProcess_Click: Required Leave is recomputed from the dates.
  const days = daysBetween(start, end) + 1;
  return {
    errors,
    result: {
      leaveTypeCode: type.code,
      leaveType: type.name,
      leaveRemarks: type.remarks,
      requiredLeave: days,
      leaveStartDate: ymd(start),
      leaveEndDate: ymd(end),
      firstDayLeaveDate: ymd(firstDay),
      lastDayLeaveDate: ymd(lastDay),
      lastDayWorkDate: ymd(lastDayWork),
      departureDate: ymd(departure),
      ticketEncashment,
      ...balances(e, lastDayWork),
      _dates: { start, end, firstDay, lastDay, lastDayWork, departure },
    },
  };
}

const publicResult = ({ _dates, ...rest }) => rest;

// Submit-only fields (radio buttons, dropdowns, text).
function readSubmitFields(body, carriers, sectors) {
  const errors = [];
  const pick = (name, allowed, fallback) => {
    const v = isBlank(body[name]) ? fallback : str(body[name]).trim();
    if (v !== '' && !allowed.includes(v)) errors.push(`${name} must be one of ${allowed.join(', ')}`);
    return v;
  };

  const taskHandover = pick('taskHandover', TASK_OPTIONS, '');
  if (!taskHandover) errors.push('Select Task Hand-over Initiated (Yes, No or N/A)'); // rfvrbtnlTask
  const bookingRequired = pick('bookingRequired', YES_NO, 'No');
  const familyTicket = pick('familyTicket', YES_NO, 'No');
  pick('ticketEncashment', YES_NO, 'No');

  let ticketType = '';
  let carrier = NOT_SELECTED;
  let fromSector = NOT_SELECTED;
  let toSector = NOT_SELECTED;
  // rbtnlBooking_SelectedIndexChanged: with "No" the ticket fields are disabled/cleared.
  if (bookingRequired === 'Yes') {
    ticketType = pick('ticketType', TICKET_TYPES.map((t) => t.value), '');
    if (!isBlank(body.carrier)) {
      carrier = str(body.carrier).trim();
      if (!carriers.includes(carrier)) errors.push('carrier is not a valid airline');
    }
    const codes = sectors.map((s) => s.code);
    if (!isBlank(body.fromSector)) {
      fromSector = str(body.fromSector).trim();
      if (!codes.includes(fromSector)) errors.push('fromSector is not one of your sectors');
    }
    // ddlFrom/ddlTo_OnSelectedIndexChanged keep From and To on the same sector.
    toSector = isBlank(body.toSector) ? fromSector : str(body.toSector).trim();
    if (toSector !== NOT_SELECTED && !codes.includes(toSector)) errors.push('toSector is not one of your sectors');
  }

  const contactNo = str(body.contactNo).trim();
  if (contactNo && !/^\d+$/.test(contactNo)) errors.push('contactNo must contain digits only');
  else if (contactNo.length > CONTACT_MAX) errors.push(`contactNo must be at most ${CONTACT_MAX} digits`);

  const remarks = str(body.remarks).trim();
  if (remarks.length > REMARKS_MAX) errors.push(`remarks must be at most ${REMARKS_MAX} characters`);

  return {
    errors,
    out: { taskHandover, bookingRequired, familyTicket, ticketType, carrier, fromSector, toSector, contactNo, remarks },
  };
}

// Legacy number: EmpNo + yyMMdd of the application date. (Its "max + 1" branch
// looked for a prefix EmpNo+CompanyCode+Year+Month that this format never has,
// so it never matched.)
function applicationNo(userId, d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${userId}${p(d.getFullYear() % 100)}${p(d.getMonth() + 1)}${p(d.getDate())}`.toUpperCase().trim();
}

// ---- Handlers -------------------------------------------------------------

// GET /v1/ess/leave-application
exports.form = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const e = await loadEmployee(userId, companyCode);
    if (!e) return res.status(404).json({ success: false, message: 'Employee not found' });

    const [leaveTypes, carriers, sectors, approvers, active] = await Promise.all([
      loadLeaveTypes(companyCode),
      loadCarriers(),
      loadSectors(userId, companyCode),
      loadApprovers(e.CST_CODE, companyCode),
      query(`SELECT ${ACTIVE_COLUMNS} FROM LEAVEMAST WHERE ${ACTIVE_WHERE} ORDER BY LVEAPP_NO`, { userId, companyCode }),
    ]);

    const current = active.rows[0] || null;
    const blocking = active.rows.find(blocksNewApplication);
    const returned = lastLeaveReturn(e);

    res.json({
      success: true,
      message: blocking ? alreadyEnteredMessage(blocking) : null,
      data: {
        employee: {
          empNo: str(e.EMP_NO),
          name: str(e.EMP_NAME),
          division: { code: str(e.CST_CODE), name: str(e.DIVISION_NAME) },
          dateOfJoining: ymd(e.DOJ),
          lastLeaveReturnDate: ymd(returned),
          leaveDays: num(e.LV_DAYS),
          workDays: num(e.WRK_DAYS),
          previousBalance: num(e.PRE_BAL),
          ticketEligible: str(e.TKT_FLAG) === 'Yes',
        },
        // TestPro: balance as of today, shown when a leave type is selected.
        balancePreview: returned ? balances(e, today()) : null,
        canSubmit: !blocking,
        activeApplication: current ? toApplication(current) : null,
        leaveTypes,
        carriers,
        sectors,
        approvers,
        options: {
          bookingRequired: YES_NO,
          familyTicket: YES_NO,
          ticketType: TICKET_TYPES,
          ticketEncashment: YES_NO,
          taskHandover: TASK_OPTIONS,
          clearance: YES_NO,
        },
        defaults: { bookingRequired: 'No', familyTicket: 'No', ticketEncashment: 'No', taskHandover: null },
        limits: { contactNoMaxLength: CONTACT_MAX, remarksMaxLength: REMARKS_MAX, requiredLeaveMax: REQUIRED_LEAVE_MAX },
        statusStages: STAGES,
      },
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/leave-application/calculate
// { leaveTypeCode, leaveStartDate, requiredLeave? | leaveEndDate?, lastDayWorkDate?,
//   departureDate?, firstDayLeaveDate?, lastDayLeaveDate?, ticketEncashment? }
exports.calculate = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const e = await loadEmployee(userId, companyCode);
    if (!e) return res.status(404).json({ success: false, message: 'Employee not found' });

    const leaveTypes = await loadLeaveTypes(companyCode);
    const { errors, result } = await calculate(req.body || {}, e, leaveTypes, companyCode);
    if (errors.length) return badRequest(res, errors.join('; '), errors);
    res.json({ success: true, data: publicResult(result) });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/leave-application
// calculate fields + { taskHandover, contactNo?, remarks?, bookingRequired?, carrier?,
//   fromSector?, toSector?, familyTicket?, ticketType?, ticketEncashment? }
exports.submit = async (req, res, next) => {
  try {
    const body = req.body || {};
    const { userId, userName, companyCode } = req.user;
    const e = await loadEmployee(userId, companyCode);
    if (!e) return res.status(404).json({ success: false, message: 'Employee not found' });

    const [leaveTypes, carriers, sectors] = await Promise.all([
      loadLeaveTypes(companyCode),
      loadCarriers(),
      loadSectors(userId, companyCode),
    ]);
    const calc = await calculate(body, e, leaveTypes, companyCode);
    const fields = readSubmitFields(body, carriers, sectors);
    const errors = [...calc.errors, ...fields.errors];
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const c = calc.result;
    const f = fields.out;
    const divisionCode = str(e.CST_CODE);
    const approvers = await loadApprovers(divisionCode, companyCode);
    const appDate = today();
    const appNo = applicationNo(userId, appDate);

    const outcome = await withTransaction(async (tx) => {
      // Serialises submits of the same employee.
      await tx(
        `SELECT EMP_NO FROM EMPLOYEE WHERE EMP_NO = :userId AND COMP_CD = :companyCode AND RETIRED = 'No' FOR UPDATE`,
        { userId, companyCode }
      );
      const active = await tx(
        `SELECT LVEAPP_NO, STATUS FROM LEAVEMAST WHERE ${ACTIVE_WHERE} ORDER BY LVEAPP_NO`,
        { userId, companyCode }
      );
      // Legacy deleted an active application with the same number before inserting
      // ("if he want to do any modification"): only a same-day Pending one may be replaced.
      let replaced = false;
      for (const r of active.rows.filter(blocksNewApplication)) {
        if (str(r.LVEAPP_NO) === appNo && str(r.STATUS) === 'Pending') replaced = true;
        else return { conflict: alreadyEnteredMessage(r) };
      }
      if (replaced) {
        await tx(
          `DELETE FROM LEAVEMAST
            WHERE LVEAPP_NO = :appNo AND ${ACTIVE_WHERE} AND STATUS = 'Pending'`,
          { appNo, userId, companyCode }
        );
      } else {
        const taken = await tx(`SELECT COUNT(*) AS N FROM LEAVEMAST WHERE LVEAPP_NO = :appNo`, { appNo });
        if (num(taken.rows[0]?.N) > 0) {
          return { conflict: `Leave Application : ${appNo} Already Exists For Today` };
        }
      }

      const a = Object.fromEntries(
        approvers.flatMap((x) => [[`appr${x.level}`, x.empNo || null], [`status${x.level}`, x.status || null]])
      );
      await tx(
        `INSERT INTO LEAVEMAST
           (LVEAPP_NO, LVE_DT, EMP_NO, DIVN, PAY_STAT, CON_PHONE, LVE_TYPE, NO_DYS, PRV_BAL, WRK_DYS,
            ERD_LVE, GRT_LVE, PRS_BAL, STRT_DT, END_DT, LSTDY_WRK, LVEFRST_DY, LVELAST_DY, DEP_DY,
            LEAVE_REMARKS, FLGT_BOOK, FLGT_NO, FLGT_FRM, FLGT_TO, FAMTKT_BOOK, LAST_LEAVE, BKTYPE,
            ATT_REMARKS, ACCU_LEAVE_DAYS, TASK_HAND, TRN_TYPE,
            APPR1, STATUS1, SIGNDT1, APPR2, STATUS2, SIGNDT2, APPR3, STATUS3, SIGNDT3,
            APPR4, STATUS4, SIGNDT4, APPR5, STATUS5, SIGNDT5,
            LVE_ACT, APP_STAT, LEAVE_STATUS, STATUS, LEAVE_CODE, LEAVE_ENCASH, UCODE, UDATE, COMP_CD)
         VALUES
           (:appNo, :appDate, :userId, :divn, 'Unpaid', :contactNo, :leaveType, :noDays, :prvBal, :wrkDays,
            :erdLve, :grtLve, :prsBal, :strtDt, :endDt, :lstdyWrk, :lvefrstDy, :lvelastDy, :depDy,
            :remarks, :flgtBook, :flgtNo, :flgtFrm, :flgtTo, :famtkt, :lastLeave, :bktype,
            :attRemarks, :accuDays, :taskHand, 'Leave',
            :appr1, :status1, NULL, :appr2, :status2, NULL, :appr3, :status3, NULL,
            :appr4, :status4, NULL, :appr5, :status5, NULL,
            'Y', 'No', 'Y', 'Pending', :leaveCode, :leaveEncash, :ucode, SYSDATE, :companyCode)`,
        {
          appNo,
          appDate,
          userId,
          divn: divisionCode,
          contactNo: f.contactNo || null,
          leaveType: c.leaveType,
          noDays: c.requiredLeave,
          prvBal: c.previousBalance,
          wrkDays: c.daysWorked,
          erdLve: c.earnedLeave,
          grtLve: c.approvedLeave,
          prsBal: c.newBalance,
          strtDt: c._dates.start,
          endDt: c._dates.end,
          lstdyWrk: c._dates.lastDayWork,
          lvefrstDy: c._dates.firstDay,
          lvelastDy: c._dates.lastDay,
          depDy: c._dates.departure,
          remarks: f.remarks || null,
          flgtBook: f.bookingRequired,
          flgtNo: f.carrier,
          flgtFrm: f.fromSector,
          flgtTo: f.toSector,
          famtkt: f.familyTicket,
          lastLeave: c._dates.lastDay, // legacy: LAST_LEAVE = Last Day Of Leave
          bktype: f.ticketType || null,
          attRemarks: c.leaveRemarks || null,
          accuDays: c.accumulatedLeaveDays,
          taskHand: f.taskHandover,
          ...a,
          leaveCode: c.leaveTypeCode,
          leaveEncash: c.ticketEncashment,
          ucode: userName || userId,
          companyCode,
        }
      );
      return { replaced };
    });

    if (outcome.conflict) return res.status(409).json({ success: false, message: outcome.conflict });

    const { rows } = await query(
      `SELECT ${ACTIVE_COLUMNS} FROM LEAVEMAST WHERE LVEAPP_NO = :appNo AND EMP_NO = :userId AND COMP_CD = :companyCode`,
      { appNo, userId, companyCode }
    );
    res.status(201).json({
      success: true,
      message: `Leave Application : ${appNo} Submitted Successfully`,
      data: {
        replacedPrevious: outcome.replaced,
        application: rows[0] ? toApplication(rows[0]) : { applicationNo: appNo, ...publicResult(c) },
        approvers,
      },
    });
  } catch (err) {
    if (err && err.errorNum === 1) {
      return res.status(409).json({ success: false, message: 'A Leave Application With This Number Already Exists' });
    }
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

function toListItem(r) {
  return {
    applicationNo: str(r.LVEAPP_NO),
    type: str(r.LVE_TYPE),
    applicationDate: ymd(r.LVE_DT),
    status: str(r.STATUS),
    leaveStartDate: ymd(r.STRT_DT),
    leaveEndDate: ymd(r.END_DT),
    requiredLeave: optNum(r.NO_DYS),
  };
}

// GET /v1/ess/leave-application/pending   (lnkLeavePending_Click)
exports.pending = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT LVEAPP_NO, LVE_TYPE, LVE_DT, STATUS, STRT_DT, END_DT, NO_DYS FROM LEAVEMAST
        WHERE STATUS = 'Pending' AND ${ACTIVE_WHERE}
        ORDER BY LVEAPP_NO`,
      { userId, companyCode }
    );
    res.json({ success: true, data: rows.map(toListItem) });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/leave-application/closed?year=   (lnkLeaveClosed_Click; default: current year)
exports.closed = async (req, res, next) => {
  try {
    const thisYear = new Date().getFullYear();
    const year = req.query.year === undefined || req.query.year === '' ? thisYear : Number(req.query.year);
    if (!Number.isInteger(year) || year < 2000 || year > thisYear + 1) {
      return badRequest(res, `year must be 2000-${thisYear + 1}`);
    }
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT LVEAPP_NO, LVE_TYPE, LVE_DT, STATUS, STRT_DT, END_DT, NO_DYS FROM LEAVEMAST
        WHERE STATUS = 'Closed' AND ${ACTIVE_WHERE}
          AND LVE_DT >= :fromDate AND LVE_DT < :toDate
        ORDER BY LVEAPP_NO`,
      { userId, companyCode, fromDate: new Date(year, 0, 1), toDate: new Date(year + 1, 0, 1) }
    );
    res.json({ success: true, data: { year, applications: rows.map(toListItem) } });
  } catch (err) {
    next(err);
  }
};

// Exposed for tests.
exports._internal = { parseDate, roundHalfEven, balances, applicationNo };
