// "Task" box -> Messages (TASKMESSAGE rows sent TO the logged-in employee),
// ported from NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                     -> API
//   imgMeesages -> btnMessages_Click -> RetreivingMessages()  -> GET    /v1/ess/messages[?status=Pending|Closed|All]
//   ... which then set the shown messages to 'Closed'         -> POST   /v1/ess/messages/mark-read  { ids?: [...] }
//   btnDeleteMessage_OnClick (checked rows; AllRowSelect...)  -> DELETE /v1/ess/messages/:id
//
// The legacy "Delete" only removed rows from the on-screen grid; the rows were
// already 'Closed' by viewing them, so they never showed again. The API keeps
// that: deleting a message sets its STATUS to 'Closed' (no physical delete).
//
// TASKMESSAGE.PK is "<recipient empNo><n>" per send, so it repeats; rows are
// addressed by a URL-safe ROWID ("id"). Every read/write is limited to
// TO_EMPLOYEE = the logged-in employee and COMP_CD = the session company.
const { query } = require('../config/db');
const { str, ymd } = require('../utils/format');
const { STATUSES, badRequest, notFound, pick, encodeRowId, decodeRowId } = require('../utils/essTasks');

const MAX_IDS = 500;

// Legacy shows substr(Date_Message, 0, 10); DATE_MESSAGE is written with TO_DATE.
function messageDate(v) {
  if (v instanceof Date) return ymd(v);
  const s = str(v).trim();
  return s ? s.slice(0, 10) : null;
}

function toItem(r) {
  return {
    id: encodeRowId(r.RID),
    pk: str(r.PK),
    from: { empNo: str(r.FROM_EMPLOYEE), name: str(r.FROM_NAME) },
    message: str(r.USER_MESSAGE),
    date: messageDate(r.DATE_MESSAGE),
    status: str(r.STATUS),
  };
}

// GET /v1/ess/messages?status=Pending|Closed|All  (default Pending, as the legacy page)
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
    // Legacy inner-joined EMPLOYEE on EMP_NO only; a left join keeps messages
    // from senders who are no longer in EMPLOYEE.
    const { rows } = await query(
      `SELECT ROWIDTOCHAR(a.ROWID) AS RID, a.PK, a.SRNO, a.FROM_EMPLOYEE, a.USER_MESSAGE, a.DATE_MESSAGE, a.STATUS,
              (SELECT MAX(b.EMP_NAME) FROM EMPLOYEE b
                WHERE b.EMP_NO = a.FROM_EMPLOYEE AND b.COMP_CD = a.COMP_CD) AS FROM_NAME
         FROM TASKMESSAGE a
        WHERE ${where}
        ORDER BY a.DATE_MESSAGE DESC, a.PK`,
      binds
    );
    res.json({ success: true, data: rows.map(toItem) });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/messages/mark-read  { ids?: ["<id>", ...] }
// Without ids, closes all of the employee's pending messages (what the legacy
// page did as soon as the list was shown).
exports.markRead = async (req, res, next) => {
  try {
    const body = req.body || {};
    const { userId, companyCode } = req.user;
    let result;

    if (body.ids === undefined || body.ids === null) {
      result = await query(
        `UPDATE TASKMESSAGE SET STATUS = 'Closed'
          WHERE TO_EMPLOYEE = :userId AND STATUS = 'Pending' AND COMP_CD = :companyCode`,
        { userId, companyCode }
      );
    } else {
      if (!Array.isArray(body.ids) || !body.ids.length) {
        return badRequest(res, 'Select Records To Mark As Read', ['ids must be a non-empty array']);
      }
      if (body.ids.length > MAX_IDS) return badRequest(res, `At most ${MAX_IDS} ids`, [`At most ${MAX_IDS} ids`]);
      const rowIds = body.ids.map(decodeRowId);
      const bad = body.ids.filter((_, i) => !rowIds[i]);
      if (bad.length) return badRequest(res, 'Invalid message id', bad.map((id) => `Invalid message id: ${str(id)}`));

      const binds = { userId, companyCode };
      const marks = rowIds.map((rid, i) => {
        binds[`r${i}`] = rid;
        return `CHARTOROWID(:r${i})`;
      });
      result = await query(
        `UPDATE TASKMESSAGE SET STATUS = 'Closed'
          WHERE ROWID IN (${marks.join(', ')})
            AND TO_EMPLOYEE = :userId AND STATUS = 'Pending' AND COMP_CD = :companyCode`,
        binds
      );
    }
    res.json({ success: true, message: 'Messages Marked As Read', data: { updated: result.rowsAffected || 0 } });
  } catch (err) {
    next(err);
  }
};

// DELETE /v1/ess/messages/:id  (hides the message: STATUS = 'Closed')
exports.remove = async (req, res, next) => {
  try {
    const rowId = decodeRowId(req.params.id);
    if (!rowId) return notFound(res, 'Message not found');
    const { userId, companyCode } = req.user;
    const result = await query(
      `UPDATE TASKMESSAGE SET STATUS = 'Closed'
        WHERE ROWID = CHARTOROWID(:rowId) AND TO_EMPLOYEE = :userId AND COMP_CD = :companyCode`,
      { rowId, userId, companyCode }
    );
    if (!result.rowsAffected) return notFound(res, 'Message not found');
    res.json({ success: true, message: 'Message Deleted Successfully' });
  } catch (err) {
    next(err);
  }
};
