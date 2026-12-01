// Pay History (Paysheet), ported from NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                              -> API
//   Month & Year Selection (ddlFromPayMonth/ddlPay-    -> GET /v1/ess/pay-history/filters
//   FromYear, ddlToPayMonth/ddlToPayYear)
//   "Paysheet" button -> DataTransferPaysheet()        -> GET /v1/ess/pay-history
//     (PAYD lines per month, bucketed into paysheet columns, with days / OT hours
//      from the previous month's MATTEND row)
//
// The legacy page wrote rows into TMPPAY and opened EmployeePaySheetEmpYrmon.rpt;
// the API returns the data as JSON and writes nothing.
// Query params: fromMonth, fromYear, toMonth, toYear (default: current month).
const { query } = require('../config/db');
const { str, num } = require('../utils/format');
const { monthName, periodOptions, readPeriod } = require('../utils/period');

// "YYYYMM" of the month before `ym`.
function prevYrmon(ym) {
  const y = Number(String(ym).slice(0, 4));
  const m = Number(String(ym).slice(4, 6));
  return m === 1 ? `${y - 1}12` : `${y}${String(m - 1).padStart(2, '0')}`;
}

const inList = (code, list) => list.includes(code);

// Legacy paysheet columns, checked in the same order as DataTransferPaysheet().
// edType is EDMASTER.ED_TYPE ('E' earning / 'D' deduction).
function bucketFor(code, edType) {
  if (inList(code, ['16', '26', '27'])) return 'basic';
  if (code === '28') return 'normalOt';
  if (code === '29') return 'holidayOt';
  if (inList(code, ['10', '11', '40', '41', '45'])) return 'housingAllowance';
  if (code === '73') return 'dateAllowance';
  if (inList(code, ['12', '44'])) return 'transportAllowance';
  if (code === '74') return 'shiftAllowance';
  if (inList(code, ['33', '34', '35'])) return 'desertAllowance';
  if (inList(code, ['75', '75A', '75B', '83'])) return 'hoAllowance';
  if (inList(code, ['48', '49'])) return 'thMonthBonus';
  if (code === '50') return 'wellBonus';
  if (inList(code, ['18', '19', '20', '30', '31', '32', '54']) || code.startsWith('98')) return 'otherAllowances';
  if (inList(code, ['03', '08', '17', '51'])) return 'monthlyBonus';
  if (code === '52') return 'socialSecurity';
  if (edType === 'D') return 'otherDeductions';
  if (edType === 'E') return 'otherAllowances';
  return null; // legacy ignored anything else
}

// Columns the legacy code *replaced* (=) instead of adding to (+=) per line.
const REPLACE = new Set(['dateAllowance', 'transportAllowance', 'shiftAllowance', 'desertAllowance', 'wellBonus']);

// GET /v1/ess/pay-history/filters
exports.filters = (req, res) => {
  res.json({ success: true, data: periodOptions() });
};

// GET /v1/ess/pay-history?fromMonth=&fromYear=&toMonth=&toYear=
exports.history = async (req, res, next) => {
  try {
    const p = readPeriod(req.query);
    if (p.error) return res.status(400).json({ success: false, message: p.error });

    const { userId, companyCode } = req.user;
    const binds = { userId, companyCode, fromYrmon: p.fromYrmon, toYrmon: p.toYrmon };

    const [emp, lines, attend, param] = await Promise.all([
      query(
        `SELECT e.EMP_NO, e.EMP_NAME, e.SSNO, e.DESG_CODE, e.CST_CODE,
                (SELECT MAX(g.DESG_DESC) FROM DESG g   WHERE g.DESG_CODE = e.DESG_CODE AND g.COMP_CD = e.COMP_CD) AS DESG_DESC,
                (SELECT MAX(c.CCNAME)    FROM CSTCEN c WHERE c.CCCODE    = e.CST_CODE  AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME
           FROM EMPLOYEE e
          WHERE e.EMP_NO = :userId AND e.COMP_CD = :companyCode`,
        { userId, companyCode }
      ),
      // Only payroll months that are not part of a final settlement (PAYH.SETT_NO is null).
      query(
        `SELECT d.YRMON, d.YR, d.MTH, d.DIV, d.ED_CD, d.ED_AMTRO, d.ED_CALCAMTRO, d.REMARKS,
                b.ED_DESC, b.ED_TYPE AS MASTER_TYPE,
                (SELECT MAX(c.CCNAME) FROM CSTCEN c WHERE c.CCCODE = d.DIV AND c.COMP_CD = :companyCode) AS DIV_NAME
           FROM PAYD d
           LEFT JOIN EDMASTER b ON b.ED_CODE = d.ED_CD AND b.COMP_CD = :companyCode
          WHERE d.EMPNO = :userId
            AND d.COMP_CD = :companyCode
            AND d.YRMON BETWEEN :fromYrmon AND :toYrmon
            AND EXISTS (SELECT 1 FROM PAYH h
                         WHERE h.EMPNO = d.EMPNO AND h.YRMON = d.YRMON AND h.SETT_NO IS NULL)
          ORDER BY d.YRMON, d.ED_CD`,
        binds
      ),
      // Pay for month M uses the attendance of month M-1.
      query(
        `SELECT YRMON, PAID_ENT, OT_125, OT_200
           FROM MATTEND
          WHERE EMPNO = :userId AND COMP_CD = :companyCode
            AND YRMON BETWEEN :fromYrmon AND :toYrmon`,
        { ...binds, fromYrmon: prevYrmon(p.fromYrmon), toYrmon: prevYrmon(p.toYrmon) }
      ),
      query(`SELECT GCURR_CODE, GCURR_DEC FROM PARAMDET WHERE COMP_CD = :companyCode`, { companyCode }),
    ]);
    if (!emp.rows.length) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }

    const pr = param.rows[0] || {};
    const dp = pr.GCURR_DEC === null || pr.GCURR_DEC === undefined ? 3 : num(pr.GCURR_DEC);
    const round = (v) => Math.round(num(v) * 10 ** dp) / 10 ** dp;

    const attendByYm = new Map(attend.rows.map((a) => [str(a.YRMON), a]));

    const months = new Map();
    for (const r of lines.rows) {
      const ym = str(r.YRMON);
      let m = months.get(ym);
      if (!m) {
        const a = attendByYm.get(prevYrmon(ym)) || {};
        m = {
          yrmon: ym,
          year: num(r.YR),
          month: num(r.MTH),
          division: { code: str(r.DIV), name: str(r.DIV_NAME) },
          basicDays: num(a.PAID_ENT),
          basicSalary: 0,
          calculatedSalary: 0,
          normalOt: { hours: num(a.OT_125), rate: 0, amount: 0 },
          holidayOt: { hours: num(a.OT_200), rate: 0, amount: 0 },
          housingAllowance: 0,
          dateAllowance: 0,
          transportAllowance: 0,
          shiftAllowance: 0,
          desertAllowance: 0,
          hoAllowance: 0,
          thMonthBonus: 0,
          wellBonus: 0,
          otherAllowances: 0,
          monthlyBonus: 0,
          socialSecurity: { basic: 0, deduction: 0 },
          otherDeductions: 0,
          lines: [],
        };
        months.set(ym, m);
      }

      const code = str(r.ED_CD).trim();
      const edType = str(r.MASTER_TYPE).trim();
      const amount = num(r.ED_CALCAMTRO);
      const base = num(r.ED_AMTRO);
      const bucket = bucketFor(code, edType);

      switch (bucket) {
        case 'basic':
          m.basicSalary = base;
          m.calculatedSalary = amount;
          break;
        case 'normalOt':
          m.normalOt.rate = base;
          m.normalOt.amount = amount;
          break;
        case 'holidayOt':
          m.holidayOt.rate = base;
          m.holidayOt.amount = amount;
          break;
        case 'socialSecurity':
          m.socialSecurity.basic = base;
          m.socialSecurity.deduction = amount;
          break;
        case null:
          break;
        default:
          m[bucket] = REPLACE.has(bucket) ? amount : m[bucket] + amount;
      }

      m.lines.push({
        code,
        description: str(r.ED_DESC),
        type:
          edType === 'D' || bucket === 'socialSecurity' ? 'Deduction' : edType === 'E' || bucket ? 'Earning' : '',
        // Paysheet column the line is counted in; null = not counted (legacy ignored it).
        column: bucket,
        baseAmount: round(base),
        amount: round(amount),
        remarks: str(r.REMARKS),
      });
    }

    const result = [...months.values()].map((m) => {
      // Legacy totals (ESB, Eid bonus and a few other columns were always 0).
      const grossEarnings =
        m.calculatedSalary + m.normalOt.amount + m.holidayOt.amount + m.housingAllowance + m.dateAllowance +
        m.transportAllowance + m.shiftAllowance + m.desertAllowance + m.hoAllowance + m.thMonthBonus +
        m.wellBonus + m.otherAllowances + m.monthlyBonus;
      const totalDeductions = m.socialSecurity.deduction + m.otherDeductions;
      return {
        yrmon: m.yrmon,
        year: m.year,
        month: m.month,
        monthName: monthName(m.month),
        division: m.division,
        basicDays: m.basicDays,
        basicSalary: round(m.basicSalary),
        calculatedSalary: round(m.calculatedSalary),
        normalOt: { hours: m.normalOt.hours, rate: round(m.normalOt.rate), amount: round(m.normalOt.amount) },
        holidayOt: { hours: m.holidayOt.hours, rate: round(m.holidayOt.rate), amount: round(m.holidayOt.amount) },
        housingAllowance: round(m.housingAllowance),
        dateAllowance: round(m.dateAllowance),
        transportAllowance: round(m.transportAllowance),
        shiftAllowance: round(m.shiftAllowance),
        desertAllowance: round(m.desertAllowance),
        hoAllowance: round(m.hoAllowance),
        thMonthBonus: round(m.thMonthBonus),
        wellBonus: round(m.wellBonus),
        otherAllowances: round(m.otherAllowances),
        monthlyBonus: round(m.monthlyBonus),
        grossEarnings: round(grossEarnings),
        socialSecurity: { basic: round(m.socialSecurity.basic), deduction: round(m.socialSecurity.deduction) },
        otherDeductions: round(m.otherDeductions),
        totalDeductions: round(totalDeductions),
        netPay: round(grossEarnings - totalDeductions),
        lines: m.lines,
      };
    });

    const e = emp.rows[0];
    res.json({
      success: true,
      message: result.length ? null : 'Selected Criteria Fails To Collect Any Matching Records',
      data: {
        title: `Paysheet From ${p.label}`,
        filters: { fromMonth: p.fromMonth, fromYear: p.fromYear, toMonth: p.toMonth, toYear: p.toYear },
        currencyCode: str(pr.GCURR_CODE),
        currencyDecimals: dp,
        employee: {
          empNo: str(e.EMP_NO),
          name: str(e.EMP_NAME),
          designation: str(e.DESG_DESC),
          division: str(e.DIVISION_NAME),
          socialSecurityNo: str(e.SSNO),
        },
        months: result,
      },
    });
  } catch (err) {
    next(err);
  }
};
