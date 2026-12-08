// Dashboard "Leave/Encash" row of the P / C / A grid (grvApprovalDetails, App_Form '0102').
// Legacy: EmployeeSelfService1.aspx.cs grvApprovalDetails_OnRowDataBound case "0102",
//         lnkLeavePending_Click, lnkLeaveClosed_Click, lnkLeaveApproval_Click.
//
//   P (Pending)              my LEAVEMAST rows with STATUS = 'Pending'
//   C (Closed)               my LEAVEMAST rows with STATUS = 'Closed' dated in the year (default: this year)
//   A (Pending for approval) anyone's Pending LEAVEMAST rows where I am APPR1..APPR5
//
// All three use the active-leave filter LVE_ACT = 'Y' AND LEAVE_STATUS = 'Y' AND ACT_RTN IS NULL.
// The P and C lists are served by leaveApplication.pending / .closed (same queries).
const { query } = require('../config/db');
const { str, num, ymd } = require('../utils/format');

const ACTIVE = `LVE_ACT = 'Y' AND LEAVE_STATUS = 'Y' AND ACT_RTN IS NULL`;
const I_APPROVE = `(APPR1 = :userId OR APPR2 = :userId OR APPR3 = :userId OR APPR4 = :userId OR APPR5 = :userId)`;

function readYear(q) {
  const thisYear = new Date().getFullYear();
  if (q.year === undefined || q.year === '') return { year: thisYear };
  const year = Number(q.year);
  if (!Number.isInteger(year) || year < 2000 || year > thisYear + 1) {
    return { error: `year must be 2000-${thisYear + 1}` };
  }
  return { year };
}

// GET /v1/ess/leave-encash?year=   -> { year, pending, closed, approval }
exports.counts = async (req, res, next) => {
  try {
    const { year, error } = readYear(req.query);
    if (error) return res.status(400).json({ success: false, message: error, errors: [error] });
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT
         (SELECT COUNT(*) FROM LEAVEMAST
           WHERE STATUS = 'Pending' AND EMP_NO = :userId AND COMP_CD = :companyCode AND ${ACTIVE}) AS PENDING,
         (SELECT COUNT(*) FROM LEAVEMAST
           WHERE STATUS = 'Closed' AND EMP_NO = :userId AND COMP_CD = :companyCode AND ${ACTIVE}
             AND LVE_DT >= :fromDate AND LVE_DT < :toDate) AS CLOSED,
         (SELECT COUNT(*) FROM LEAVEMAST
           WHERE STATUS = 'Pending' AND ${I_APPROVE} AND COMP_CD = :companyCode AND ${ACTIVE}) AS APPROVAL
       FROM DUAL`,
      { userId, companyCode, fromDate: new Date(year, 0, 1), toDate: new Date(year + 1, 0, 1) }
    );
    const r = rows[0] || {};
    res.json({
      success: true,
      data: {
        year,
        pending: num(r.PENDING) || 0,
        closed: num(r.CLOSED) || 0,
        approval: num(r.APPROVAL) || 0,
      },
    });
  } catch (err) {
    next(err);
  }
};

function myLevel(r, userId) {
  for (let n = 1; n <= 5; n++) {
    if (str(r[`APPR${n}`]) === String(userId)) return n;
  }
  return null;
}

// GET /v1/ess/leave-encash/approvals   (lnkLeaveApproval_Click)
exports.approvals = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT a.EMP_NO,
              (SELECT MAX(e.EMP_NAME) FROM EMPLOYEE e
                WHERE e.EMP_NO = a.EMP_NO AND e.COMP_CD = a.COMP_CD) AS EMP_NAME,
              a.LVEAPP_NO, a.LVE_TYPE, a.LVE_DT, a.STATUS, a.STRT_DT, a.END_DT, a.NO_DYS,
              a.APPR1, a.STATUS1, a.APPR2, a.STATUS2, a.APPR3, a.STATUS3,
              a.APPR4, a.STATUS4, a.APPR5, a.STATUS5
         FROM LEAVEMAST a
        WHERE a.STATUS = 'Pending' AND a.COMP_CD = :companyCode
          AND (a.APPR1 = :userId OR a.APPR2 = :userId OR a.APPR3 = :userId
               OR a.APPR4 = :userId OR a.APPR5 = :userId)
          AND a.LVE_ACT = 'Y' AND a.LEAVE_STATUS = 'Y' AND a.ACT_RTN IS NULL
        ORDER BY a.EMP_NO, a.LVEAPP_NO`,
      { userId, companyCode }
    );
    res.json({
      success: true,
      data: rows.map((r) => {
        const level = myLevel(r, userId);
        return {
          empNo: str(r.EMP_NO),
          empName: str(r.EMP_NAME),
          applicationNo: str(r.LVEAPP_NO),
          type: str(r.LVE_TYPE),
          applicationDate: ymd(r.LVE_DT),
          status: str(r.STATUS),
          leaveStartDate: ymd(r.STRT_DT),
          leaveEndDate: ymd(r.END_DT),
          requiredLeave: r.NO_DYS == null ? null : Number(r.NO_DYS),
          myApproverLevel: level,
          myStatus: level ? str(r[`STATUS${level}`]) : '',
        };
      }),
    });
  } catch (err) {
    next(err);
  }
};
