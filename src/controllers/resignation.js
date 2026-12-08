// Resignation Notice ("Request" box), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                   -> API
//   btnResignationNotice_Click -> BindDataResignation        -> GET  /v1/ess/resignation/options
//     (RESIGNATIONCATMAST, RES_CAT_TYPE = 'Resignation')
//   btnResignationSubmit_Click                               -> POST /v1/ess/resignation
//   btnResignationSearch_Click (popup, own emp_no) +         -> GET  /v1/ess/resignation
//   btnResignationView_Click (TMPMASREP + Crystal Report
//     RepEmployeeResignationNotice.rpt)
//
// One RESIGNATIONNOTICE row per employee (legacy refuses a second submission).
// The report is returned as JSON from the stored row; nothing is written to TMPMASREP.
const { query } = require('../config/db');
const { str, ymd } = require('../utils/format');

const RES_TYPE = 'Resignation';
const ALREADY = 'Resignation Details Already Available';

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

function today() {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
}

// Legacy: "~/Images/" + IMAGEURL. Set IMAGE_BASE_URL for absolute URLs (same as employee.js).
function photo(imageUrl) {
  const file = str(imageUrl).trim();
  if (!file) return null;
  const base = (process.env.IMAGE_BASE_URL || 'Images').replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(file)}`;
}

async function categories(companyCode) {
  const { rows } = await query(
    `SELECT RES_CAT_CODE, RES_CAT_DESC FROM RESIGNATIONCATMAST
      WHERE RES_CAT_TYPE = :type AND COMP_CD = :companyCode
      ORDER BY RES_CAT_DESC`,
    { type: RES_TYPE, companyCode }
  );
  return rows.map((r) => ({ code: str(r.RES_CAT_CODE), name: str(r.RES_CAT_DESC) }));
}

// Legacy view read every RESIGNATIONNOTICE row of the employee and used the first.
async function loadNotice(userId, companyCode) {
  const { rows } = await query(
    `SELECT r.EMP_NO, r.RES_CAT_CODE, r.RESIGN_DESC, r.RES_TYPE, r.STATUS, r.EXP_DATE,
            r.SUBMISSION_DT, r.UCODE, r.UDATE,
            (SELECT MAX(c.RES_CAT_DESC) FROM RESIGNATIONCATMAST c
              WHERE c.RES_CAT_CODE = r.RES_CAT_CODE AND c.COMP_CD = r.COMP_CD) AS RES_CAT_DESC
       FROM RESIGNATIONNOTICE r
      WHERE r.EMP_NO = :userId AND r.COMP_CD = :companyCode
      ORDER BY r.UDATE DESC`,
    { userId, companyCode }
  );
  const r = rows[0];
  if (!r) return null;
  return {
    category: { code: str(r.RES_CAT_CODE), name: str(r.RES_CAT_DESC) },
    description: str(r.RESIGN_DESC),
    type: str(r.RES_TYPE),
    status: str(r.STATUS),
    expectedLeavingDate: ymd(r.EXP_DATE),
    submissionDate: ymd(r.SUBMISSION_DT),
    updatedBy: str(r.UCODE),
    updatedOn: ymd(r.UDATE),
  };
}

// Employee header of the legacy report (RepEmployeeResignationNotice.rpt).
async function loadEmployee(userId, companyCode) {
  const { rows } = await query(
    `SELECT e.EMP_NO, e.EMP_NAME, e.DOJ, e.IMAGEURL, e.CST_CODE, e.DEPT_CODE, e.DESG_CODE, e.LOC_CODE,
            (SELECT MAX(g.DESG_DESC) FROM DESG g     WHERE g.DESG_CODE = e.DESG_CODE AND g.COMP_CD = e.COMP_CD) AS DESG_DESC,
            (SELECT MAX(d.DEPT_NAME) FROM DEPTMAST d WHERE d.DEPT_CODE = e.DEPT_CODE AND d.COMP_CD = e.COMP_CD) AS DEPT_NAME,
            (SELECT MAX(c.CCNAME)    FROM CSTCEN c   WHERE c.CCCODE    = e.CST_CODE  AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME,
            (SELECT MAX(l.LOC_DESC)  FROM LOCMAST l  WHERE l.LOC_CODE  = e.LOC_CODE  AND l.COMP_CD = e.COMP_CD) AS LOC_DESC
       FROM EMPLOYEE e
      WHERE e.EMP_NO = :userId AND e.RETIRED = 'No' AND e.COMP_CD = :companyCode`,
    { userId, companyCode }
  );
  const e = rows[0];
  if (!e) return null;
  return {
    empNo: str(e.EMP_NO),
    name: str(e.EMP_NAME),
    dateOfJoining: ymd(e.DOJ),
    designation: { code: str(e.DESG_CODE), name: str(e.DESG_DESC) },
    division: { code: str(e.CST_CODE), name: str(e.DIVISION_NAME) },
    department: { code: str(e.DEPT_CODE), name: str(e.DEPT_NAME) },
    location: { code: str(e.LOC_CODE), name: str(e.LOC_DESC) },
    photoUrl: photo(e.IMAGEURL),
  };
}

// GET /v1/ess/resignation/options
exports.options = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const [cats, notice] = await Promise.all([categories(companyCode), loadNotice(userId, companyCode)]);
    res.json({
      success: true,
      data: {
        categories: cats,
        minExpectedLeavingDate: ymd(today()),
        alreadySubmitted: !!notice,
        status: notice ? notice.status : null,
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/resignation   (own submission; legacy "Report" button data)
exports.get = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const [employee, notice] = await Promise.all([loadEmployee(userId, companyCode), loadNotice(userId, companyCode)]);
    if (!notice) return res.status(404).json({ success: false, message: 'No Resignation Details Found' });
    res.json({ success: true, data: { employee, resignation: notice } });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/resignation  { categoryCode, description, expectedLeavingDate }
exports.submit = async (req, res, next) => {
  try {
    const body = req.body || {};
    const { userId, userName, companyCode } = req.user;
    const errors = [];

    const categoryCode = str(body.categoryCode).trim();
    const description = str(body.description).trim();
    const rawDate = str(body.expectedLeavingDate ?? body.expectedDate).trim();
    const expDate = parseDate(rawDate);

    // Legacy checked SelectedValue != "" although "-Select-" has value "0".
    if (!categoryCode || categoryCode === '0') errors.push('Select Category');
    else if (!(await categories(companyCode)).some((c) => c.code === categoryCode)) errors.push('Select Category');
    if (!description) errors.push('Enter Description');
    if (!rawDate) errors.push('Enter Expected Leaving Date');
    else if (!expDate) errors.push('Date Format Should Be dd/MM/yyyy (or YYYY-MM-DD)');
    else if (expDate < today()) errors.push('Expected Leaving Date Cannot Be Prior To Current Date');
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    // Insert only when the employee has no notice yet (single statement, so a
    // double submit cannot create two rows).
    const result = await query(
      `INSERT INTO RESIGNATIONNOTICE
              (EMP_NO, RES_CAT_CODE, RESIGN_DESC, RES_TYPE, STATUS, EXP_DATE, SUBMISSION_DT, COMP_CD, UCODE, UDATE)
       SELECT :userId, :categoryCode, :description, :resType, 'Pending', :expDate, TRUNC(SYSDATE), :companyCode, :ucode, SYSDATE
         FROM DUAL
        WHERE NOT EXISTS (SELECT 1 FROM RESIGNATIONNOTICE WHERE EMP_NO = :userId AND COMP_CD = :companyCode)`,
      {
        userId,
        categoryCode,
        description,
        resType: RES_TYPE,
        expDate,
        companyCode,
        ucode: userName || userId,
      }
    );
    if (!result.rowsAffected) return res.status(409).json({ success: false, message: ALREADY, errors: [ALREADY] });

    res.status(201).json({
      success: true,
      message: 'Resignation Details Submitted Successfully',
      data: { employee: await loadEmployee(userId, companyCode), resignation: await loadNotice(userId, companyCode) },
    });
  } catch (err) {
    if (err && err.errorNum === 1) return res.status(409).json({ success: false, message: ALREADY, errors: [ALREADY] });
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};
