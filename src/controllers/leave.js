// Leave History, ported from NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                               -> API
//   Month & Year Selection (ddlFrom/ToMonthLeaveHistory, -> GET /v1/ess/leave-history/filters
//   ddlFrom/ToYearLeaveHistory: years 2017 .. next year)
//   "Leave History" button -> DatatransferLeave()        -> GET /v1/ess/leave-history
//     (approved LEAVEMAST rows whose start date is in the period)
//
// The legacy page wrote rows into TMPMASREP and opened a Crystal Report
// (RepEmployeeLeaveHistoryYrMon.rpt); the API returns the data as JSON and writes nothing.
// Query params: fromMonth, fromYear, toMonth, toYear (default: current month).
const { query } = require('../config/db');
const { str, num, ymd } = require('../utils/format');
const { periodOptions, readPeriod } = require('../utils/period');

// GET /v1/ess/leave-history/filters
exports.filters = (req, res) => {
  res.json({ success: true, data: periodOptions() });
};

// GET /v1/ess/leave-history?fromMonth=&fromYear=&toMonth=&toYear=
exports.history = async (req, res, next) => {
  try {
    const p = readPeriod(req.query);
    if (p.error) return res.status(400).json({ success: false, message: p.error });

    const { userId, companyCode } = req.user;

    // Report header: legacy used the employee name, designation and division
    // already shown on the page.
    const emp = await query(
      `SELECT e.EMP_NO, e.EMP_NAME, e.CST_CODE, e.DESG_CODE,
              (SELECT MAX(g.DESG_DESC) FROM DESG g   WHERE g.DESG_CODE = e.DESG_CODE AND g.COMP_CD = e.COMP_CD) AS DESG_DESC,
              (SELECT MAX(c.CCNAME)    FROM CSTCEN c WHERE c.CCCODE    = e.CST_CODE  AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME
         FROM EMPLOYEE e
        WHERE e.EMP_NO = :userId AND e.RETIRED = 'No' AND e.COMP_CD = :companyCode`,
      { userId, companyCode }
    );
    if (!emp.rows.length) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }
    const e = emp.rows[0];

    // Day differences are worked out in SQL on whole days (TRUNC), like the
    // legacy code, which compared dates without their time part.
    const { rows } = await query(
      `SELECT LVEAPP_NO, LVE_TYPE, STRT_DT, END_DT, APPRTNDT, ACT_RTN, EXT_DATE,
              TRUNC(ACT_RTN) - TRUNC(STRT_DT) AS LEAVE_DAYS,
              TRUNC(END_DT) - TRUNC(ACT_RTN)  AS DELAYED_DAYS
         FROM LEAVEMAST
        WHERE EMP_NO = :userId
          AND COMP_CD = :companyCode
          AND LVE_APPR = 'Yes'
          AND STRT_DT >= :fromDate AND STRT_DT < :toDate
        ORDER BY STRT_DT`,
      { userId, companyCode, fromDate: p.fromDate, toDate: p.toDateExclusive }
    );

    const leaves = rows.map((r, i) => {
      const returned = r.ACT_RTN instanceof Date;
      const start = r.STRT_DT instanceof Date ? r.STRT_DT : null;
      return {
        sNo: i + 1,
        applicationNo: str(r.LVEAPP_NO),
        leaveType: str(r.LVE_TYPE),
        startDate: ymd(r.STRT_DT),
        endDate: ymd(r.END_DT),
        actualReturnDate: ymd(r.ACT_RTN),
        // Legacy: approved return date, or the actual return date when not set.
        approvedReturnDate: ymd(r.APPRTNDT) || ymd(r.ACT_RTN),
        extensionDate: ymd(r.EXT_DATE),
        // Legacy: only calculated once the employee has returned, otherwise 0.
        // leaveDays = actual return - start; delayedDays = end - actual return.
        leaveDays: returned ? num(r.LEAVE_DAYS) : 0,
        delayedDays: returned ? num(r.DELAYED_DAYS) : 0,
        year: start ? start.getFullYear() : null,
        month: start ? start.getMonth() + 1 : null,
      };
    });

    res.json({
      success: true,
      message: leaves.length ? null : 'Selected Criteria Fails To Collect Any Matching Records',
      data: {
        title: `Employee Leave History From ${p.label}`,
        filters: { fromMonth: p.fromMonth, fromYear: p.fromYear, toMonth: p.toMonth, toYear: p.toYear },
        employee: {
          empNo: str(e.EMP_NO),
          name: str(e.EMP_NAME),
          designation: str(e.DESG_DESC),
          division: str(e.DIVISION_NAME),
        },
        leaves,
      },
    });
  } catch (err) {
    next(err);
  }
};
