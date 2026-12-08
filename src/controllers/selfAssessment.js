// Employee Self Assessment (Task box -> "Self Assessment"), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                   -> API
//   imgSelfAssesment_Click: RetreivingGridView*,             -> GET    /v1/ess/self-assessment
//   grvKeyPerformance_DataBound (criteria / indicator text)
//   ddlRating 0-10, ddlAcheivmentH 0-5, btnKeySearch_Click   -> GET    /v1/ess/self-assessment/options
//   (KEYRESPMAST popup)
//   txtKeyCode_TextChanged                                   -> GET    /v1/ess/self-assessment/key-responsibilities/:keyCode
//   btnUpdateSelfAssesment_Click + InsertGridDetails         -> PUT    /v1/ess/self-assessment
//   btnAssetmentInsert + btnOkAssesment ("Ok")               -> POST   /v1/ess/self-assessment/:section
//   btnAssesmentEdit + btnOkAssesment ("Update"),            -> PUT    /v1/ess/self-assessment/:section/:pk
//   grid ddlRating / Justification for one performance line
//   btnAssesmentDelete_OnClick                               -> DELETE /v1/ess/self-assessment/:section/:pk
//   MasterPrint_Click (TMPMASREP + Crystal report)           -> GET    /v1/ess/self-assessment/print
//
// :section is one of performance, key-responsibilities, factors, action-self,
// action-mgmt, suggestions.
//
// Data model (ASSESSMENTCHART header, ASSESSMENTCHARTDET lines): the employee's
// ACTIVE assessment (first by ASSESSMENT_NO) holds "Performance" lines that are
// created elsewhere (only KEY_RATING / KEY_REMARKS are edited here) and five
// free sections that the legacy "Update" button deleted and re-inserted as a
// whole. The API keeps that: every line add/edit/delete rewrites the non-
// performance lines of the assessment inside one transaction, so their
// ASSESSMENT_PK values change -- clients should use the returned data.
const { query, withTransaction } = require('../config/db');
const { str, ymd } = require('../utils/format');

const RATINGS = Array.from({ length: 11 }, (_, i) => i); // legacy ddlRating 0..10
const ACHIEVEMENTS = [0, 1, 2, 3, 4, 5]; // legacy ddlAcheivmentH 0..5
const DESCRIPTION_MAX = 1000; // legacy txtODescription MaxLength
const KEY_CODE_MAX = 5; // legacy txtKeyCode MaxLength
const NO_ASSESSMENT = 'No Data In Employee Assesment Including Performance Indicator Details';
const SAVED = 'Employee Self Assessment Details Added Successfully';

// Order matters: it is the legacy insert order (and Assessment_PK counter order).
const SECTIONS = [
  {
    slug: 'performance',
    key: 'performance',
    type: 'Performance',
    title: 'Performance Indicator Details',
    group: 'A. Performance',
    note: '',
  },
  {
    slug: 'key-responsibilities',
    key: 'keyResponsibilities',
    type: 'Key Responsible',
    title: 'Key Responsibilities & Accountabilities',
    group: 'B. Key Responsibility Indicator',
    note: '',
  },
  {
    slug: 'factors',
    key: 'factors',
    type: 'Factors',
    title: 'Factors',
    group: 'C. Factors',
    note: '(Factors that has facilitated/hindered employee performance)',
  },
  {
    slug: 'action-self',
    key: 'actionSelf',
    type: 'Action Self',
    title: 'Action Self',
    group: 'D. Action Self',
    note: '(Actions to be taken during the coming year to help the employee`s job more satisfying and productive)',
  },
  {
    slug: 'action-mgmt',
    key: 'actionMgmt',
    type: 'Action Mgmt',
    title: 'Action Management',
    group: 'E. Action Management',
    note: '(Action Management should take to facilitate the employee`s work in a more satisfying and productive way)',
  },
  {
    slug: 'suggestions',
    key: 'suggestions',
    type: 'Suggestions',
    title: 'Suggestions',
    group: 'F. Suggestions',
    note: '(Suggestions the company should take to make the work more satisfying for the employee)',
  },
];
const LINE_SECTIONS = SECTIONS.slice(1); // everything except Performance
const bySlug = (slug) => SECTIONS.find((s) => s.slug === slug);
const byType = (type) => SECTIONS.find((s) => s.type === type);

class ApiError extends Error {
  constructor(status, message, errors) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}
const fail = (status, message, errors) => {
  throw new ApiError(status, message, errors);
};
function sendError(res, next, err) {
  if (!(err instanceof ApiError)) return next(err);
  return res.status(err.status).json({
    success: false,
    message: err.message,
    ...(err.errors && { errors: err.errors }),
  });
}

const numOrNull = (v) => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));
const toInt = (v) => {
  const s = str(v).trim();
  return /^\d+$/.test(s) ? Number(s) : null;
};

// ---- Loaders (each takes `run` = query or a transaction's tx) ----------------

async function loadEmployee(run, userId, companyCode) {
  const { rows } = await run(
    `SELECT e.EMP_NO, e.EMP_NAME, e.DESG_CODE, e.CST_CODE, e.DIR_REP, e.INDIR_REP,
            (SELECT MAX(g.DESG_DESC) FROM DESG g   WHERE g.DESG_CODE = e.DESG_CODE AND g.COMP_CD = e.COMP_CD) AS DESG_DESC,
            (SELECT MAX(c.CCNAME)    FROM CSTCEN c WHERE c.CCCODE = e.CST_CODE     AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME,
            (SELECT MAX(d.EMP_NAME)  FROM EMPLOYEE d WHERE d.EMP_NO = e.DIR_REP    AND d.COMP_CD = e.COMP_CD AND d.RETIRED = 'No') AS DIR_REP_NAME,
            (SELECT MAX(i.EMP_NAME)  FROM EMPLOYEE i WHERE i.EMP_NO = e.INDIR_REP  AND i.COMP_CD = e.COMP_CD AND i.RETIRED = 'No') AS INDIR_REP_NAME
       FROM EMPLOYEE e
      WHERE e.EMP_NO = :userId AND e.RETIRED = 'No' AND e.COMP_CD = :companyCode`,
    { userId, companyCode },
  );
  return rows[0] || null;
}

// The employee's active assessment header (legacy: first by Assessment_No).
async function loadHeader(run, userId, companyCode, forUpdate = false) {
  const { rows } = await run(
    `SELECT ASSESSMENT_NO, ASSESSMENT_DATE, DESG_CODE, CR_CODE, FROM_DATE, TO_DATE, STATUS,
            APPR1, STATUS1, SIGNDT1, APPR2, STATUS2, SIGNDT2, APPR3, STATUS3, SIGNDT3,
            APPR4, STATUS4, SIGNDT4, APPR5, STATUS5, SIGNDT5
       FROM ASSESSMENTCHART
      WHERE EMP_NO = :userId AND COMP_CD = :companyCode AND STATUS = 'Active'
      ORDER BY ASSESSMENT_NO${forUpdate ? '\n      FOR UPDATE' : ''}`,
    { userId, companyCode },
  );
  return rows[0] || null;
}

// Performance grid = RetreivingGridView + grvKeyPerformance_DataBound.
async function loadPerformance(run, ctx) {
  const { userId, companyCode, assessmentNo, desgCode } = ctx;
  // Sequential on purpose: `run` may be a single transaction connection.
  const lines = await run(
    `SELECT ASSESSMENT_PK, CR_CODE, KEY_RATING, KEY_REMARKS, IND_CODE
         FROM ASSESSMENTCHARTDET
        WHERE ASSESSMENT_TYPE = 'Performance' AND ASSESSMENT_NO = :assessmentNo AND STATUS = 'Active'
          AND COMP_CD = :companyCode AND DESG_CODE = :desgCode AND EMP_NO = :userId
        ORDER BY IND_CODE`,
    { assessmentNo, companyCode, desgCode, userId },
  );
  const criteria = await run(
    `SELECT CR_CODE, SHORT_DESC, LONG_DESC, CR_WEIGHTAGE, CR_TARGET, CR_TYPE
         FROM CRITERIAMAST WHERE COMP_CD = :companyCode`,
    { companyCode },
  );
  const indicators = await run(
    `SELECT a.PK, a.TYPE, a.TASK, a.CR_CODE, a.CODE, b.KEY_RESULT
         FROM PERFORMANCEINDICATORDET a, PERFORMANCEINDICATOR b
        WHERE a.DESG_CODE = b.DESG_CODE AND a.CR_CODE = b.CR_CODE
          AND a.DESG_CODE = :desgCode AND a.COMP_CD = :companyCode
        ORDER BY a.CR_CODE`,
    { desgCode, companyCode },
  );
  const crit = new Map();
  for (const c of criteria.rows) if (!crit.has(str(c.CR_CODE))) crit.set(str(c.CR_CODE), c);

  return lines.rows.map((r, i) => {
    const crCode = str(r.CR_CODE);
    const c = crit.get(crCode);
    const ind = c && indicators.rows.find((x) => str(x.CR_CODE) === crCode && str(x.CODE) === str(r.IND_CODE));
    return {
      pk: str(r.ASSESSMENT_PK),
      srNo: i + 1,
      crCode,
      indicatorCode: str(r.IND_CODE),
      shortDesc: c ? str(c.SHORT_DESC) : '',
      longDesc: c ? str(c.LONG_DESC) : '',
      criteriaType: c ? str(c.CR_TYPE) : '',
      weightage: c ? numOrNull(c.CR_WEIGHTAGE) : null,
      target: c ? numOrNull(c.CR_TARGET) : null,
      indicatorType: ind ? str(ind.TYPE) : '',
      keyResultArea: ind ? str(ind.KEY_RESULT) : '',
      objectTask: ind ? str(ind.TASK) : '',
      indicatorPk: ind ? str(ind.PK) : '',
      rating: numOrNull(r.KEY_RATING),
      remarks: str(r.KEY_REMARKS), // "Justification"
    };
  });
}

// Non-performance lines of the assessment, grouped by section key.
async function loadLines(run, ctx) {
  const { userId, companyCode, assessmentNo } = ctx;
  const { rows } = await run(
    `SELECT a.ASSESSMENT_PK, a.SR_NO, a.ASSESSMENT_TYPE, a.KEY_CODE, a.ACHIEVEMENT, a.ASSESSMENT_DESCRIPTION,
            (SELECT MAX(k.SHORT_DESC) FROM KEYRESPMAST k WHERE k.KEY_CODE = a.KEY_CODE AND k.COMP_CD = a.COMP_CD) AS SHORT_DESC,
            (SELECT MAX(k.KEY_NAME)   FROM KEYRESPMAST k WHERE k.KEY_CODE = a.KEY_CODE AND k.COMP_CD = a.COMP_CD) AS KEY_NAME
       FROM ASSESSMENTCHARTDET a
      WHERE a.EMP_NO = :userId AND a.COMP_CD = :companyCode AND a.ASSESSMENT_NO = :assessmentNo
        AND a.ASSESSMENT_TYPE IN ('Key Responsible', 'Factors', 'Action Self', 'Action Mgmt', 'Suggestions')`,
    { userId, companyCode, assessmentNo },
  );
  const out = Object.fromEntries(LINE_SECTIONS.map((s) => [s.key, []]));
  rows
    .slice()
    .sort(
      (a, b) =>
        (Number(a.SR_NO) || 0) - (Number(b.SR_NO) || 0) || str(a.ASSESSMENT_PK).localeCompare(str(b.ASSESSMENT_PK)),
    )
    .forEach((r) => {
      const s = byType(str(r.ASSESSMENT_TYPE));
      if (s.key === 'keyResponsibilities') {
        out[s.key].push({
          pk: str(r.ASSESSMENT_PK),
          keyCode: str(r.KEY_CODE),
          shortDesc: str(r.SHORT_DESC),
          keyName: str(r.KEY_NAME),
          achievement: numOrNull(r.ACHIEVEMENT),
        });
      } else {
        out[s.key].push({
          pk: str(r.ASSESSMENT_PK),
          description: str(r.ASSESSMENT_DESCRIPTION),
        });
      }
    });
  for (const k of Object.keys(out)) out[k].forEach((l, i) => (l.srNo = i + 1));
  return out;
}

async function loadKeyMaster(run, companyCode) {
  const { rows } = await run(
    `SELECT KEY_CODE, SHORT_DESC, KEY_NAME FROM KEYRESPMAST WHERE COMP_CD = :companyCode ORDER BY KEY_CODE`,
    { companyCode },
  );
  return rows.map((r) => ({
    keyCode: str(r.KEY_CODE),
    shortDesc: str(r.SHORT_DESC),
    keyName: str(r.KEY_NAME),
  }));
}

function headerView(h) {
  if (!h) return null;
  return {
    assessmentNo: str(h.ASSESSMENT_NO),
    assessmentDate: ymd(h.ASSESSMENT_DATE),
    fromDate: ymd(h.FROM_DATE),
    toDate: ymd(h.TO_DATE),
    status: str(h.STATUS),
    approvals: [1, 2, 3, 4, 5]
      .map((n) => ({
        level: n,
        approver: str(h[`APPR${n}`]),
        status: str(h[`STATUS${n}`]),
        signDate: ymd(h[`SIGNDT${n}`]),
      }))
      .filter((a) => a.approver),
  };
}

function employeeView(e) {
  return {
    empNo: str(e.EMP_NO),
    name: str(e.EMP_NAME),
    designation: { code: str(e.DESG_CODE), name: str(e.DESG_DESC) },
    division: { code: str(e.CST_CODE), name: str(e.DIVISION_NAME) },
    directReporting: { empNo: str(e.DIR_REP), name: str(e.DIR_REP_NAME) },
    indirectReporting: { empNo: str(e.INDIR_REP), name: str(e.INDIR_REP_NAME) },
  };
}

async function buildView(run, userId, companyCode) {
  const e = await loadEmployee(run, userId, companyCode);
  if (!e) fail(404, 'Employee not found');
  const h = await loadHeader(run, userId, companyCode);
  const data = { employee: employeeView(e), assessment: headerView(h) };
  if (!h) {
    for (const s of SECTIONS) data[s.key] = [];
    return data;
  }
  const ctx = {
    userId,
    companyCode,
    assessmentNo: str(h.ASSESSMENT_NO),
    desgCode: str(e.DESG_CODE),
  };
  const performance = await loadPerformance(run, ctx);
  const lines = await loadLines(run, ctx);
  return { ...data, performance, ...lines };
}

// ---- Validation ------------------------------------------------------------

function checkDescription(v, prefix, errors) {
  const description = str(typeof v === 'object' && v !== null ? v.description : v).trim();
  if (!description) errors.push(`${prefix}Enter Description`);
  else if (description.length > DESCRIPTION_MAX)
    errors.push(`${prefix}Description cannot exceed ${DESCRIPTION_MAX} characters`);
  return { description };
}

// Legacy btnOkAssesment_Click (Key Responsibility pane) + txtKeyCode_TextChanged.
function checkKeyLine(item, master, others, prefix, errors) {
  const keyCode = str(item && item.keyCode)
    .trim()
    .toUpperCase();
  const achievement = toInt(item && item.achievement);
  const before = errors.length;
  let m;
  if (!keyCode) errors.push(`${prefix}Enter Responsibility`);
  else if (keyCode.length > KEY_CODE_MAX || !(m = master.get(keyCode))) errors.push(`${prefix}Invalid Key Resp. Code`);
  if (achievement === null || !ACHIEVEMENTS.includes(achievement)) errors.push(`${prefix}Enter Key Acheivment Rating`);
  if (m && others.some((o) => o.keyCode.toUpperCase() === keyCode)) {
    errors.push(`${prefix}${m.shortDesc}  Already Selected,Cannot Add Record`);
  }
  if (errors.length > before) return null;
  return { keyCode, shortDesc: m.shortDesc, keyName: m.keyName, achievement };
}

function checkPerformance(item, prefix, errors) {
  const rating = toInt(item && item.rating);
  if (rating === null || !RATINGS.includes(rating)) errors.push(`${prefix}Select Rating (0-10)`);
  return {
    rating,
    remarks: item && item.remarks !== undefined ? str(item.remarks).trim() : undefined,
  };
}

// ---- Writes ----------------------------------------------------------------

async function updatePerformance(tx, ctx, line, rating, remarks) {
  await tx(
    `UPDATE ASSESSMENTCHARTDET
        SET KEY_RATING = :rating, KEY_REMARKS = :remarks, STATUS = 'Active', EUCODE = :ucode, EUDATE = SYSDATE
      WHERE EMP_NO = :userId AND COMP_CD = :companyCode AND ASSESSMENT_TYPE = 'Performance'
        AND ASSESSMENT_NO = :assessmentNo AND ASSESSMENT_PK = :pk`,
    {
      rating: String(rating),
      remarks: remarks === undefined ? line.remarks : remarks,
      ucode: ctx.ucode,
      userId: ctx.userId,
      companyCode: ctx.companyCode,
      assessmentNo: ctx.assessmentNo,
      pk: line.pk,
    },
  );
}

// Legacy btnUpdateSelfAssesment_Click: delete the assessment's non-performance
// lines, then InsertGridDetails re-inserts every grid row with
// ASSESSMENT_PK = AssessmentNo + SrNo + running counter (the counter starts
// after the performance rows and runs across all sections).
async function replaceLines(tx, ctx, lines, perfCount) {
  await tx(
    `DELETE FROM ASSESSMENTCHARTDET
      WHERE ASSESSMENT_TYPE != 'Performance' AND EMP_NO = :userId
        AND ASSESSMENT_NO = :assessmentNo AND COMP_CD = :companyCode`,
    {
      userId: ctx.userId,
      assessmentNo: ctx.assessmentNo,
      companyCode: ctx.companyCode,
    },
  );
  let counter = perfCount;
  const used = new Set();
  for (const s of LINE_SECTIONS) {
    const list = lines[s.key] || [];
    for (let i = 0; i < list.length; i++) {
      const srNo = i + 1;
      let pk;
      // The legacy PK is a plain concatenation, which can collide (e.g. with
      // another assessment's rows); skip counter values already in use.
      for (;;) {
        counter += 1;
        pk = `${ctx.assessmentNo}${srNo}${counter}`;
        if (used.has(pk)) continue;
        const { rows } = await tx(`SELECT COUNT(*) AS CNT FROM ASSESSMENTCHARTDET WHERE ASSESSMENT_PK = :pk`, { pk });
        if (!Number(rows[0].CNT)) break;
      }
      used.add(pk);
      const isKey = s.key === 'keyResponsibilities';
      await tx(
        `INSERT INTO ASSESSMENTCHARTDET
                (ASSESSMENT_PK, ASSESSMENT_NO, ASSESSMENT_DATE, EMP_NO, DESG_CODE, SR_NO, ASSESSMENT_TYPE,
                 ${isKey ? 'KEY_CODE, ACHIEVEMENT' : 'ASSESSMENT_DESCRIPTION'}, STATUS, UCODE, UDATE, COMP_CD)
         VALUES (:pk, :assessmentNo, :assessmentDate, :userId, :desgCode, :srNo, :type,
                 ${isKey ? ':keyCode, :achievement' : ':description'}, 'Active', :ucode, SYSDATE, :companyCode)`,
        {
          pk,
          assessmentNo: ctx.assessmentNo,
          assessmentDate: ctx.assessmentDate,
          userId: ctx.userId,
          desgCode: ctx.desgCode,
          srNo: String(srNo),
          type: s.type,
          ...(isKey
            ? {
                keyCode: list[i].keyCode,
                achievement: String(list[i].achievement),
              }
            : { description: list[i].description }),
          ucode: ctx.ucode,
          companyCode: ctx.companyCode,
        },
      );
    }
  }
}

// Runs `apply` against the locked active assessment inside one transaction,
// then answers with the reloaded screen. `apply` validates (throwing ApiError)
// and returns { perfUpdates?: [{line, rating, remarks}], linesChanged?: bool, message? }.
async function mutate(req, res, next, apply) {
  try {
    const { userId, userName, companyCode } = req.user;
    const message = await withTransaction(async (tx) => {
      const e = await loadEmployee(tx, userId, companyCode);
      if (!e) fail(404, 'Employee not found');
      const h = await loadHeader(tx, userId, companyCode, true);
      if (!h) fail(404, NO_ASSESSMENT);
      const ctx = {
        userId,
        companyCode,
        ucode: userName || userId,
        assessmentNo: str(h.ASSESSMENT_NO),
        assessmentDate: h.ASSESSMENT_DATE instanceof Date ? h.ASSESSMENT_DATE : null,
        desgCode: str(e.DESG_CODE),
      };
      const performance = await loadPerformance(tx, ctx);
      const lines = await loadLines(tx, ctx);
      const result = await apply({ tx, ctx, performance, lines });
      for (const u of result.perfUpdates || []) await updatePerformance(tx, ctx, u.line, u.rating, u.remarks);
      if (result.linesChanged) await replaceLines(tx, ctx, lines, performance.length);
      return result.message || SAVED;
    });
    const data = await buildView(query, userId, companyCode);
    res.json({ success: true, message, data });
  } catch (err) {
    sendError(res, next, err);
  }
}

function sectionFor(req, { allowPerformance }) {
  const s = bySlug(str(req.params.section));
  if (!s) fail(404, 'Unknown section');
  if (s.key === 'performance' && !allowPerformance) {
    fail(400, 'Performance Indicator Details lines cannot be added or deleted', [
      'Performance Indicator Details lines cannot be added or deleted',
    ]);
  }
  return s;
}

const keyMasterMap = async (tx, companyCode) =>
  new Map((await loadKeyMaster(tx, companyCode)).map((k) => [k.keyCode.toUpperCase(), k]));

function throwIfErrors(errors) {
  if (errors.length) fail(400, errors.join('; '), errors);
}

// ---- Handlers --------------------------------------------------------------

// GET /v1/ess/self-assessment
exports.get = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    res.json({
      success: true,
      data: await buildView(query, userId, companyCode),
    });
  } catch (err) {
    sendError(res, next, err);
  }
};

// GET /v1/ess/self-assessment/options
exports.options = async (req, res, next) => {
  try {
    res.json({
      success: true,
      data: {
        ratings: RATINGS,
        achievements: ACHIEVEMENTS,
        sections: SECTIONS.map((s) => ({
          slug: s.slug,
          key: s.key,
          type: s.type,
          title: s.title,
          note: s.note,
        })),
        keyResponsibilities: await loadKeyMaster(query, req.user.companyCode),
        maxLengths: { description: DESCRIPTION_MAX, keyCode: KEY_CODE_MAX },
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/self-assessment/key-responsibilities/:keyCode
exports.keyResponsibility = async (req, res, next) => {
  try {
    const keyCode = str(req.params.keyCode).trim().toUpperCase();
    const { rows } = await query(
      `SELECT KEY_CODE, KEY_NAME, SHORT_DESC FROM KEYRESPMAST WHERE KEY_CODE = :keyCode AND COMP_CD = :companyCode`,
      { keyCode, companyCode: req.user.companyCode },
    );
    if (!rows.length) return res.status(404).json({ success: false, message: 'Invalid Key Resp. Code' });
    res.json({
      success: true,
      data: {
        keyCode: str(rows[0].KEY_CODE),
        shortDesc: str(rows[0].SHORT_DESC),
        keyName: str(rows[0].KEY_NAME),
      },
    });
  } catch (err) {
    next(err);
  }
};

// PUT /v1/ess/self-assessment  (legacy "Update" button: saves the whole screen)
// { performance: [{ pk, rating, remarks }],
//   keyResponsibilities: [{ keyCode, achievement }],
//   factors | actionSelf | actionMgmt | suggestions: [{ description } | "text"] }
// A section left out of the body keeps its current lines.
exports.save = (req, res, next) =>
  mutate(req, res, next, async ({ tx, ctx, performance, lines }) => {
    const body = req.body || {};
    const errors = [];
    const perfUpdates = [];

    if (body.performance !== undefined) {
      if (!Array.isArray(body.performance)) errors.push('performance must be an array');
      else {
        const seen = new Set();
        body.performance.forEach((item, i) => {
          const prefix = `performance[${i}]: `;
          const line = performance.find((p) => p.pk === str(item && item.pk));
          if (!line) return errors.push(`${prefix}Performance line not found`);
          if (seen.has(line.pk)) return errors.push(`${prefix}Duplicate line`);
          seen.add(line.pk);
          const v = checkPerformance(item, prefix, errors);
          perfUpdates.push({ line, ...v });
        });
      }
    }

    let linesChanged = false;
    let master;
    for (const s of LINE_SECTIONS) {
      const list = body[s.key];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        errors.push(`${s.key} must be an array`);
        continue;
      }
      linesChanged = true;
      const next_ = [];
      for (let i = 0; i < list.length; i++) {
        const prefix = `${s.key}[${i}]: `;
        if (s.key === 'keyResponsibilities') {
          master = master || (await keyMasterMap(tx, ctx.companyCode));
          const v = checkKeyLine(list[i], master, next_, prefix, errors);
          if (v) next_.push(v);
        } else {
          next_.push(checkDescription(list[i], prefix, errors));
        }
      }
      lines[s.key] = next_;
    }
    throwIfErrors(errors);
    return { perfUpdates, linesChanged };
  });

// POST /v1/ess/self-assessment/:section  { description } | { keyCode, achievement }
exports.addLine = (req, res, next) =>
  mutate(req, res, next, async ({ tx, ctx, lines }) => {
    const s = sectionFor(req, { allowPerformance: false });
    const errors = [];
    const list = lines[s.key];
    const v =
      s.key === 'keyResponsibilities'
        ? checkKeyLine(req.body, await keyMasterMap(tx, ctx.companyCode), list, '', errors)
        : checkDescription(req.body, '', errors);
    throwIfErrors(errors);
    list.push(v);
    return { linesChanged: true, message: 'Record Added Successfully' };
  });

// PUT /v1/ess/self-assessment/:section/:pk
//   performance: { rating, remarks }; key-responsibilities: { keyCode, achievement }; others: { description }
exports.updateLine = (req, res, next) =>
  mutate(req, res, next, async ({ tx, ctx, performance, lines }) => {
    const s = sectionFor(req, { allowPerformance: true });
    const pk = str(req.params.pk);
    const errors = [];
    if (s.key === 'performance') {
      const line = performance.find((p) => p.pk === pk);
      if (!line) fail(404, 'Record not found');
      const v = checkPerformance(req.body, '', errors);
      throwIfErrors(errors);
      return {
        perfUpdates: [{ line, ...v }],
        message: 'Record Updated Successfully',
      };
    }
    const list = lines[s.key];
    const idx = list.findIndex((l) => l.pk === pk);
    if (idx < 0) fail(404, 'Record not found');
    const v =
      s.key === 'keyResponsibilities'
        ? checkKeyLine(
            req.body,
            await keyMasterMap(tx, ctx.companyCode),
            list.filter((_, i) => i !== idx),
            '',
            errors,
          )
        : checkDescription(req.body, '', errors);
    throwIfErrors(errors);
    list[idx] = v;
    return { linesChanged: true, message: 'Record Updated Successfully' };
  });

// DELETE /v1/ess/self-assessment/:section/:pk
exports.deleteLine = (req, res, next) =>
  mutate(req, res, next, async ({ lines }) => {
    const s = sectionFor(req, { allowPerformance: false });
    const list = lines[s.key];
    const idx = list.findIndex((l) => l.pk === str(req.params.pk));
    if (idx < 0) fail(404, 'Record not found');
    list.splice(idx, 1);
    return { linesChanged: true, message: 'Record Deleted Successfully' };
  });

// GET /v1/ess/self-assessment/print  (legacy MasterPrint_Click -> RepEmployeeSelfAssesment.rpt;
// returns the TMPMASREP rows as JSON and writes nothing)
exports.print = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const e = await loadEmployee(query, userId, companyCode);
    if (!e) fail(404, 'Employee not found');
    const h = await loadHeader(query, userId, companyCode);
    if (!h) fail(404, NO_ASSESSMENT);
    const assessmentNo = str(h.ASSESSMENT_NO);

    const [company, criteria, lines, indicators, keys] = await Promise.all([
      query(`SELECT GLNAME, GLADDR FROM GLCONT WHERE COMP_CD = :companyCode`, {
        companyCode,
      }),
      query(
        `SELECT CR_CODE, SHORT_DESC, CR_WEIGHTAGE, CR_TARGET FROM CRITERIAMAST WHERE COMP_CD = :companyCode ORDER BY CR_CODE`,
        { companyCode },
      ),
      query(
        `SELECT ASSESSMENT_PK, DESG_CODE, CR_CODE, SR_NO, STATUS, KEY_RATING, KEY_CODE, ASSESSMENT_TYPE,
                ASSESSMENT_DESCRIPTION, ACHIEVEMENT
           FROM ASSESSMENTCHARTDET
          WHERE EMP_NO = :userId AND ASSESSMENT_NO = :assessmentNo AND COMP_CD = :companyCode
          ORDER BY ASSESSMENT_PK`,
        { userId, assessmentNo, companyCode },
      ),
      query(
        `SELECT IND_PK, DESG_CODE, CR_CODE, IND_TYPE, KEY_RESULT, OBJECT_TASK, EVALUATION
           FROM PERFORMANCEINDICATOR WHERE DESG_CODE = :desgCode AND COMP_CD = :companyCode ORDER BY IND_PK`,
        { desgCode: str(e.DESG_CODE), companyCode },
      ),
      loadKeyMaster(query, companyCode),
    ]);

    const rows = lines.rows.map((r) => {
      const s = byType(str(r.ASSESSMENT_TYPE));
      const crCode = str(r.CR_CODE);
      const c = criteria.rows.find((x) => str(x.CR_CODE) === crCode);
      const ind = indicators.rows.find((x) => str(x.CR_CODE) === crCode && str(x.DESG_CODE) === str(r.DESG_CODE));
      const key = keys.find((k) => k.keyCode === str(r.KEY_CODE));
      const row = {
        group: s ? s.group : '', // fl1
        groupNote: s ? s.note : '', // fl31
        assessment: '', // fl2
        shortDesc: c ? str(c.SHORT_DESC) : '', // fl3
        indicatorType: ind ? str(ind.IND_TYPE) : '', // fl4
        keyResult: ind ? str(ind.KEY_RESULT) : '', // fl5
        objectTask: ind ? str(ind.OBJECT_TASK) : '', // fl6
        evaluation: ind ? str(ind.EVALUATION) : '', // fl7
        weightage: c ? numOrNull(c.CR_WEIGHTAGE) || 0 : 0, // N2
        target: c ? numOrNull(c.CR_TARGET) || 0 : 0, // N3
        keyRating: null, // N4
        achievement: '', // fl8
        status: str(r.STATUS), // fl14
      };
      if (!s) return row;
      if (s.key === 'performance') {
        row.assessment = crCode;
        row.keyRating = numOrNull(r.KEY_RATING);
        row.achievement = str(r.ACHIEVEMENT);
      } else if (s.key === 'keyResponsibilities') {
        row.assessment = str(r.KEY_CODE);
        row.shortDesc = key ? key.shortDesc : '';
        row.indicatorType = key ? key.keyName : '';
        row.achievement = str(r.ACHIEVEMENT);
      } else {
        row.assessment = str(r.ASSESSMENT_DESCRIPTION);
      }
      return row;
    });
    // Crystal grouped on fl1 ("A. Performance" .. "F. Suggestions"); keep that order.
    rows.sort((a, b) => a.group.localeCompare(b.group));

    const g = company.rows[0] || {};
    res.json({
      success: true,
      data: {
        reportId: 'EmployeeSelfAssesment',
        reportName: 'Employee Self Assesment',
        company: { name: str(g.GLNAME), address: str(g.GLADDR) },
        employee: employeeView(e),
        assessment: headerView(h),
        rows,
      },
    });
  } catch (err) {
    sendError(res, next, err);
  }
};
