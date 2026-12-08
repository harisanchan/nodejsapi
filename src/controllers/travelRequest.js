// Travel Request ("Request" box -> Travel Request), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                  -> API
//   imgTravelRequest_Click (defaults, phone, next no.),     -> GET  /v1/ess/travel-requests/options
//   radio lists (Budgeted/Booking/Class/Ticket/Advance,
//   traveller type), txtAdvanceAmount_TextChanged (decimals)
//   lnkTravelPending_Click / lnkTravelClosed_Click,         -> GET  /v1/ess/travel-requests?status=pending|closed|all
//   btnTravelRequestApplicationNoSearch_Click
//   txtTravelRequestApplicationNo_TextChanged +             -> GET  /v1/ess/travel-requests/:applicationNo
//   RetreivingGridViewTravelRequest + RowDataBound
//   btnTravelRequestEmployeeNoDetSearch_Click /             -> GET  /v1/ess/travel-requests/employees?q=
//   txtTravelRequestEmployeeNoDet_TextChanged
//   btnTravelRequestUpdate_Click + InsertEmployeeTravelling- -> POST /v1/ess/travel-requests
//   Details + grid Insert/Edit/Delete/Ok (client-side list)
//
// The legacy page never edits a saved request: loading one disables "Update",
// and "Update" always inserts a new request. So there is no PUT/DELETE here.
// Hotel, car, supplier and office columns are filled by the travel desk, not by
// ESS (the legacy insert writes them blank); they are returned read-only.
const { query, withTransaction } = require('../config/db');
const { str, num, ymd } = require('../utils/format');

const YES_NO = ['Yes', 'No'];
const CLASSES = ['Business', 'Economy', 'First'];
const TICKETS = ['Open', 'Closed'];
const TRAVELLER_TYPES = ['Employee', 'Other'];
const STATUSES = { pending: 'Pending', closed: 'Closed' };
const TEXT_MAX = 250; // legacy Remarks / Purpose Of Visit MaxLength
const PHONE_MAX = 30; // legacy txtTravelRequestNewPhoneNo MaxLength
const EMP_NO_MAX = 7; // legacy txtTravelRequestEmployeeNoDet MaxLength
const SECTORS = 4;
const HOTELS = 4;
const CARS = 4;
const TRAVEL_DOC_CODE = '09'; // DOCUMENTAPPROVAL code for travel requests
const ADVANCE_DOC_CODE = '15'; // DOCUMENTAPPROVAL code for travel advances

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}
const notFound = (res, message) => res.status(404).json({ success: false, message });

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

function today() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
}

// "Yes"/"No" (any case) or a boolean -> "Yes" | "No"; undefined when missing; null when invalid.
function yesNo(v) {
  if (v === undefined || v === null || v === '') return undefined;
  if (v === true) return 'Yes';
  if (v === false) return 'No';
  const s = str(v).trim().toLowerCase();
  return s === 'yes' ? 'Yes' : s === 'no' ? 'No' : null;
}

// Picks a value from a fixed list, case-insensitively.
function pick(list, v) {
  const s = str(v).trim().toLowerCase();
  return list.find((x) => x.toLowerCase() === s) || null;
}

// Legacy "No Of Days" = (To - From).Days + 1.
const daysInclusive = (from, to) => Math.round((to - from) / 86400000) + 1;

// ---- Number generation ----------------------------------------------------
// Port of DataAccessLayer.GeneratResumeCode(yy + MM, table, column):
// "<companyCode><yy><MM><0001>", then the highest number + 1.
const yymm = (d) => `${String(d.getFullYear()).slice(-2)}${String(d.getMonth() + 1).padStart(2, '0')}`;

async function nextNumber(run, table, column, companyCode, date) {
  const prefix = `${companyCode}${yymm(date)}`;
  // table/column are constants from this file, never client input.
  const { rows } = await run(
    `SELECT MAX(${column}) AS MAX_NO FROM ${table}
      WHERE ${column} LIKE :prefix ESCAPE '\\' AND LENGTH(${column}) = :len`,
    { prefix: `${prefix.replace(/[\\%_]/g, '\\$&')}%`, len: prefix.length + 4 }
  );
  const last = Number(str(rows[0] && rows[0].MAX_NO).slice(prefix.length)) || 0;
  return `${prefix}${String(last + 1).padStart(4, '0')}`;
}

// ---- Lookups --------------------------------------------------------------
async function loadEmployee(userId, companyCode) {
  const { rows } = await query(
    `SELECT e.EMP_NO, e.EMP_NAME, e.CST_CODE, e.DESG_CODE, e.PER_PHONE,
            (SELECT MAX(g.DESG_DESC) FROM DESG g   WHERE g.DESG_CODE = e.DESG_CODE AND g.COMP_CD = e.COMP_CD) AS DESG_DESC,
            (SELECT MAX(c.CCNAME)    FROM CSTCEN c WHERE c.CCCODE    = e.CST_CODE  AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME
       FROM EMPLOYEE e
      WHERE e.EMP_NO = :userId AND e.RETIRED = 'No' AND e.COMP_CD = :companyCode`,
    { userId, companyCode }
  );
  return rows[0] || null;
}

async function currencyDecimals(companyCode) {
  const { rows } = await query(`SELECT GCURR_CODE, GCURR_DEC FROM PARAMDET WHERE COMP_CD = :companyCode`, {
    companyCode,
  });
  const p = rows[0] || {};
  return {
    code: str(p.GCURR_CODE),
    decimals: p.GCURR_DEC === null || p.GCURR_DEC === undefined ? 3 : num(p.GCURR_DEC),
  };
}

async function approvers(run, docCode) {
  const { rows } = await run(
    `SELECT APPR1, APPR2, APPR3, APPR4, APPR5 FROM DOCUMENTAPPROVAL WHERE DOC_CODE = :docCode`,
    { docCode }
  );
  const r = rows[0];
  // Legacy: approver + "Pending" for each level when the row exists, else blanks.
  const out = {};
  for (let i = 1; i <= 5; i++) {
    out[`appr${i}`] = r ? str(r[`APPR${i}`]) : '';
    out[`status${i}`] = r ? 'Pending' : '';
  }
  return out;
}

// ---- Reads ----------------------------------------------------------------
const SECTOR_COLS = [];
for (let i = 1; i <= SECTORS; i++) SECTOR_COLS.push(`FROM${i}_SEC`, `TO${i}_SEC`, `DT${i}_SEC`, `FLIGHTNO${i}_SEC`);
const HOTEL_COLS = [];
for (let i = 1; i <= HOTELS; i++) {
  HOTEL_COLS.push(`HOTEL${i}`, `NO_DAYS${i}_HOTEL`, `FROM_DT${i}_HOTEL`, `TO_DT${i}_HOTEL`, `EMAIL${i}_HOTEL`, `CONTACT${i}_HOTEL`);
}
const CAR_COLS = [];
for (let i = 1; i <= CARS; i++) {
  CAR_COLS.push(`PLACE${i}`, `NO_DAYS${i}_CAR`, `FROM_DT${i}_CAR`, `TO_DT${i}_CAR`, `EMAIL${i}_CAR`, `CONTACT${i}_CAR`);
}
const APPROVAL_COLS = [];
for (let i = 1; i <= 5; i++) APPROVAL_COLS.push(`APPR${i}`, `STATUS${i}`, `SIGNDT${i}`);

const date = (v) => (v instanceof Date ? ymd(v) : null);
const numOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

function toSummary(r) {
  return { applicationNo: str(r.LVEAPP_NO), requestDate: date(r.LVE_DT), status: str(r.STATUS) };
}

async function findOne(applicationNo, userId, companyCode) {
  const { rows } = await query(
    `SELECT LVEAPP_NO, LVE_DT, EMP_NO, DIV_CODE, LOC_CODE, FROM_DT, TO_DT, DEPARTURE_DT, NO_DAYS, NEW_PHONE,
            BUDGETED, BOOKING, TICKET, CLASS, ${SECTOR_COLS.join(', ')},
            SUPP_CODE1, SUPP_CODE2, SUPP_CODE3, TRAVEL_ADV_OFFC, INS_DAYS_OFFC, FROM_DT_OFFC, TO_DT_OFFC,
            ${HOTEL_COLS.join(', ')}, ${CAR_COLS.join(', ')},
            REMARKS, PURPOSE_VISIT, ${APPROVAL_COLS.join(', ')}, STATUS, UCODE, UDATE
       FROM TRAVELREQ
      WHERE LVEAPP_NO = :applicationNo AND EMP_NO = :userId AND COMP_CD = :companyCode`,
    { applicationNo, userId, companyCode }
  );
  const r = rows[0];
  if (!r) return null;

  const [others, adv] = await Promise.all([
    // RetreivingGridViewTravelRequest + grvTravelRequest_RowDataBound (employee names).
    query(
      `SELECT t.PK, t.TRAVELEMP_NO, t.EMP_NAME, t.TYPE,
              (SELECT MAX(e.EMP_NAME) FROM EMPLOYEE e
                WHERE e.EMP_NO = t.TRAVELEMP_NO AND e.COMP_CD = t.COMP_CD) AS EMPLOYEE_NAME
         FROM TRAVELOTHERS t
        WHERE t.LVEAPP_NO = :applicationNo AND t.EMP_NO = :userId AND t.COMP_CD = :companyCode
        ORDER BY t.TRAVELEMP_NO, t.PK`,
      { applicationNo, userId, companyCode }
    ),
    query(
      `SELECT TRAVEL_ADV_NO, TRAVEL_ADV_DT, ADV_AMT, STATUS
         FROM TRAVELREQADV
        WHERE TRAVEL_REQ_NO = :applicationNo AND EMP_NO = :userId AND COMP_CD = :companyCode`,
      { applicationNo, userId, companyCode }
    ),
  ]);

  const sectors = [];
  for (let i = 1; i <= SECTORS; i++) {
    const s = {
      from: str(r[`FROM${i}_SEC`]),
      to: str(r[`TO${i}_SEC`]),
      date: date(r[`DT${i}_SEC`]),
      flightNo: str(r[`FLIGHTNO${i}_SEC`]),
    };
    if (s.from || s.to || s.date || s.flightNo) sectors.push({ sector: i, ...s });
  }
  const hotels = [];
  for (let i = 1; i <= HOTELS; i++) {
    const h = {
      hotel: str(r[`HOTEL${i}`]),
      noOfDays: numOrNull(r[`NO_DAYS${i}_HOTEL`]),
      fromDate: date(r[`FROM_DT${i}_HOTEL`]),
      toDate: date(r[`TO_DT${i}_HOTEL`]),
      email: str(r[`EMAIL${i}_HOTEL`]),
      contact: str(r[`CONTACT${i}_HOTEL`]),
    };
    if (h.hotel || h.fromDate || h.toDate || h.email || h.contact) hotels.push(h);
  }
  const cars = [];
  for (let i = 1; i <= CARS; i++) {
    const c = {
      place: str(r[`PLACE${i}`]),
      noOfDays: numOrNull(r[`NO_DAYS${i}_CAR`]),
      fromDate: date(r[`FROM_DT${i}_CAR`]),
      toDate: date(r[`TO_DT${i}_CAR`]),
      email: str(r[`EMAIL${i}_CAR`]),
      contact: str(r[`CONTACT${i}_CAR`]),
    };
    if (c.place || c.fromDate || c.toDate || c.email || c.contact) cars.push(c);
  }
  const approvals = [];
  for (let i = 1; i <= 5; i++) {
    if (str(r[`APPR${i}`])) {
      approvals.push({ level: i, approver: str(r[`APPR${i}`]), status: str(r[`STATUS${i}`]), signDate: date(r[`SIGNDT${i}`]) });
    }
  }
  const a = adv.rows[0];

  return {
    applicationNo: str(r.LVEAPP_NO),
    requestDate: date(r.LVE_DT),
    status: str(r.STATUS),
    divisionCode: str(r.DIV_CODE),
    locationCode: str(r.LOC_CODE),
    fromDate: date(r.FROM_DT),
    toDate: date(r.TO_DT),
    departureDate: date(r.DEPARTURE_DT),
    noOfDays: num(r.NO_DAYS),
    newPhone: str(r.NEW_PHONE),
    budgeted: str(r.BUDGETED),
    booking: str(r.BOOKING),
    ticket: str(r.TICKET),
    class: str(r.CLASS),
    sectors,
    remarks: str(r.REMARKS),
    purposeOfVisit: str(r.PURPOSE_VISIT),
    advance: a && str(a.TRAVEL_ADV_NO)
      ? {
          required: 'Yes',
          advanceNo: str(a.TRAVEL_ADV_NO),
          advanceDate: date(a.TRAVEL_ADV_DT),
          amount: num(a.ADV_AMT),
          status: str(a.STATUS),
        }
      : { required: 'No', advanceNo: null, advanceDate: null, amount: 0, status: null },
    travellers: others.rows.map((t) => {
      const type = str(t.TYPE);
      return {
        pk: str(t.PK),
        type,
        empNo: type === 'Employee' ? str(t.TRAVELEMP_NO) : null,
        name: type === 'Employee' ? str(t.EMPLOYEE_NAME) || str(t.EMP_NAME) : str(t.EMP_NAME),
      };
    }),
    // Filled in by the travel desk (read-only for ESS).
    travelDesk: {
      suppliers: [r.SUPP_CODE1, r.SUPP_CODE2, r.SUPP_CODE3].map(str).filter(Boolean),
      travelAdvanceOffice: str(r.TRAVEL_ADV_OFFC),
      insuranceDays: numOrNull(r.INS_DAYS_OFFC),
      officeFromDate: date(r.FROM_DT_OFFC),
      officeToDate: date(r.TO_DT_OFFC),
      hotels,
      cars,
    },
    approvals,
    updatedBy: str(r.UCODE),
    updatedOn: date(r.UDATE),
  };
}

// GET /v1/ess/travel-requests/options
exports.options = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const [e, currency] = await Promise.all([loadEmployee(userId, companyCode), currencyDecimals(companyCode)]);
    if (!e) return notFound(res, 'Employee not found');
    const now = today();
    // Preview only; the number is assigned again when the request is saved (as in legacy).
    const nextApplicationNo = await nextNumber(query, 'TRAVELREQ', 'LVEAPP_NO', companyCode, now);
    res.json({
      success: true,
      data: {
        requestDate: ymd(now),
        nextApplicationNo,
        employee: {
          empNo: str(e.EMP_NO),
          name: str(e.EMP_NAME),
          division: { code: str(e.CST_CODE), name: str(e.DIVISION_NAME) },
          designation: { code: str(e.DESG_CODE), name: str(e.DESG_DESC) },
          phone: str(e.PER_PHONE),
        },
        choices: {
          budgeted: YES_NO,
          booking: YES_NO,
          advance: YES_NO,
          class: CLASSES,
          ticket: TICKETS,
          travellerType: TRAVELLER_TYPES,
        },
        defaults: { budgeted: 'No', booking: 'No', advance: 'No', class: 'Economy', ticket: 'Open', advanceAmount: 0 },
        currency,
        limits: {
          remarksMaxLength: TEXT_MAX,
          purposeOfVisitMaxLength: TEXT_MAX,
          newPhoneMaxLength: PHONE_MAX,
          maxSectors: SECTORS,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/travel-requests?status=pending|closed|all
// pending = lnkTravelPending_Click; closed = lnkTravelClosed_Click (current year only).
exports.list = async (req, res, next) => {
  try {
    const key = str(req.query.status || 'pending').trim().toLowerCase();
    if (key !== 'all' && !STATUSES[key]) {
      return badRequest(res, 'status must be pending, closed or all', ['status must be pending, closed or all']);
    }
    const { userId, companyCode } = req.user;
    const binds = { userId, companyCode };
    let filter = '';
    if (key === 'pending') {
      filter = 'AND STATUS = :status';
      binds.status = STATUSES.pending;
    } else if (key === 'closed') {
      filter = 'AND STATUS = :status AND EXTRACT(YEAR FROM LVE_DT) = :year';
      binds.status = STATUSES.closed;
      binds.year = new Date().getFullYear();
    }
    const { rows } = await query(
      `SELECT LVEAPP_NO, LVE_DT, STATUS FROM TRAVELREQ
        WHERE EMP_NO = :userId AND COMP_CD = :companyCode ${filter}
        ORDER BY LVEAPP_NO DESC`,
      binds
    );
    res.json({ success: true, data: rows.map(toSummary) });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/travel-requests/:applicationNo  (own requests only)
exports.get = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const data = await findOne(str(req.params.applicationNo).trim().toUpperCase(), userId, companyCode);
    if (!data) return notFound(res, 'Travel request not found');
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/travel-requests/employees?q=  (travelling-employee picker; excludes self)
exports.employees = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const q = str(req.query.q).trim().toUpperCase();
    const { rows } = await query(
      `SELECT * FROM (
         SELECT EMP_NO, EMP_NAME FROM EMPLOYEE
          WHERE RETIRED = 'No' AND EMP_NO <> :userId AND COMP_CD = :companyCode
            AND (:q IS NULL OR UPPER(EMP_NO) LIKE :pat ESCAPE '\\' OR UPPER(EMP_NAME) LIKE :pat ESCAPE '\\')
          ORDER BY EMP_NO)
        WHERE ROWNUM <= 200`,
      { userId, companyCode, q: q || null, pat: `%${q.replace(/[\\%_]/g, '\\$&')}%` }
    );
    res.json({ success: true, data: rows.map((r) => ({ empNo: str(r.EMP_NO), name: str(r.EMP_NAME) })) });
  } catch (err) {
    next(err);
  }
};

// ---- Create ---------------------------------------------------------------
function readSectors(body, booking, departure, errors) {
  // Booking = "No": legacy clears and disables all sectors.
  if (booking !== 'Yes') return [];
  const list = body.sectors === undefined || body.sectors === null ? [] : body.sectors;
  if (!Array.isArray(list)) {
    errors.push('sectors must be an array');
    return [];
  }
  if (list.length > SECTORS) errors.push(`At most ${SECTORS} sectors are allowed`);
  const out = [];
  for (let i = 0; i < SECTORS; i++) {
    const s = list[i] || {};
    const raw = str(s.date).trim();
    const d = raw ? parseDate(raw) : null;
    if (raw && !d) errors.push(`Sector ${i + 1} date is invalid (YYYY-MM-DD or dd/MM/yyyy)`);
    out.push({ from: str(s.from).trim(), to: str(s.to).trim(), date: d, flightNo: str(s.flightNo).trim() });
  }
  // Legacy copies the departure date into sector 1 when booking is "Yes".
  if (!out[0].date && departure) out[0].date = departure;
  return out;
}

async function readTravellers(body, userId, companyCode, errors) {
  const list = body.travellers === undefined || body.travellers === null ? [] : body.travellers;
  if (!Array.isArray(list)) {
    errors.push('travellers must be an array');
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const t of list) {
    const type = pick(TRAVELLER_TYPES, t && t.type);
    if (!type) {
      errors.push('Traveller type must be Employee or Other');
      continue;
    }
    if (type === 'Other') {
      const name = str(t.name).trim();
      if (!name) errors.push('Selected As Other,Enter Employee Name');
      else out.push({ type, empNo: '0', name });
      continue;
    }
    const empNo = str(t.empNo).trim().toUpperCase();
    if (!empNo || empNo.length > EMP_NO_MAX) {
      errors.push(`Invalid Employee No${empNo ? ` '${empNo}'` : ''}`);
      continue;
    }
    if (seen.has(empNo)) {
      errors.push(`Employee Code :'${empNo}' Already Selected,Cannot Add Record`);
      continue;
    }
    seen.add(empNo);
    // txtTravelRequestEmployeeNoDet_TextChanged
    const { rows } = await query(
      `SELECT EMP_NAME FROM EMPLOYEE
        WHERE EMP_NO = :empNo AND EMP_NO <> :userId AND RETIRED = 'No' AND COMP_CD = :companyCode`,
      { empNo, userId, companyCode }
    );
    if (!rows.length) errors.push(`Invalid Employee No '${empNo}'`);
    // Legacy stores a blank name for "Employee" rows (looked up when shown).
    else out.push({ type, empNo, name: '' });
  }
  return out;
}

// POST /v1/ess/travel-requests
// { fromDate, toDate, departureDate, newPhone?, budgeted?, booking?, class?, ticket?,
//   remarks?, purposeOfVisit?, sectors?: [{ from, to, date, flightNo }] (booking "Yes"),
//   advance?: "Yes"|"No", advanceAmount?, travellers?: [{ type: "Employee", empNo } | { type: "Other", name }] }
exports.create = async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = [];
    const { userId, userName, companyCode } = req.user;

    const from = parseDate(body.fromDate);
    const to = parseDate(body.toDate);
    const departure = parseDate(body.departureDate);
    if (!from) errors.push('From Date is required (YYYY-MM-DD or dd/MM/yyyy)');
    if (!to) errors.push('To Date is required (YYYY-MM-DD or dd/MM/yyyy)');
    if (!departure) errors.push('Departure Date is required (YYYY-MM-DD or dd/MM/yyyy)');
    if (from && to && to < from) errors.push('Leave End Cannot Be Less Than Leave Start Date');
    if (from && departure && departure < from) errors.push('Departure Date Cannot Be Less Than Leave Start Date');
    if (to && departure && departure > to) errors.push('Departure Date Cannot Be Greater Than Leave End Date');

    const choice = (name, list, fallback) => {
      if (body[name] === undefined || body[name] === null || body[name] === '') return fallback;
      const v = pick(list, body[name]);
      if (!v) errors.push(`${name} must be one of ${list.join(', ')}`);
      return v;
    };
    const budgeted = choice('budgeted', YES_NO, 'No');
    const booking = choice('booking', YES_NO, 'No');
    const travelClass = choice('class', CLASSES, 'Economy');
    const ticket = choice('ticket', TICKETS, 'Open');

    let advance = yesNo(body.advance);
    if (advance === null) errors.push('advance must be Yes or No');
    advance = advance || 'No';

    const remarks = str(body.remarks).trim();
    const purpose = str(body.purposeOfVisit).trim();
    if (remarks.length > TEXT_MAX) errors.push(`Remarks must be at most ${TEXT_MAX} characters`);
    if (purpose.length > TEXT_MAX) errors.push(`Purpose Of Visit must be at most ${TEXT_MAX} characters`);

    let newPhone = str(body.newPhone).trim();
    if (newPhone && !/^\d+$/.test(newPhone)) errors.push('New Phone must contain digits only');
    else if (newPhone.length > PHONE_MAX) errors.push(`New Phone must be at most ${PHONE_MAX} digits`);

    const sectors = readSectors(body, booking, departure, errors);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const [e, currency] = await Promise.all([loadEmployee(userId, companyCode), currencyDecimals(companyCode)]);
    if (!e) return notFound(res, 'Employee not found');

    // New phone blank or 0 -> current phone (legacy).
    if (!newPhone || Number(newPhone) === 0) newPhone = str(e.PER_PHONE);
    if (!newPhone) errors.push('New Phone Is Required');

    let advanceAmount = 0;
    if (advance === 'Yes') {
      const raw = body.advanceAmount;
      const n = raw === undefined || raw === null || raw === '' ? 0 : Number(raw);
      if (!Number.isFinite(n) || n < 0) errors.push('Advance amount must be a positive number');
      else if (n === 0) errors.push('Enter Travel Advance Amount,Selected As Yes');
      // FormatParamDecimals: rounded to the company currency decimals.
      else advanceAmount = Number(n.toFixed(currency.decimals));
    }

    const travellers = await readTravellers(body, userId, companyCode, errors);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const requestDate = today();
    const noOfDays = daysInclusive(from, to);
    const divCode = str(e.CST_CODE);

    const result = await withTransaction(async (tx) => {
      // Serialise number generation (legacy MAX()+1 is race-prone).
      await tx('LOCK TABLE TRAVELREQ IN EXCLUSIVE MODE');
      const applicationNo = await nextNumber(tx, 'TRAVELREQ', 'LVEAPP_NO', companyCode, requestDate);
      const appr = await approvers(tx, TRAVEL_DOC_CODE);

      const sectorBinds = {};
      for (let i = 0; i < SECTORS; i++) {
        const s = sectors[i] || {};
        sectorBinds[`from${i + 1}`] = s.from || null;
        sectorBinds[`to${i + 1}`] = s.to || null;
        sectorBinds[`dt${i + 1}`] = s.date || null;
        sectorBinds[`fl${i + 1}`] = s.flightNo || null;
      }
      const sectorCols = [];
      const sectorVals = [];
      for (let i = 1; i <= SECTORS; i++) {
        sectorCols.push(`FROM${i}_SEC, TO${i}_SEC, DT${i}_SEC, FLIGHTNO${i}_SEC`);
        sectorVals.push(`:from${i}, :to${i}, :dt${i}, :fl${i}`);
      }

      await tx(
        `INSERT INTO TRAVELREQ
                (LVEAPP_NO, LVE_DT, EMP_NO, DIV_CODE, LOC_CODE, FROM_DT, TO_DT, DEPARTURE_DT, NO_DAYS, NEW_PHONE,
                 BUDGETED, BOOKING, TICKET, CLASS, ${sectorCols.join(', ')},
                 REMARKS, PURPOSE_VISIT,
                 APPR1, STATUS1, APPR2, STATUS2, APPR3, STATUS3, APPR4, STATUS4, APPR5, STATUS5,
                 STATUS, COMP_CD, UCODE, UDATE)
         VALUES (:applicationNo, :requestDate, :userId, :divCode, :divCode, :fromDate, :toDate, :departureDate, :noOfDays, :newPhone,
                 :budgeted, :booking, :ticket, :travelClass, ${sectorVals.join(', ')},
                 :remarks, :purpose,
                 :appr1, :status1, :appr2, :status2, :appr3, :status3, :appr4, :status4, :appr5, :status5,
                 'Pending', :companyCode, :ucode, SYSDATE)`,
        {
          applicationNo,
          requestDate,
          userId,
          divCode,
          fromDate: from,
          toDate: to,
          departureDate: departure,
          noOfDays,
          newPhone,
          budgeted,
          booking,
          ticket,
          travelClass,
          ...sectorBinds,
          remarks: remarks || null,
          purpose: purpose || null,
          ...appr,
          companyCode,
          ucode: userName || userId,
        }
      );

      // InsertEmployeeTravellingDetails: PK = applicationNo + userId + running count.
      let count = 0;
      for (const t of travellers) {
        count += 1;
        await tx(
          `INSERT INTO TRAVELOTHERS (PK, LVEAPP_NO, LVE_DT, EMP_NO, TRAVELEMP_NO, EMP_NAME, TYPE, COMP_CD, UCODE, UDATE)
           VALUES (:pk, :applicationNo, :requestDate, :userId, :travelEmpNo, :empName, :type, :companyCode, :ucode, SYSDATE)`,
          {
            pk: `${applicationNo}${userId}${count}`,
            applicationNo,
            requestDate,
            userId,
            travelEmpNo: t.empNo,
            empName: t.name || null,
            type: t.type,
            companyCode,
            ucode: userName || userId,
          }
        );
      }

      let advanceNo = null;
      if (advance === 'Yes') {
        await tx('LOCK TABLE TRAVELREQADV IN EXCLUSIVE MODE');
        advanceNo = await nextNumber(tx, 'TRAVELREQADV', 'TRAVEL_ADV_NO', companyCode, requestDate);
        const advAppr = await approvers(tx, ADVANCE_DOC_CODE);
        await tx(
          `INSERT INTO TRAVELREQADV
                  (TRAVEL_ADV_NO, TRAVEL_ADV_DT, TRAVEL_REQ_NO, TRAVEL_RQ_DT, EMP_NO, DESG_CODE, ADV_AMT, REASON, STATUS,
                   APPR1, STATUS1, APPR2, STATUS2, APPR3, STATUS3, APPR4, STATUS4, APPR5, STATUS5,
                   COMP_CD, UCODE, UDATE)
           VALUES (:advanceNo, :advanceDate, :applicationNo, :requestDate, :userId, :desgCode, :amount, :reason, 'Pending',
                   :appr1, :status1, :appr2, :status2, :appr3, :status3, :appr4, :status4, :appr5, :status5,
                   :companyCode, :ucode, SYSDATE)`,
          {
            advanceNo,
            advanceDate: requestDate,
            applicationNo,
            requestDate,
            userId,
            desgCode: str(e.DESG_CODE),
            amount: advanceAmount,
            reason: remarks || null,
            ...advAppr,
            companyCode,
            ucode: userName || userId,
          }
        );
      }
      return { applicationNo, advanceNo };
    });

    const data = await findOne(result.applicationNo, userId, companyCode);
    res.status(201).json({ success: true, message: 'Record Updated Successfully', data });
  } catch (err) {
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    if (err && err.errorNum === 1) return res.status(409).json({ success: false, message: 'Please try again (number already in use)' });
    next(err);
  }
};
