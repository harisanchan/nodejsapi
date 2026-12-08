// "Task" box -> Notifications (tasks sent TO the logged-in employee), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                  -> API
//   Page_Load badge counts (TASKTEAM / TASKMESSAGE /       -> GET   /v1/ess/task-counts
//   THINGSTODO pending counts)
//   rbtnTaskToTeamStatus items                             -> GET   /v1/ess/notifications/options
//   imgNotifications -> btnTaskNotifications_Click +       -> GET   /v1/ess/notifications[?status=Pending|Closed|All]
//   grvTaskToEmployee_OnRowDataBound (employee names)
//   btnEditTaskEmployees / btnTaskToTeamOk ("Update") +    -> PATCH /v1/ess/notifications/:id  { status, remarks? }
//   btnTaskStatusUpdate_Click
//   lblPath hyperlink ("~/Documents/" + attachment)        -> GET   /v1/ess/notifications/:id/attachment
//
// TASKTEAM.PK is the sender's grid row number (1, 2, ...), so it is not unique;
// rows are addressed by a URL-safe ROWID ("id"). Every read/write is limited to
// TO_EMPLOYEE = the logged-in employee and COMP_CD = the session company.
const fs = require('fs/promises');
const path = require('path');
const { query } = require('../config/db');
const { str, num, ymd } = require('../utils/format');
const { STATUSES, badRequest, notFound, pick, encodeRowId, decodeRowId } = require('../utils/essTasks');

const REMARKS_MAX = 500; // legacy txtRemarksToTeam MaxLength
const MIME = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.txt': 'text/plain',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const documentsDir = () => path.resolve(process.env.DOCUMENTS_DIR || path.join(__dirname, '../../uploads/documents'));

// The sender's page stored the hyperlink text, i.e. "~/Documents/<file>", and
// the legacy list prefixed "~/Documents/" again. Keep just the file name.
const attachmentName = (v) => path.basename(str(v).replace(/\\/g, '/').trim());

const SELECT = `
  SELECT ROWIDTOCHAR(a.ROWID) AS RID, a.PK, a.FROM_EMPLOYEE, a.TO_EMPLOYEE, a.TASK, a.REMARKS,
         a.STATUS, a.TASK_DATE, a.REQ_DT, a.ATTACHMENT,
         (SELECT MAX(f.EMP_NAME) FROM EMPLOYEE f
           WHERE f.EMP_NO = a.FROM_EMPLOYEE AND f.COMP_CD = a.COMP_CD AND f.RETIRED = 'No') AS FROM_NAME,
         (SELECT MAX(t.EMP_NAME) FROM EMPLOYEE t
           WHERE t.EMP_NO = a.TO_EMPLOYEE AND t.COMP_CD = a.COMP_CD AND t.RETIRED = 'No') AS TO_NAME
    FROM TASKTEAM a`;

function toItem(r, baseUrl) {
  const id = encodeRowId(r.RID);
  const file = attachmentName(r.ATTACHMENT);
  return {
    id,
    pk: str(r.PK),
    fromEmployee: { empNo: str(r.FROM_EMPLOYEE), name: str(r.FROM_NAME) },
    toEmployee: { empNo: str(r.TO_EMPLOYEE), name: str(r.TO_NAME) },
    task: str(r.TASK),
    remarks: str(r.REMARKS),
    status: str(r.STATUS),
    taskDate: ymd(r.TASK_DATE),
    requestDate: ymd(r.REQ_DT),
    attachment: file ? { fileName: file, url: `${baseUrl}/ess/notifications/${id}/attachment` } : null,
  };
}

async function findOne(rowId, userId, companyCode) {
  const { rows } = await query(
    `${SELECT}
      WHERE a.ROWID = CHARTOROWID(:rowId) AND a.TO_EMPLOYEE = :userId AND a.COMP_CD = :companyCode`,
    { rowId, userId, companyCode }
  );
  return rows[0] || null;
}

// GET /v1/ess/counts  (alias: /v1/ess/task-counts)
// "Messages : / Notifications : / Pending Task :" line and the icon badges.
// Messages = TASKMESSAGE, Notifications = TASKTEAM (both TO_EMPLOYEE = me),
// Pending Task = my THINGSTODO; all with status Pending, as in Page_Load.
exports.counts = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT (SELECT COUNT(*) FROM TASKTEAM
                WHERE TO_EMPLOYEE = :userId AND STATUS = 'Pending' AND COMP_CD = :companyCode) AS NOTIFICATIONS,
              (SELECT COUNT(*) FROM TASKMESSAGE
                WHERE TO_EMPLOYEE = :userId AND STATUS = 'Pending' AND COMP_CD = :companyCode) AS MESSAGES,
              (SELECT COUNT(*) FROM THINGSTODO
                WHERE EMP_NO = :userId AND TTD_STATUS = 'Pending' AND COMP_CD = :companyCode) AS THINGS_TO_DO
         FROM DUAL`,
      { userId, companyCode }
    );
    const r = rows[0] || {};
    res.json({
      success: true,
      data: {
        // Dashboard line "Messages : / Notifications : / Pending Task :"
        // (legacy lblMessagesCount, lblNotificationsCount, lblTaskCount).
        messages: num(r.MESSAGES),
        notifications: num(r.NOTIFICATIONS),
        pendingTasks: num(r.THINGS_TO_DO),
        // Same value as pendingTasks, kept for /task-counts clients.
        thingsToDo: num(r.THINGS_TO_DO),
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/notifications/options
exports.options = (req, res) => {
  res.json({
    success: true,
    data: { statuses: STATUSES, filters: [...STATUSES, 'All'], remarksMaxLength: REMARKS_MAX },
  });
};

// GET /v1/ess/notifications?status=Pending|Closed|All  (default Pending, as the legacy page)
exports.list = async (req, res, next) => {
  try {
    const status = req.query.status === undefined ? 'Pending' : pick(req.query.status, [...STATUSES, 'All']);
    if (!status) return badRequest(res, 'status must be Pending, Closed or All', ['status must be Pending, Closed or All']);

    const { userId, companyCode } = req.user;
    const binds = { userId, companyCode };
    let where = 'a.TO_EMPLOYEE = :userId AND a.COMP_CD = :companyCode';
    if (status !== 'All') {
      where += ' AND a.STATUS = :status';
      binds.status = status;
    }
    const { rows } = await query(`${SELECT} WHERE ${where} ORDER BY a.TASK_DATE DESC, a.FROM_EMPLOYEE, a.PK`, binds);
    res.json({ success: true, data: rows.map((r) => toItem(r, req.baseUrl)) });
  } catch (err) {
    next(err);
  }
};

// PATCH /v1/ess/notifications/:id  { status: "Pending" | "Closed", remarks? }
exports.updateStatus = async (req, res, next) => {
  try {
    const body = req.body || {};
    const errors = [];
    const rowId = decodeRowId(req.params.id);
    const status = pick(body.status, STATUSES);
    if (!status) errors.push('Select Status (Pending or Closed)');
    let remarks;
    if (body.remarks !== undefined && body.remarks !== null) {
      remarks = str(body.remarks).trim();
      if (remarks.length > REMARKS_MAX) errors.push(`remarks must be at most ${REMARKS_MAX} characters`);
    }
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, companyCode } = req.user;
    if (!rowId || !(await findOne(rowId, userId, companyCode))) return notFound(res, 'Task not found');

    const sets = ['STATUS = :status'];
    const binds = { rowId, userId, companyCode, status };
    if (remarks !== undefined) {
      sets.push('REMARKS = :remarks');
      binds.remarks = remarks;
    }
    await query(
      `UPDATE TASKTEAM SET ${sets.join(', ')}
        WHERE ROWID = CHARTOROWID(:rowId) AND TO_EMPLOYEE = :userId AND COMP_CD = :companyCode`,
      binds
    );
    const row = await findOne(rowId, userId, companyCode);
    res.json({ success: true, message: 'Task Status Update Successfully!', data: toItem(row, req.baseUrl) });
  } catch (err) {
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// GET /v1/ess/notifications/:id/attachment
// Serves the file from DOCUMENTS_DIR; files uploaded through the legacy page live
// in its ~/Documents folder, so redirect to LEGACY_DOCUMENTS_URL when not found here.
exports.attachment = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const rowId = decodeRowId(req.params.id);
    const row = rowId && (await findOne(rowId, userId, companyCode));
    const fileName = row && attachmentName(row.ATTACHMENT);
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
