// Attendance History, ported from NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                             -> API
//   Month & Year Selection (ddlFromMonth/Year,        -> GET /v1/ess/attendance-history/filters
//   ddlToMonth/Year: years 2017 .. next year)
//   "Consolidated" button -> DatatransferCons()       -> GET /v1/ess/attendance-history?type=consolidated
//     (MATTEND: one summary row per month)
//   "Detail" button -> DatatransferNew()              -> GET /v1/ess/attendance-history?type=detail
//     (EMPATTVW: one row per day, grouped by month)
//
// The legacy page wrote rows into TMPMASREP and opened a Crystal Report; the
// API returns the same data as JSON and writes nothing.
// Query params: fromMonth, fromYear, toMonth, toYear (default: current month), type.
const { query } = require('../config/db');
const { str, num, ymd } = require('../utils/format');
const { monthName, periodOptions, readPeriod } = require('../utils/period');

const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

// TIME_IN / TIME_OUT may be stored as text or as a DATE.
function time(v) {
  if (v instanceof Date) {
    return `${String(v.getHours()).padStart(2, '0')}:${String(v.getMinutes()).padStart(2, '0')}`;
  }
  return str(v).trim() || null;
}

function badRequest(res, message) {
  return res.status(400).json({ success: false, message });
}

// GET /v1/ess/attendance-history/filters
exports.filters = (req, res) => {
  const opts = periodOptions();
  res.json({
    success: true,
    data: {
      months: opts.months,
      years: opts.years,
      reportTypes: [
        { value: 'consolidated', name: 'Consolidated' },
        { value: 'detail', name: 'Detail' },
      ],
      defaults: { ...opts.defaults, type: 'consolidated' },
    },
  });
};

// Legacy DatatransferCons(): MATTEND summary per month.
async function consolidated(userId, companyCode, p) {
  const { rows } = await query(
    `SELECT m.YRMON, m.YR, m.MNTH, m.EMPDIV, m.EMPLOC, m.DEPT_CODE, m.EMPDESG,
            m.PRESENT, m.ABSENT, m.REST_DAYS, m.THU_OFF, m.ANN_LVE, m.UNPD_LVE, m.PL_LVE,
            m.SK_LVE, m.SK_IN_CMP, m.SK_IN_HOS, m.SHIFTSICK, m.SHIFTABSENT,
            m.EID_HOL, m.NAT_HOL, m.EXT_DAY, m.BASE_CRSE, m.EXAM, m.TRAVELDAY,
            m.MAT, m.IDDAH, m.MARR, m.EMER, m.ADJLV, m.DEATHLV, m.PVRDAYS,
            m.L1, m.L2, m.L5, m.L7, m.S1, m.S2, m.S5, m.S7,
            m.OT_125, m.OT_200, m.REMARKS,
            (SELECT MAX(d.DESG_DESC) FROM DESG d
              WHERE d.DESG_CODE = m.EMPDESG AND d.COMP_CD = :companyCode) AS DESG_DESC,
            (SELECT MAX(l.LOC_DESC) FROM LOCMAST l
              WHERE l.LOC_CODE = m.EMPLOC AND l.COMP_CD = :companyCode) AS LOC_DESC,
            (SELECT MAX(dp.DEPT_NAME) FROM DEPTMAST dp
              WHERE dp.DEPT_CODE = m.DEPT_CODE AND dp.COMP_CD = :companyCode) AS DEPT_NAME
       FROM MATTEND m
      WHERE m.EMPNO = :userId
        AND m.YRMON BETWEEN :fromYrmon AND :toYrmon
      ORDER BY m.YRMON`,
    { userId, companyCode, fromYrmon: p.fromYrmon, toYrmon: p.toYrmon }
  );

  return rows.map((r) => {
    const year = num(r.YR);
    const month = num(r.MNTH);
    return {
      yrmon: str(r.YRMON),
      year,
      month,
      monthName: monthName(month),
      division: str(r.EMPDIV),
      location: { code: str(r.EMPLOC), name: str(r.LOC_DESC) },
      department: { code: str(r.DEPT_CODE), name: str(r.DEPT_NAME) },
      designation: { code: str(r.EMPDESG), name: str(r.DESG_DESC) },
      present: num(r.PRESENT),
      absent: num(r.ABSENT),
      restDays: num(r.REST_DAYS),
      thursdayOff: num(r.THU_OFF),
      annualLeave: num(r.ANN_LVE),
      unpaidLeave: num(r.UNPD_LVE),
      plLeave: num(r.PL_LVE),
      sickLeave: num(r.SK_LVE),
      sickInCamp: num(r.SK_IN_CMP),
      sickInHospital: num(r.SK_IN_HOS),
      shiftSick: num(r.SHIFTSICK),
      shiftAbsent: num(r.SHIFTABSENT),
      eidHoliday: num(r.EID_HOL),
      nationalHoliday: num(r.NAT_HOL),
      extraDays: num(r.EXT_DAY),
      baseCourse: num(r.BASE_CRSE),
      exam: num(r.EXAM),
      travelDays: num(r.TRAVELDAY),
      maternityLeave: num(r.MAT),
      iddahLeave: num(r.IDDAH),
      marriageLeave: num(r.MARR),
      emergencyLeave: num(r.EMER),
      adjustmentLeave: num(r.ADJLV),
      deathLeave: num(r.DEATHLV),
      pvrDays: num(r.PVRDAYS),
      // Columns the legacy report prints under their raw names.
      l1: num(r.L1), l2: num(r.L2), l5: num(r.L5), l7: num(r.L7),
      s1: num(r.S1), s2: num(r.S2), s5: num(r.S5), s7: num(r.S7),
      ot125: num(r.OT_125),
      ot200: num(r.OT_200),
      remarks: str(r.REMARKS),
    };
  });
}

// Legacy DatatransferNew(): EMPATTVW day rows, grouped by month.
async function detail(userId, companyCode, p) {
  const { rows } = await query(
    `SELECT v.YRMON, v.YEAR, v.MTH, v.ATT_DATE, v.ATTCODE, v.TIME_IN, v.TIME_OUT,
            v.DIV_CODE, v.DEPT_CODE, v.LOC_CODE,
            v.ORIGINAL_LOCCODE, v.ORIGINAL_SHIFTCODE, v.DESG_CODE,
            (SELECT MAX(a.ABBR) FROM ATTCODE a
              WHERE a.ATTCODE = v.ATTCODE AND a.COMP_CD = :companyCode AND a.STATUS = 'Active') AS ATT_ABBR,
            (SELECT MAX(a.ATTDESC) FROM ATTCODE a
              WHERE a.ATTCODE = v.ATTCODE AND a.COMP_CD = :companyCode AND a.STATUS = 'Active') AS ATT_DESC,
            (SELECT MAX(l.LOC_DESC) FROM LOCMAST l
              WHERE l.LOC_CODE = v.ORIGINAL_LOCCODE AND l.COMP_CD = :companyCode) AS LOC_DESC,
            (SELECT MAX(d.DESG_DESC) FROM DESG d
              WHERE d.DESG_CODE = v.DESG_CODE AND d.COMP_CD = :companyCode) AS DESG_DESC,
            (SELECT MAX(dp.DEPT_NAME) FROM DEPTMAST dp
              WHERE dp.DEPT_CODE = v.DEPT_CODE AND dp.COMP_CD = :companyCode) AS DEPT_NAME
       FROM EMPATTVW v
      WHERE v.EMP_CODE = :userId
        AND v.YRMON BETWEEN :fromYrmon AND :toYrmon
      ORDER BY v.YRMON, v.ATT_DATE`,
    { userId, companyCode, fromYrmon: p.fromYrmon, toYrmon: p.toYrmon }
  );

  const months = new Map();
  for (const r of rows) {
    const key = str(r.YRMON);
    let m = months.get(key);
    if (!m) {
      // Month header values come from the month's first row, as in the legacy code.
      const year = num(r.YEAR);
      const month = num(r.MTH);
      m = {
        yrmon: key,
        year,
        month,
        monthName: monthName(month),
        shiftCode: str(r.ORIGINAL_SHIFTCODE),
        location: { code: str(r.ORIGINAL_LOCCODE), name: str(r.LOC_DESC) },
        division: str(r.DIV_CODE),
        department: { code: str(r.DEPT_CODE), name: str(r.DEPT_NAME) },
        designation: { code: str(r.DESG_CODE), name: str(r.DESG_DESC) },
        presentDays: 0,
        days: [],
      };
      months.set(key, m);
    }
    const attCode = str(r.ATTCODE).trim();
    // Legacy counted attendance code "1" as a present day.
    if (attCode === '1') m.presentDays += 1;
    const date = r.ATT_DATE instanceof Date ? r.ATT_DATE : null;
    m.days.push({
      date: ymd(date),
      day: date ? date.getDate() : null,
      dayName: date ? DAY_NAMES[date.getDay()] : '',
      attCode,
      abbr: attCode ? str(r.ATT_ABBR) : '',
      description: attCode ? str(r.ATT_DESC) : '',
      timeIn: time(r.TIME_IN),
      timeOut: time(r.TIME_OUT),
      divisionCode: str(r.DIV_CODE),
      departmentCode: str(r.DEPT_CODE),
      locationCode: str(r.LOC_CODE),
    });
  }
  return [...months.values()];
}

// GET /v1/ess/attendance-history?fromMonth=&fromYear=&toMonth=&toYear=&type=consolidated|detail
exports.history = async (req, res, next) => {
  try {
    const type = str(req.query.type || 'consolidated').toLowerCase();
    if (type !== 'consolidated' && type !== 'detail') {
      return badRequest(res, "type must be 'consolidated' or 'detail'");
    }
    const p = readPeriod(req.query);
    if (p.error) return badRequest(res, p.error);

    const { userId, companyCode } = req.user;
    const records =
      type === 'consolidated' ? await consolidated(userId, companyCode, p) : await detail(userId, companyCode, p);

    res.json({
      success: true,
      message: records.length ? null : 'Selected Criteria Fails To Collect Any Matching Records',
      data: {
        type,
        title:
          type === 'consolidated'
            ? `Employee Wise Attendance Summary (Consolidated) From ${p.label}`
            : `Employee Wise Attendance History (Detail) From ${p.label}`,
        filters: {
          fromMonth: p.fromMonth,
          fromYear: p.fromYear,
          toMonth: p.toMonth,
          toYear: p.toYear,
        },
        months: records,
      },
    });
  } catch (err) {
    next(err);
  }
};
