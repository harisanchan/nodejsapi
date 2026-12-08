// Yearly Leave Plan ("Update Centre" -> Yearly Leave Update), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                              -> API
//   imgYearlyLeaveUpdate_Click -> ProcessMethod()      -> GET    /v1/ess/yearly-leave-plan
//   btnValidate_Click (checks) +                       -> PUT    /v1/ess/yearly-leave-plan
//   btnUpdateYearlyLeavePlan_Click (delete + insert)
//   saving with the dates cleared (row not inserted)   -> DELETE /v1/ess/yearly-leave-plan
//
// One plan row per employee for the current year in EMPYEARLYPLAN, keyed like
// the legacy code: PK = year + division + empNo + "1".
const { query } = require('../config/db');
const { str, ymd } = require('../utils/format');

const TYPES = ['Leave', 'Encashment']; // legacy ddlType options

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}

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

// Legacy "No Of Days" = (To Date - From Date).TotalDays, i.e. not counting both ends.
const daysBetween = (from, to) => Math.round((to - from) / 86400000);

async function loadEmployee(userId, companyCode) {
  const { rows } = await query(
    `SELECT e.EMP_NO, e.EMP_NAME, e.CST_CODE, e.DEPT_CODE, e.DESG_CODE, e.LAST_LEAVE,
            (SELECT MAX(g.DESG_DESC) FROM DESG g      WHERE g.DESG_CODE = e.DESG_CODE AND g.COMP_CD = e.COMP_CD) AS DESG_DESC,
            (SELECT MAX(d.DEPT_NAME) FROM DEPTMAST d  WHERE d.DEPT_CODE = e.DEPT_CODE AND d.COMP_CD = e.COMP_CD) AS DEPT_NAME,
            (SELECT MAX(c.CCNAME)    FROM CSTCEN c    WHERE c.CCCODE    = e.CST_CODE  AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME
       FROM EMPLOYEE e
      WHERE e.EMP_NO = :userId AND e.RETIRED = 'No' AND e.COMP_CD = :companyCode`,
    { userId, companyCode }
  );
  return rows[0] || null;
}

async function loadPlan(e, year, companyCode) {
  const { rows } = await query(
    `SELECT PK, TYPE, FRM_DATE, TO_DATE, UDATE
       FROM EMPYEARLYPLAN
      WHERE EMP_NO = :empNo AND YEAR = :year AND DIV_CODE = :divCode AND COMP_CD = :companyCode
      ORDER BY PK`,
    { empNo: str(e.EMP_NO), year: String(year), divCode: str(e.CST_CODE), companyCode }
  );
  const r = rows[0];
  if (!r) return null;
  const from = r.FRM_DATE instanceof Date ? r.FRM_DATE : null;
  const to = r.TO_DATE instanceof Date ? r.TO_DATE : null;
  return {
    type: str(r.TYPE),
    fromDate: ymd(from),
    toDate: ymd(to),
    noOfDays: from && to ? daysBetween(from, to) : null,
  };
}

function view(e, year, plan) {
  return {
    year,
    employee: {
      empNo: str(e.EMP_NO),
      name: str(e.EMP_NAME),
      designation: { code: str(e.DESG_CODE), name: str(e.DESG_DESC) },
      department: { code: str(e.DEPT_CODE).toUpperCase(), name: str(e.DEPT_NAME) },
      division: { code: str(e.CST_CODE), name: str(e.DIVISION_NAME) },
      lastLeave: ymd(e.LAST_LEAVE),
    },
    types: TYPES,
    plan,
  };
}

// GET /v1/ess/yearly-leave-plan
exports.get = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const e = await loadEmployee(userId, companyCode);
    if (!e) return res.status(404).json({ success: false, message: 'Employee not found' });
    const year = new Date().getFullYear();
    res.json({ success: true, data: view(e, year, await loadPlan(e, year, companyCode)) });
  } catch (err) {
    next(err);
  }
};

// PUT /v1/ess/yearly-leave-plan  { type: "Leave" | "Encashment", fromDate, toDate }
exports.save = async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = [];
    const type = str(body.type).trim();
    const from = parseDate(body.fromDate);
    const to = parseDate(body.toDate);

    // Same rules as legacy btnValidate_Click.
    if (!TYPES.includes(type)) errors.push('Select Type (Leave or Encashment)');
    if (!from || !to) {
      errors.push(`Selected As ${type || 'Leave'} Enter From And To Date (YYYY-MM-DD or dd/MM/yyyy)`);
    } else if (to < from) {
      errors.push('To Date Cannot Be Less Than From Date');
    }
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, userName, companyCode } = req.user;
    const e = await loadEmployee(userId, companyCode);
    if (!e) return res.status(404).json({ success: false, message: 'Employee not found' });

    const year = new Date().getFullYear();
    const empNo = str(e.EMP_NO);
    const divCode = str(e.CST_CODE);
    const deptCode = str(e.DEPT_CODE).toUpperCase();

    // Delete + insert in one PL/SQL block, so it succeeds or fails as a whole.
    await query(
      `BEGIN
         DELETE FROM EMPYEARLYPLAN
          WHERE EMP_NO = :empNo AND YEAR = :year AND DIV_CODE = :divCode
            AND DEPT_CODE = :deptCode AND COMP_CD = :companyCode;
         INSERT INTO EMPYEARLYPLAN
                (PK, YEAR, DIV_CODE, EMP_NO, DESG_CODE, DEPT_CODE, LAST_LEAVE, TYPE,
                 FRM_DATE, TO_DATE, COMP_CD, UCODE, UDATE)
         VALUES (:pk, :year, :divCode, :empNo, :desgCode, :deptCode, :lastLeave, :type,
                 :fromDate, :toDate, :companyCode, :ucode, SYSDATE);
       END;`,
      {
        pk: `${year}${divCode}${empNo}1`,
        year: String(year),
        divCode,
        deptCode,
        empNo,
        desgCode: str(e.DESG_CODE),
        lastLeave: e.LAST_LEAVE instanceof Date ? e.LAST_LEAVE : null,
        type,
        fromDate: from,
        toDate: to,
        companyCode,
        ucode: userName || userId,
      }
    );

    res.json({
      success: true,
      message: 'Yearly Plan Update Successfully',
      data: view(e, year, await loadPlan(e, year, companyCode)),
    });
  } catch (err) {
    next(err);
  }
};

// DELETE /v1/ess/yearly-leave-plan  (removes this year's plan)
exports.remove = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const e = await loadEmployee(userId, companyCode);
    if (!e) return res.status(404).json({ success: false, message: 'Employee not found' });

    const year = new Date().getFullYear();
    const result = await query(
      `DELETE FROM EMPYEARLYPLAN
        WHERE EMP_NO = :empNo AND YEAR = :year AND DIV_CODE = :divCode
          AND DEPT_CODE = :deptCode AND COMP_CD = :companyCode`,
      {
        empNo: str(e.EMP_NO),
        year: String(year),
        divCode: str(e.CST_CODE),
        deptCode: str(e.DEPT_CODE).toUpperCase(),
        companyCode,
      }
    );
    if (!result.rowsAffected) return res.status(404).json({ success: false, message: 'No yearly plan to delete' });
    res.json({ success: true, message: 'Yearly Plan Deleted Successfully', data: view(e, year, null) });
  } catch (err) {
    next(err);
  }
};
