// Employee Self Service, ported from NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                          -> API
//   Page_Load -> EmployeeDetails() (right panel:  -> GET /v1/ess/getuser
//   welcome, division, department, designation,
//   PP/visa expiry, dependents, team size,
//   contract, direct / in-direct reporting) and
//   the Messages / Notifications / Pending Task counters.
//   RetreivingGridView() + grvEarningDeduction_    -> GET /v1/ess/remunerations
//   RowDataBound() ("Remunerations & Provisions")
//   and the leave fields under that grid.
//
// The employee is the logged-in user: emp_no = token userId, comp_cd = token companyCode
// (legacy: Session UserId / CompanyCode). All SQL uses bind variables.
const { query } = require('../config/db');
const { str, num, ymd } = require('../utils/format');

// Legacy: "~/Images/" + IMAGEURL, or "~/Images/NoPhoto.Bmp" when empty.
// Set IMAGE_BASE_URL (e.g. https://server/NDSC/Images) to get absolute URLs.
function photo(imageUrl) {
  const file = str(imageUrl).trim();
  if (!file) return null;
  const base = (process.env.IMAGE_BASE_URL || 'Images').replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(file)}`;
}

function manager(row) {
  if (!row) return null;
  return {
    empNo: str(row.EMP_NO),
    name: str(row.EMP_NAME),
    designation: str(row.DESG_DESC),
    photoUrl: photo(row.IMAGEURL),
  };
}

async function count(sql, binds) {
  const { rows } = await query(sql, binds);
  return num(rows[0]?.CNT);
}

// GET /v1/ess/getuser   (Bearer session token)
exports.getUser = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const binds = { userId, companyCode };

    // Lookups use MAX() so duplicate code rows cannot break the query
    // (legacy took the first match from DataTable.Select()).
    const emp = await query(
      `SELECT e.EMP_NO, e.EMP_NAME, e.IMAGEURL, e.OFFC_MAIL,
              e.CST_CODE, e.DEPT_CODE, e.DESG_CODE,
              e.PP_EXP, e.VIS_EXP, e.DOJ, e.CONTRACT_NO, e.END_DATE,
              e.DIR_REP, e.INDIR_REP,
              (SELECT MAX(c.CCNAME)    FROM CSTCEN c   WHERE c.CCCODE    = e.CST_CODE  AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME,
              (SELECT MAX(d.DEPT_NAME) FROM DEPTMAST d WHERE d.DEPT_CODE = e.DEPT_CODE AND d.COMP_CD = e.COMP_CD) AS DEPT_NAME,
              (SELECT MAX(g.DESG_DESC) FROM DESG g     WHERE g.DESG_CODE = e.DESG_CODE AND g.COMP_CD = e.COMP_CD) AS DESG_DESC
         FROM EMPLOYEE e
        WHERE e.EMP_NO = :userId AND e.RETIRED = 'No' AND e.COMP_CD = :companyCode`,
      binds
    );
    if (!emp.rows.length) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }
    const e = emp.rows[0];

    const reportingIds = [str(e.DIR_REP).trim(), str(e.INDIR_REP).trim()];
    const [dependents, directReports, indirectReports, messages, notifications, pendingTasks, managers] =
      await Promise.all([
        count(`SELECT COUNT(*) AS CNT FROM DEPENDENT WHERE EMP_NO = :userId AND COMP_CD = :companyCode`, binds),
        count(`SELECT COUNT(*) AS CNT FROM EMPLOYEE WHERE DIR_REP = :userId AND COMP_CD = :companyCode`, binds),
        count(`SELECT COUNT(*) AS CNT FROM EMPLOYEE WHERE INDIR_REP = :userId AND COMP_CD = :companyCode`, binds),
        count(
          `SELECT COUNT(*) AS CNT FROM TASKMESSAGE
            WHERE TO_EMPLOYEE = :userId AND STATUS = 'Pending' AND COMP_CD = :companyCode`,
          binds
        ),
        count(
          `SELECT COUNT(*) AS CNT FROM TASKTEAM
            WHERE TO_EMPLOYEE = :userId AND STATUS = 'Pending' AND COMP_CD = :companyCode`,
          binds
        ),
        count(
          `SELECT COUNT(*) AS CNT FROM THINGSTODO
            WHERE EMP_NO = :userId AND TTD_STATUS = 'Pending' AND COMP_CD = :companyCode`,
          binds
        ),
        reportingIds.some(Boolean)
          ? query(
              `SELECT m.EMP_NO, m.EMP_NAME, m.IMAGEURL,
                      (SELECT MAX(g.DESG_DESC) FROM DESG g WHERE g.DESG_CODE = m.DESG_CODE AND g.COMP_CD = m.COMP_CD) AS DESG_DESC
                 FROM EMPLOYEE m
                WHERE m.EMP_NO IN (:dirRep, :inDirRep) AND m.RETIRED = 'No' AND m.COMP_CD = :companyCode`,
              { dirRep: reportingIds[0] || null, inDirRep: reportingIds[1] || null, companyCode }
            ).then((r) => r.rows)
          : [],
      ]);

    const findManager = (id) => (id ? manager(managers.find((m) => str(m.EMP_NO).trim() === id)) : null);

    res.json({
      success: true,
      data: {
        empNo: str(e.EMP_NO),
        name: str(e.EMP_NAME),
        photoUrl: photo(e.IMAGEURL),
        officialEmail: str(e.OFFC_MAIL),
        dateOfJoining: ymd(e.DOJ),
        division: { code: str(e.CST_CODE), name: str(e.DIVISION_NAME) },
        department: { code: str(e.DEPT_CODE), name: str(e.DEPT_NAME) },
        designation: { code: str(e.DESG_CODE), name: str(e.DESG_DESC) },
        passportExpiry: ymd(e.PP_EXP),
        visaExpiry: ymd(e.VIS_EXP),
        // The legacy page shows an "RC Expiry" caption but never fills it.
        rcExpiry: null,
        contract: { contractNo: str(e.CONTRACT_NO), endDate: ymd(e.END_DATE) },
        dependentsCount: dependents,
        // Legacy "Team Size" = direct reports + indirect reports.
        teamSize: directReports + indirectReports,
        reporting: {
          direct: findManager(reportingIds[0]),
          indirect: findManager(reportingIds[1]),
        },
        counts: {
          messages, // TaskMessage, Pending
          notifications, // TaskTeam, Pending
          pendingTasks, // ThingsToDo, Pending
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

// Legacy grid shows codes as words (grvEarningDeduction_RowDataBound).
const ED_CATEGORY = { A: 'Auto', M: 'Manual' };
const ED_TYPE = { E: 'Earning', D: 'Deduction' };
const ED_MODE = { D: 'Daily', M: 'Monthly', H: 'Hourly', Y: 'Yearly', F: 'Fixed Amount', V: 'Variable' };
const label = (map, code) => map[str(code).trim()] || str(code);

// Legacy DataAccessLayer.FormatCurrDecimals rounds to the company currency decimals.
const round = (v, dp) => Math.round(num(v) * 10 ** dp) / 10 ** dp;

// GET /v1/ess/remunerations   (Bearer session token)
exports.getRemunerations = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const binds = { userId, companyCode };

    const [items, emp, param] = await Promise.all([
      query(
        `SELECT a.EMPREMPK AS PK, a.ED_CODE, b.ED_DESC, b.ED_CAT, b.ED_TYPE, b.ED_CALC,
                a.ED_AMT, a.LV_APP, a.ED_FCY, a.SS_AMT
           FROM EMPREM a
           JOIN EDMASTER b ON a.ED_CODE = b.ED_CODE
          WHERE a.EMP_NO = :userId AND a.COMP_CD = :companyCode
          ORDER BY a.ED_CODE`,
        binds
      ),
      query(
        `SELECT LAST_LEAVE, LAST_TKT, LAST_MED, PRE_BAL
           FROM EMPLOYEE
          WHERE EMP_NO = :userId AND RETIRED = 'No' AND COMP_CD = :companyCode`,
        binds
      ),
      query(`SELECT GCURR_CODE, GCURR_DEC FROM PARAMDET WHERE COMP_CD = :companyCode`, { companyCode }),
    ]);
    if (!emp.rows.length) {
      return res.status(404).json({ success: false, message: 'Employee not found' });
    }

    const p = param.rows[0] || {};
    const dp = p.GCURR_DEC === null || p.GCURR_DEC === undefined ? 3 : num(p.GCURR_DEC);

    let totalAmountFcy = 0;
    const remunerations = items.rows.map((r, i) => {
      const type = label(ED_TYPE, r.ED_TYPE);
      const mode = label(ED_MODE, r.ED_CALC);
      const amountFcy = round(r.ED_AMT, dp);
      // Legacy total: only Monthly / Fixed Amount earnings are added. (Its
      // deduction branch compared the mode with "Deduction", so it never ran
      // and deductions were never subtracted; kept as-is to match the web page.)
      if ((mode === 'Monthly' || mode === 'Fixed Amount') && type === 'Earning') totalAmountFcy += amountFcy;
      return {
        sNo: i + 1,
        pk: r.PK,
        code: str(r.ED_CODE),
        description: str(r.ED_DESC),
        category: label(ED_CATEGORY, r.ED_CAT),
        type,
        mode,
        fcy: str(r.ED_FCY).toUpperCase(),
        amountFcy,
        leave: str(r.LV_APP),
        pasiAmount: round(r.SS_AMT, dp),
      };
    });

    const e = emp.rows[0];
    res.json({
      success: true,
      data: {
        currencyCode: str(p.GCURR_CODE),
        currencyDecimals: dp,
        totalAmountFcy: round(totalAmountFcy, dp),
        remunerations,
        leave: {
          lastLeaveReturn: ymd(e.LAST_LEAVE),
          lastTicketAvailed: ymd(e.LAST_TKT), // legacy shows "0" when null
          lastMedical: ymd(e.LAST_MED), // legacy shows "0" when null
          previousLeaveBalance: num(e.PRE_BAL),
          // The legacy page never fills these three boxes; they always show 0.
          leaveDaysEarned: 0,
          availableLeave: 0,
          daysWorked: 0,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};
