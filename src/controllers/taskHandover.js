// Task Handover, Team, Team Messages and Tasks to Team (sending side), ported
// from NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                   -> API
//   btnTeamSizeShow_Click (Dir_rep / Indir_rep employees)   -> GET    /v1/ess/team
//   btnTaskHandOver_Click -> RetreivingGridViewTaskHandover  -> GET    /v1/ess/task-handover
//   btnEmployeeCode_Click (popup) / txtEmpCode_TextChanged  -> GET    /v1/ess/task-handover/employees
//   btnTaskHandoverInsert + btnTaskHandoverOk ("Ok") +      -> POST   /v1/ess/task-handover
//     btnTaskHandoverUpdate (persist)
//   btnTaskHandoverEdit + btnTaskHandoverOk ("Update")      -> PUT    /v1/ess/task-handover/:pk
//   btnTaskHandoverDelete                                    -> DELETE /v1/ess/task-handover/:pk
//   btnTaskHandoverUpdate_Click (delete all + re-insert)    -> PUT    /v1/ess/task-handover
//   btnTaskHandoverMessages + btnTaskHandoverSend_Click     -> POST   /v1/ess/team/messages
//   btnTaskHandoverTask_Click (tasks I sent)                -> GET    /v1/ess/team/tasks
//   btnInsertTaskEmployees + btnTaskToTeamOk +              -> POST   /v1/ess/team/tasks
//     btnTaskUpdate_Click ("Send Pending Task To Team")
//   btnEditTaskEmployees + btnTaskToTeamOk ("Update")       -> PUT    /v1/ess/team/tasks/:pk
//   btnDeleteTaskEmployees                                   -> DELETE /v1/ess/team/tasks/:pk
//   "~/Documents/" + ATTACHMENT link                         -> GET    /v1/ess/team/tasks/:pk/attachment
//
// Task handover rows (EMPLOYEETASKHANDOVERDET) belong to the employee's leave
// application: legacy uses the first LEAVEMAST.LVEAPP_NO (by number) with
// LEAVE_STATUS = 'Y'. The API defaults to the same one and accepts
// `leaveAppNo` (query or body) to pick another of the employee's own.
//
// Messages (TASKMESSAGE) and tasks (TASKTEAM) can only be sent to the user's
// team: active employees whose DIR_REP or INDIR_REP is the user.
//
// Task attachments are sent as base64 in JSON ({ fileName, contentBase64 }) and
// stored in DOCUMENTS_DIR under a generated TASK_ name kept in TASKTEAM.ATTACHMENT.
const fs = require('fs/promises');
const path = require('path');
const { query, withTransaction } = require('../config/db');
const { str, ymd } = require('../utils/format');

// Legacy MaxLengths (EmployeeSelfService1.aspx).
const MAX = {
  empCode: 7, // txtEmpCode
  taskDescription: 255, // txtTaskDescription
  handoverRemarks: 100, // txtTaskHandoverRemarks
  message: 500, // txtTaskHandoverEmployeeRemarks
  task: 500, // txtTaskToTeam
  taskRemarks: 500, // txtRemarksToTeam
};
const TASK_STATUSES = ['Pending', 'Closed']; // rbtnTaskToTeamStatus
const MAX_FILE_BYTES = Number(process.env.TASK_DOC_MAX_BYTES) || 5 * 1024 * 1024;
const ALLOWED_EXT = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx', '.xls', '.xlsx', '.txt']);
const MIME = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.txt': 'text/plain',
};

const documentsDir = () => path.resolve(process.env.DOCUMENTS_DIR || path.join(__dirname, '../../uploads/documents'));

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}
const notFound = (res, message) => res.status(404).json({ success: false, message });
const tooLong = (err) => err && err.errorNum === 12899; // ORA-12899 value too large for column
const dupKey = (err) => err && err.errorNum === 1; // ORA-00001 unique constraint

// Legacy: "~/Images/" + IMAGEURL. Set IMAGE_BASE_URL for absolute URLs (same as employee.js).
function photo(imageUrl) {
  const file = str(imageUrl).trim();
  if (!file) return null;
  const base = (process.env.IMAGE_BASE_URL || 'Images').replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(file)}`;
}

// Runs fn(tx) in a transaction, retrying once if a generated PK was taken meanwhile.
async function txWithRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTransaction(fn);
    } catch (err) {
      if (dupKey(err) && attempt === 0) continue;
      throw err;
    }
  }
}

// Unique, trimmed, upper-cased employee codes from an array (or a single value).
function codeList(v) {
  const list = Array.isArray(v) ? v : v === undefined || v === null || v === '' ? [] : [v];
  return [...new Set(list.map((x) => str(x).trim().toUpperCase()).filter(Boolean))];
}

// Expands :name into :name0, :name1, ... binds for an IN list.
function inList(name, values, binds) {
  return values
    .map((v, i) => {
      binds[`${name}${i}`] = v;
      return `:${name}${i}`;
    })
    .join(', ');
}

// ===========================================================================
// Team (btnTeamSizeShow_Click)
// ===========================================================================
async function loadTeam(userId, companyCode) {
  // Legacy listed direct reports then indirect reports (an employee could appear
  // twice, and retired employees were included); here each appears once, active only.
  const { rows } = await query(
    `SELECT e.EMP_NO, e.EMP_NAME, e.IMAGEURL, e.CST_CODE, e.DESG_CODE,
            CASE WHEN e.DIR_REP = :userId THEN 'Direct' ELSE 'Indirect' END AS RELATION,
            (SELECT MAX(c.CCNAME)    FROM CSTCEN c WHERE UPPER(c.CCCODE)    = UPPER(e.CST_CODE)  AND c.COMP_CD = e.COMP_CD) AS DIVISION_NAME,
            (SELECT MAX(g.DESG_DESC) FROM DESG g   WHERE UPPER(g.DESG_CODE) = UPPER(e.DESG_CODE) AND g.COMP_CD = e.COMP_CD) AS DESG_DESC
       FROM EMPLOYEE e
      WHERE (e.DIR_REP = :userId OR e.INDIR_REP = :userId)
        AND e.EMP_NO <> :userId
        AND e.RETIRED = 'No'
        AND e.COMP_CD = :companyCode
      ORDER BY CASE WHEN e.DIR_REP = :userId THEN 0 ELSE 1 END, e.EMP_NO`,
    { userId, companyCode }
  );
  return rows.map((r) => ({
    empNo: str(r.EMP_NO),
    name: str(r.EMP_NAME),
    division: { code: str(r.CST_CODE), name: str(r.DIVISION_NAME) },
    designation: { code: str(r.DESG_CODE), name: str(r.DESG_DESC) },
    relation: str(r.RELATION),
    photoUrl: photo(r.IMAGEURL),
  }));
}

// GET /v1/ess/team
exports.team = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const members = await loadTeam(userId, companyCode);
    res.json({ success: true, data: { count: members.length, members } });
  } catch (err) {
    next(err);
  }
};

// ===========================================================================
// Task Handover (EMPLOYEETASKHANDOVERDET)
// ===========================================================================
async function leaveApplications(userId, companyCode) {
  const { rows } = await query(
    `SELECT LVEAPP_NO, STRT_DT, END_DT
       FROM LEAVEMAST
      WHERE EMP_NO = :userId AND LEAVE_STATUS = 'Y' AND COMP_CD = :companyCode
      ORDER BY LVEAPP_NO`,
    { userId, companyCode }
  );
  return rows.map((r) => ({ leaveAppNo: str(r.LVEAPP_NO), startDate: ymd(r.STRT_DT), endDate: ymd(r.END_DT) }));
}

// Resolves the leave application to work on. Returns { apps, appNo } or { error }.
async function resolveLeaveApp(requested, userId, companyCode) {
  const apps = await leaveApplications(userId, companyCode);
  const want = str(requested).trim().toUpperCase();
  if (want) {
    const found = apps.find((a) => a.leaveAppNo.toUpperCase() === want);
    if (!found) return { apps, error: 'Invalid Leave Application No' };
    return { apps, appNo: found.leaveAppNo };
  }
  return { apps, appNo: apps.length ? apps[0].leaveAppNo : null };
}

async function handoverRows(appNo, userId, companyCode, run = query) {
  const { rows } = await run(
    `SELECT a.PK, a.SRNO, a.TASK_EMP_NO, a.TASK_DESCRIPTION, a.TASK_REMARKS, a.UDATE,
            b.EMP_NAME, b.DESG_CODE,
            (SELECT MAX(c.DESG_DESC) FROM DESG c WHERE c.DESG_CODE = b.DESG_CODE AND c.COMP_CD = b.COMP_CD) AS DESG_DESC
       FROM EMPLOYEETASKHANDOVERDET a
       LEFT JOIN EMPLOYEE b ON b.EMP_NO = a.TASK_EMP_NO AND b.COMP_CD = a.COMP_CD
      WHERE a.LVEAPP_NO = :appNo AND a.EMP_NO = :userId AND a.COMP_CD = :companyCode
      ORDER BY a.TASK_EMP_NO`,
    { appNo, userId, companyCode }
  );
  return rows;
}

const toHandover = (r) => ({
  pk: str(r.PK),
  srNo: Number(r.SRNO) || str(r.SRNO),
  empNo: str(r.TASK_EMP_NO),
  employeeName: str(r.EMP_NAME),
  designation: str(r.DESG_DESC),
  taskDescription: str(r.TASK_DESCRIPTION),
  remarks: str(r.TASK_REMARKS),
  updatedOn: ymd(r.UDATE),
});

async function handoverView(appNo, apps, userId, companyCode) {
  return {
    leaveAppNo: appNo,
    leaveApplications: apps,
    items: appNo ? (await handoverRows(appNo, userId, companyCode)).map(toHandover) : [],
  };
}

// Employees a task can be handed over to (legacy txtEmpCode_TextChanged: any active
// employee of the company except the user). Returns a Map code -> row for valid ones.
async function validHandoverEmployees(codes, userId, companyCode) {
  if (!codes.length) return new Map();
  const binds = { userId, companyCode };
  const { rows } = await query(
    `SELECT EMP_NO FROM EMPLOYEE
      WHERE UPPER(EMP_NO) IN (${inList('c', codes, binds)})
        AND EMP_NO <> :userId AND RETIRED = 'No' AND COMP_CD = :companyCode`,
    binds
  );
  return new Map(rows.map((r) => [str(r.EMP_NO).trim().toUpperCase(), str(r.EMP_NO)]));
}

// Validates one handover item; `partial` = only the text fields (PUT /:pk).
function readHandoverItem(item, errors, prefix = '', partial = false) {
  const out = {};
  if (!partial) {
    const empNo = str(item.empNo).trim().toUpperCase();
    if (!empNo) errors.push(`${prefix}Enter Employee Code`);
    else if (empNo.length > MAX.empCode) errors.push(`${prefix}Invalid Employee Code`);
    else out.empNo = empNo;
  }
  for (const [key, max] of [['taskDescription', MAX.taskDescription], ['remarks', MAX.handoverRemarks]]) {
    if (partial && item[key] === undefined) continue;
    const v = str(item[key]).trim();
    if (v.length > max) errors.push(`${prefix}${key} must be at most ${max} characters`);
    else out[key] = v;
  }
  return out;
}

// GET /v1/ess/task-handover?leaveAppNo=
exports.handoverList = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const { apps, appNo, error } = await resolveLeaveApp(req.query.leaveAppNo, userId, companyCode);
    if (error) return badRequest(res, error, [error]);
    res.json({ success: true, data: await handoverView(appNo, apps, userId, companyCode) });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/task-handover/employees?q=   (legacy btnEmployeeCode_Click popup)
exports.handoverEmployees = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const q = str(req.query.q).trim().toUpperCase();
    const binds = { userId, companyCode };
    let filter = '';
    if (q) {
      filter = `AND (UPPER(e.EMP_NO) LIKE :q ESCAPE '\\' OR UPPER(e.EMP_NAME) LIKE :q ESCAPE '\\')`;
      binds.q = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    }
    const { rows } = await query(
      `SELECT e.EMP_NO, e.EMP_NAME, e.DESG_CODE,
              (SELECT MAX(g.DESG_DESC) FROM DESG g WHERE UPPER(g.DESG_CODE) = UPPER(e.DESG_CODE) AND g.COMP_CD = e.COMP_CD) AS DESG_DESC
         FROM EMPLOYEE e
        WHERE e.EMP_NO <> :userId AND e.RETIRED = 'No' AND e.PAY_STAT = 'Y' AND e.COMP_CD = :companyCode
          ${filter}
        ORDER BY e.EMP_NO`,
      binds
    );
    res.json({
      success: true,
      data: rows.map((r) => ({ empNo: str(r.EMP_NO), name: str(r.EMP_NAME), designation: str(r.DESG_DESC) })),
    });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/task-handover  { leaveAppNo?, empNo, taskDescription?, remarks? }
exports.handoverAdd = async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = [];
    const item = readHandoverItem(body, errors);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, userName, companyCode } = req.user;
    const { apps, appNo, error } = await resolveLeaveApp(body.leaveAppNo, userId, companyCode);
    if (error) return badRequest(res, error, [error]);
    if (!appNo) return badRequest(res, 'No Leave Application Found For Task Hand Over', ['No Leave Application Found For Task Hand Over']);

    const valid = await validHandoverEmployees([item.empNo], userId, companyCode);
    if (!valid.has(item.empNo)) return badRequest(res, 'Invalid Employee Code', ['Invalid Employee Code']);
    const empNo = valid.get(item.empNo);

    const dupMsg = `Employee Code :'${empNo}' Already Selected,Cannot Add Record`;
    try {
      await withTransaction(async (tx) => {
        const existing = await handoverRows(appNo, userId, companyCode, tx);
        if (existing.some((r) => str(r.TASK_EMP_NO).trim().toUpperCase() === item.empNo)) {
          const e = new Error(dupMsg);
          e.status = 400;
          throw e;
        }
        const srNo = existing.reduce((m, r) => Math.max(m, Number(r.SRNO) || 0), 0) + 1;
        await tx(
          `INSERT INTO EMPLOYEETASKHANDOVERDET
                  (PK, LVEAPP_NO, SRNO, EMP_NO, TASK_EMP_NO, TASK_DESCRIPTION, TASK_REMARKS, UCODE, UDATE, COMP_CD)
           VALUES (:pk, :appNo, :srNo, :userId, :empNo, :taskDescription, :remarks, :ucode, SYSDATE, :companyCode)`,
          {
            pk: `${appNo.toUpperCase()}${empNo}`,
            appNo: appNo.toUpperCase(),
            srNo,
            userId,
            empNo,
            taskDescription: item.taskDescription || null,
            remarks: item.remarks || null,
            ucode: userName || userId,
            companyCode,
          }
        );
      });
    } catch (err) {
      if (err.status === 400 || dupKey(err)) return badRequest(res, dupMsg, [dupMsg]);
      throw err;
    }
    // Legacy: "//EMAIL NEED TO SEND" (no mail is sent).
    res.status(201).json({
      success: true,
      message: 'Task Hand Over Details Updated Successfully',
      data: await handoverView(appNo, apps, userId, companyCode),
    });
  } catch (err) {
    if (tooLong(err)) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// PUT /v1/ess/task-handover/:pk  { taskDescription?, remarks? }
exports.handoverUpdate = async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = [];
    const item = readHandoverItem(body, errors, '', true);
    if (errors.length) return badRequest(res, errors.join('; '), errors);
    if (item.taskDescription === undefined && item.remarks === undefined) return badRequest(res, 'No fields to update');

    const { userId, userName, companyCode } = req.user;
    const sets = ['UCODE = :ucode', 'UDATE = SYSDATE'];
    const binds = { pk: req.params.pk, userId, companyCode, ucode: userName || userId };
    if (item.taskDescription !== undefined) { sets.push('TASK_DESCRIPTION = :taskDescription'); binds.taskDescription = item.taskDescription || null; }
    if (item.remarks !== undefined) { sets.push('TASK_REMARKS = :remarks'); binds.remarks = item.remarks || null; }

    const result = await query(
      `UPDATE EMPLOYEETASKHANDOVERDET SET ${sets.join(', ')}
        WHERE PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode`,
      binds
    );
    if (!result.rowsAffected) return notFound(res, 'Task hand over record not found');

    const { rows } = await query(
      `SELECT LVEAPP_NO FROM EMPLOYEETASKHANDOVERDET WHERE PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode`,
      { pk: req.params.pk, userId, companyCode }
    );
    const appNo = rows.length ? str(rows[0].LVEAPP_NO) : null;
    res.json({
      success: true,
      message: 'Task Hand Over Details Updated Successfully',
      data: await handoverView(appNo, await leaveApplications(userId, companyCode), userId, companyCode),
    });
  } catch (err) {
    if (tooLong(err)) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// DELETE /v1/ess/task-handover/:pk   (remaining rows are renumbered 1..n, as the legacy grid did)
exports.handoverRemove = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const appNo = await withTransaction(async (tx) => {
      const { rows } = await tx(
        `SELECT LVEAPP_NO FROM EMPLOYEETASKHANDOVERDET
          WHERE PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode FOR UPDATE`,
        { pk: req.params.pk, userId, companyCode }
      );
      if (!rows.length) return null;
      const app = str(rows[0].LVEAPP_NO);
      await tx(`DELETE FROM EMPLOYEETASKHANDOVERDET WHERE PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode`, {
        pk: req.params.pk,
        userId,
        companyCode,
      });
      const remaining = await handoverRows(app, userId, companyCode, tx);
      for (let i = 0; i < remaining.length; i++) {
        await tx(`UPDATE EMPLOYEETASKHANDOVERDET SET SRNO = :srNo WHERE PK = :pk AND COMP_CD = :companyCode`, {
          srNo: i + 1,
          pk: str(remaining[i].PK),
          companyCode,
        });
      }
      return app;
    });
    if (appNo === null) return notFound(res, 'Task hand over record not found');
    res.json({
      success: true,
      message: 'Task Hand Over Details Deleted Successfully',
      data: await handoverView(appNo, await leaveApplications(userId, companyCode), userId, companyCode),
    });
  } catch (err) {
    next(err);
  }
};

// PUT /v1/ess/task-handover  { leaveAppNo?, items: [{ empNo, taskDescription?, remarks? }] }
// Replaces the whole list for the leave application (legacy "Update" button:
// delete all rows, insert the grid). An empty array clears it.
exports.handoverReplace = async (req, res, next) => {
  try {
    const body = req.body || {};
    if (!Array.isArray(body.items)) return badRequest(res, 'items must be an array', ['items must be an array']);

    const errors = [];
    const items = body.items.map((it, i) => readHandoverItem(it || {}, errors, `items[${i}]: `));
    const seen = new Set();
    for (const it of items) {
      if (!it.empNo) continue;
      if (seen.has(it.empNo)) errors.push(`Employee Code :'${it.empNo}' Already Selected,Cannot Add Record`);
      seen.add(it.empNo);
    }
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, userName, companyCode } = req.user;
    const { apps, appNo, error } = await resolveLeaveApp(body.leaveAppNo, userId, companyCode);
    if (error) return badRequest(res, error, [error]);
    if (!appNo) return badRequest(res, 'No Leave Application Found For Task Hand Over', ['No Leave Application Found For Task Hand Over']);

    const valid = await validHandoverEmployees([...seen], userId, companyCode);
    const invalid = [...seen].filter((c) => !valid.has(c));
    if (invalid.length) {
      const errs = invalid.map((c) => `Invalid Employee Code: ${c}`);
      return badRequest(res, errs.join('; '), errs);
    }

    const app = appNo.toUpperCase();
    await withTransaction(async (tx) => {
      // Legacy deleted by LVEAPP_NO + company only; restricted to the user's rows here.
      await tx(
        `DELETE FROM EMPLOYEETASKHANDOVERDET WHERE LVEAPP_NO = :appNo AND EMP_NO = :userId AND COMP_CD = :companyCode`,
        { appNo: app, userId, companyCode }
      );
      for (let i = 0; i < items.length; i++) {
        const empNo = valid.get(items[i].empNo);
        await tx(
          `INSERT INTO EMPLOYEETASKHANDOVERDET
                  (PK, LVEAPP_NO, SRNO, EMP_NO, TASK_EMP_NO, TASK_DESCRIPTION, TASK_REMARKS, UCODE, UDATE, COMP_CD)
           VALUES (:pk, :appNo, :srNo, :userId, :empNo, :taskDescription, :remarks, :ucode, SYSDATE, :companyCode)`,
          {
            pk: `${app}${empNo}`,
            appNo: app,
            srNo: i + 1,
            userId,
            empNo,
            taskDescription: items[i].taskDescription || null,
            remarks: items[i].remarks || null,
            ucode: userName || userId,
            companyCode,
          }
        );
      }
    });
    // Legacy: "//EMAIL NEED TO SEND" per inserted row (no mail is sent).
    res.json({
      success: true,
      message: 'Task Hand Over Details Updated Successfully',
      data: await handoverView(appNo, apps, userId, companyCode),
    });
  } catch (err) {
    if (tooLong(err)) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// ===========================================================================
// Messages to team (TASKMESSAGE) - btnTaskHandoverSend_Click
// ===========================================================================

// POST /v1/ess/team/messages  { message, recipients: ["EMP1", ...] }
exports.sendMessage = async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = [];
    const message = str(body.message).trim();
    const recipients = codeList(body.recipients);
    if (!message) errors.push('Enter Message');
    else if (message.length > MAX.message) errors.push(`message must be at most ${MAX.message} characters`);
    if (!recipients.length) errors.push('Select A Record To Send Message');
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, companyCode } = req.user;
    const team = await loadTeam(userId, companyCode);
    const byCode = new Map(team.map((m) => [m.empNo.trim().toUpperCase(), m.empNo]));
    const invalid = recipients.filter((c) => !byCode.has(c));
    if (invalid.length) {
      const errs = invalid.map((c) => `Employee ${c} is not a member of your team`);
      return badRequest(res, errs.join('; '), errs);
    }

    // Legacy PK = recipient code + position in this batch, which collided on every
    // later send to the same employee. Same shape, but the number is the first one
    // not yet used for that recipient.
    const sent = await txWithRetry(async (tx) => {
      const out = [];
      for (let i = 0; i < recipients.length; i++) {
        const to = byCode.get(recipients[i]);
        const { rows } = await tx(`SELECT PK FROM TASKMESSAGE WHERE PK LIKE :prefix ESCAPE '\\'`, {
          prefix: `${to.replace(/[\\%_]/g, '\\$&')}%`,
        });
        const used = new Set(rows.map((r) => str(r.PK)));
        let n = 1;
        while (used.has(`${to}${n}`)) n++;
        const pk = `${to}${n}`;
        await tx(
          `INSERT INTO TASKMESSAGE (PK, SRNO, FROM_EMPLOYEE, TO_EMPLOYEE, USER_MESSAGE, DATE_MESSAGE, STATUS, COMP_CD)
           VALUES (:pk, :srNo, :userId, :to, :message, TRUNC(SYSDATE), 'Pending', :companyCode)`,
          { pk, srNo: i + 1, userId, to, message, companyCode }
        );
        out.push({ pk, to });
      }
      return out;
    });

    res.status(201).json({
      success: true,
      message: `Message Sent To Selected Employee : ${sent.length}`,
      data: { count: sent.length, messages: sent.map((s) => ({ pk: s.pk, toEmployee: s.to })) },
    });
  } catch (err) {
    if (tooLong(err)) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// ===========================================================================
// Tasks to team (TASKTEAM) - sending side
// ===========================================================================

// PK type is read once from the data dictionary: NUMBER -> MAX(PK)+1, otherwise
// the next free all-digit text value (legacy wrote "1", "2", ... as text).
let taskPkIsNumberPromise;
function taskPkIsNumber() {
  if (!taskPkIsNumberPromise) {
    taskPkIsNumberPromise = query(
      `SELECT MAX(DATA_TYPE) AS DATA_TYPE FROM ALL_TAB_COLUMNS
        WHERE TABLE_NAME = 'TASKTEAM' AND COLUMN_NAME = 'PK'`
    )
      .then(({ rows }) => str(rows[0]?.DATA_TYPE).toUpperCase() === 'NUMBER')
      .catch((err) => {
        taskPkIsNumberPromise = undefined;
        throw err;
      });
  }
  return taskPkIsNumberPromise;
}

async function nextTaskPk(tx, isNumber) {
  const sql = isNumber
    ? `SELECT NVL(MAX(PK), 0) + 1 AS NEXT_PK FROM TASKTEAM`
    : `SELECT NVL(MAX(CASE WHEN REGEXP_LIKE(PK, '^[0-9]{1,18}$') THEN TO_NUMBER(PK) END), 0) + 1 AS NEXT_PK FROM TASKTEAM`;
  const { rows } = await tx(sql);
  const n = Number(rows[0].NEXT_PK);
  return isNumber ? n : String(n);
}

function readAttachment(d, errors, prefix) {
  if (d === undefined || d === null) return undefined;
  const ext = path.extname(str(d.fileName)).toLowerCase();
  const b64 = str(d.contentBase64).replace(/^data:[^;]+;base64,/, '');
  if (!ALLOWED_EXT.has(ext)) {
    errors.push(`${prefix}attachment.fileName must end with one of ${[...ALLOWED_EXT].join(', ')}`);
  } else if (!b64 || !/^[A-Za-z0-9+/\s]+=*$/.test(b64)) {
    errors.push(`${prefix}attachment.contentBase64 must be base64 data`);
  } else {
    const bytes = Buffer.from(b64, 'base64');
    if (!bytes.length) errors.push(`${prefix}attachment is empty`);
    else if (bytes.length > MAX_FILE_BYTES) errors.push(`${prefix}attachment must be at most ${MAX_FILE_BYTES} bytes`);
    else return { ext, bytes };
  }
  return undefined;
}

async function saveAttachment(userId, doc) {
  const dir = documentsDir();
  await fs.mkdir(dir, { recursive: true });
  const safeId = str(userId).replace(/[^A-Za-z0-9]/g, '');
  const name = `TASK_${safeId}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}${doc.ext}`;
  await fs.writeFile(path.join(dir, name), doc.bytes, { flag: 'wx' });
  return name;
}

// Only removes files this API created (TASK_ prefix) and no longer referenced.
async function removeAttachment(fileName) {
  const name = path.basename(str(fileName));
  if (!name.startsWith('TASK_')) return;
  const { rows } = await query(`SELECT COUNT(*) AS CNT FROM TASKTEAM WHERE ATTACHMENT = :name`, { name });
  if (Number(rows[0]?.CNT) > 0) return;
  await fs.unlink(path.join(documentsDir(), name)).catch(() => {});
}

// Validates { task, remarks, status?, attachment? }; `partial` for PUT.
function readTask(t, errors, prefix = '', partial = false) {
  const out = {};
  if (t.task !== undefined || !partial) {
    const task = str(t.task).trim();
    if (!task) errors.push(`${prefix}Enter Task`);
    else if (task.length > MAX.task) errors.push(`${prefix}task must be at most ${MAX.task} characters`);
    else out.task = task;
  }
  if (t.remarks !== undefined || !partial) {
    const remarks = str(t.remarks).trim();
    if (remarks.length > MAX.taskRemarks) errors.push(`${prefix}remarks must be at most ${MAX.taskRemarks} characters`);
    else out.remarks = remarks;
  }
  if (partial && t.status !== undefined) {
    const status = str(t.status).trim();
    const match = TASK_STATUSES.find((s) => s.toLowerCase() === status.toLowerCase());
    if (!match) errors.push(`${prefix}status must be Pending or Closed`);
    else out.status = match;
  }
  const att = readAttachment(t.attachment, errors, prefix);
  if (att) out.attachment = att;
  return out;
}

const SENT_TASK_SQL = `
  SELECT t.PK, t.TASK, t.REMARKS, t.STATUS, t.ATTACHMENT, t.TASK_DATE, t.REQ_DT,
         t.FROM_EMPLOYEE, t.TO_EMPLOYEE, e.EMP_NAME AS TO_NAME
    FROM TASKTEAM t
    LEFT JOIN EMPLOYEE e ON e.EMP_NO = t.TO_EMPLOYEE AND e.COMP_CD = t.COMP_CD
   WHERE t.FROM_EMPLOYEE = :userId AND t.COMP_CD = :companyCode`;

function toTask(r, baseUrl) {
  const pk = str(r.PK);
  const att = str(r.ATTACHMENT);
  return {
    pk,
    task: str(r.TASK),
    remarks: str(r.REMARKS),
    status: str(r.STATUS),
    taskDate: ymd(r.TASK_DATE),
    requestDate: ymd(r.REQ_DT),
    fromEmployee: str(r.FROM_EMPLOYEE),
    toEmployee: { empNo: str(r.TO_EMPLOYEE), name: str(r.TO_NAME) },
    attachment: att ? path.basename(att.replace(/\\/g, '/')) : null,
    attachmentUrl: att ? `${baseUrl}/ess/team/tasks/${encodeURIComponent(pk)}/attachment` : null,
  };
}

async function findSentTask(pk, userId, companyCode) {
  const { rows } = await query(`${SENT_TASK_SQL} AND t.PK = :pk`, { userId, companyCode, pk });
  return rows[0] || null;
}

// GET /v1/ess/team/tasks?status=Pending|Closed   (tasks the user sent)
exports.taskList = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const binds = { userId, companyCode };
    let filter = '';
    if (req.query.status) {
      const status = TASK_STATUSES.find((s) => s.toLowerCase() === str(req.query.status).trim().toLowerCase());
      if (!status) return badRequest(res, 'status must be Pending or Closed', ['status must be Pending or Closed']);
      filter = ' AND t.STATUS = :status';
      binds.status = status;
    }
    const { rows } = await query(`${SENT_TASK_SQL}${filter} ORDER BY t.TASK_DATE DESC, t.PK DESC`, binds);
    res.json({ success: true, data: rows.map((r) => toTask(r, req.baseUrl)) });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/team/tasks
//   { recipients: ["EMP1", ...], task, remarks?, attachment?: { fileName, contentBase64 } }
//   or { recipients, tasks: [{ task, remarks?, attachment? }, ...] }
// One TASKTEAM row per task per recipient, status "Pending" (legacy only sent
// rows whose status was Pending).
exports.taskSend = async (req, res, next) => {
  const savedFiles = [];
  try {
    const body = req.body || {};
    const errors = [];
    const recipients = codeList(body.recipients);
    const list = Array.isArray(body.tasks) ? body.tasks : [body];
    if (!list.length) errors.push('Enter Task');
    const tasks = list.map((t, i) => readTask(t || {}, errors, Array.isArray(body.tasks) ? `tasks[${i}]: ` : ''));
    if (!recipients.length) errors.push('Select A Team Employee To Send Task');
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, companyCode } = req.user;
    const team = await loadTeam(userId, companyCode);
    const byCode = new Map(team.map((m) => [m.empNo.trim().toUpperCase(), m.empNo]));
    const invalid = recipients.filter((c) => !byCode.has(c));
    if (invalid.length) {
      const errs = invalid.map((c) => `Employee ${c} is not a member of your team`);
      return badRequest(res, errs.join('; '), errs);
    }

    for (const t of tasks) {
      if (t.attachment) {
        t.fileName = await saveAttachment(userId, t.attachment);
        savedFiles.push(t.fileName);
      }
    }

    const isNumber = await taskPkIsNumber();
    const pks = await txWithRetry(async (tx) => {
      const out = [];
      for (const r of recipients) {
        for (const t of tasks) {
          const pk = await nextTaskPk(tx, isNumber);
          await tx(
            `INSERT INTO TASKTEAM (PK, FROM_EMPLOYEE, TO_EMPLOYEE, TASK, REMARKS, TASK_DATE, STATUS, REQ_DT, ATTACHMENT, COMP_CD)
             VALUES (:pk, :userId, :to, :task, :remarks, TRUNC(SYSDATE), 'Pending', TRUNC(SYSDATE), :attachment, :companyCode)`,
            { pk, userId, to: byCode.get(r), task: t.task, remarks: t.remarks || null, attachment: t.fileName || null, companyCode }
          );
          out.push(String(pk));
        }
      }
      return out;
    });

    const binds = { userId, companyCode };
    const { rows } = await query(
      `${SENT_TASK_SQL} AND t.PK IN (${inList('p', pks, binds)}) ORDER BY t.PK`,
      binds
    );
    res.status(201).json({
      success: true,
      message: `Task Sent To Selected Employee : ${recipients.length}`,
      data: rows.map((r) => toTask(r, req.baseUrl)),
    });
  } catch (err) {
    for (const f of savedFiles) await fs.unlink(path.join(documentsDir(), f)).catch(() => {});
    if (tooLong(err)) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// PUT /v1/ess/team/tasks/:pk  { task?, remarks?, status?: "Pending"|"Closed", attachment?: {..} | null }
exports.taskUpdate = async (req, res, next) => {
  let savedFile;
  try {
    const body = req.body || {};
    const errors = [];
    const t = readTask(body, errors, '', true);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, companyCode } = req.user;
    const existing = await findSentTask(req.params.pk, userId, companyCode);
    if (!existing) return notFound(res, 'Task not found');

    const sets = [];
    const binds = { pk: req.params.pk, userId, companyCode };
    if (t.task !== undefined) { sets.push('TASK = :task'); binds.task = t.task; }
    if (t.remarks !== undefined) { sets.push('REMARKS = :remarks'); binds.remarks = t.remarks || null; }
    if (t.status !== undefined) { sets.push('STATUS = :status'); binds.status = t.status; }
    const replacingFile = t.attachment || body.attachment === null;
    if (t.attachment) savedFile = await saveAttachment(userId, t.attachment);
    if (replacingFile) { sets.push('ATTACHMENT = :attachment'); binds.attachment = savedFile || null; }
    if (!sets.length) return badRequest(res, 'No fields to update');

    await query(
      `UPDATE TASKTEAM SET ${sets.join(', ')}
        WHERE PK = :pk AND FROM_EMPLOYEE = :userId AND COMP_CD = :companyCode`,
      binds
    );
    if (replacingFile) await removeAttachment(existing.ATTACHMENT);

    const row = await findSentTask(req.params.pk, userId, companyCode);
    res.json({ success: true, message: 'Task Updated Successfully', data: toTask(row, req.baseUrl) });
  } catch (err) {
    if (savedFile) await fs.unlink(path.join(documentsDir(), savedFile)).catch(() => {});
    if (tooLong(err)) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// DELETE /v1/ess/team/tasks/:pk
exports.taskRemove = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const existing = await findSentTask(req.params.pk, userId, companyCode);
    if (!existing) return notFound(res, 'Task not found');
    await query(`DELETE FROM TASKTEAM WHERE PK = :pk AND FROM_EMPLOYEE = :userId AND COMP_CD = :companyCode`, {
      pk: req.params.pk,
      userId,
      companyCode,
    });
    await removeAttachment(existing.ATTACHMENT);
    res.json({ success: true, message: 'Task Deleted Successfully' });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/team/tasks/:pk/attachment  (sender or recipient of the task)
// Files attached via the legacy page live in its ~/Documents folder; set
// LEGACY_DOCUMENTS_URL to redirect there when not found in DOCUMENTS_DIR.
exports.taskAttachment = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT ATTACHMENT FROM TASKTEAM
        WHERE PK = :pk AND COMP_CD = :companyCode AND (FROM_EMPLOYEE = :userId OR TO_EMPLOYEE = :userId)`,
      { pk: req.params.pk, userId, companyCode }
    );
    // Legacy stored the bare file name (some rows may carry a "~/Documents/" prefix).
    const fileName = rows.length ? path.basename(str(rows[0].ATTACHMENT).replace(/\\/g, '/')) : '';
    if (!fileName) return notFound(res, 'Attachment not found');

    const filePath = path.join(documentsDir(), fileName);
    try {
      await fs.access(filePath);
    } catch {
      const legacy = (process.env.LEGACY_DOCUMENTS_URL || '').replace(/\/+$/, '');
      if (legacy) return res.redirect(`${legacy}/${encodeURIComponent(fileName)}`);
      return notFound(res, 'Attachment not found');
    }
    res.type(MIME[path.extname(fileName).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
};
