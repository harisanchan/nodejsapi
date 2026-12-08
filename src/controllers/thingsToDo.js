// "Task" box -> Things To Do (personal to-do list, THINGSTODO), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                     -> API
//   rbtnlTTDSelection / ddlTtdStatus items, footer date        -> GET  /v1/ess/things-to-do/options
//   imgThingsToDo_Click, rbtnlTTDSelection_OnSelectedIndex...  -> GET  /v1/ess/things-to-do[?filter=Pending|Closed|Both]
//   btnTtdAdd_OnClick + btnUpdateThingsToDo_OnClick            -> POST /v1/ess/things-to-do       { description, date, status? }
//   editing a grid row + btnUpdateThingsToDo_OnClick           -> PUT  /v1/ess/things-to-do/:pk   { description?, date?, status? }
//   ThingsToDoValidate (date required, not before today)       -> validation on POST/PUT
//
// The legacy "Update" deleted ALL of the employee's rows and re-inserted only
// the rows on screen, so saving while the "Pending" filter was on erased the
// Closed items. The API writes single rows instead. Legacy PK = empNo + Srno.
const { query, withTransaction } = require('../config/db');
const { str, num, ymd } = require('../utils/format');
const { STATUSES, badRequest, notFound, parseDate, today, pick } = require('../utils/essTasks');

const DESC_MAX = 300; // legacy lblTtdDesc / txtTTDDescFooter MaxLength
const FILTERS = { Pending: ['Pending'], Closed: ['Closed'], Both: ['Pending', 'Closed'] }; // rbtnlTTDSelection

function toItem(r) {
  return {
    pk: str(r.PK),
    srno: num(r.SRNO),
    description: str(r.TTD_DESC),
    date: ymd(r.TTD_DATE),
    status: str(r.TTD_STATUS),
  };
}

async function findOne(pk, userId, companyCode, run = query) {
  const { rows } = await run(
    `SELECT PK, SRNO, TTD_DESC, TTD_STATUS, TTD_DATE FROM THINGSTODO
      WHERE PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode`,
    { pk, userId, companyCode }
  );
  return rows[0] || null;
}

// Validates body fields; `partial` allows any to be missing (PUT). `current` is the
// stored row on PUT: an unchanged date is not re-checked, so an overdue item can
// still be closed or renamed.
function readFields(body, partial, current) {
  const errors = [];
  const out = {};

  if (body.description !== undefined || !partial) {
    const description = str(body.description).trim();
    if (!description) errors.push('Enter Description');
    else if (description.length > DESC_MAX) errors.push(`Description must be at most ${DESC_MAX} characters`);
    else out.description = description;
  }
  if (body.date !== undefined || !partial) {
    const raw = str(body.date).trim();
    const date = parseDate(raw);
    if (!raw) errors.push('Date Cannot Be Empty');
    else if (!date) errors.push('Date Format Should Be YYYY-MM-DD or dd/MM/yyyy');
    else {
      const unchanged = current && ymd(current.TTD_DATE) === ymd(date);
      if (!unchanged && date < today()) errors.push('Cannot Be Less Than Todays Date');
      else out.date = date;
    }
  }
  if (body.status !== undefined) {
    const status = pick(body.status, STATUSES);
    if (!status) errors.push('Select Status (Pending or Closed)');
    else out.status = status;
  } else if (!partial) out.status = 'Pending'; // legacy footer default

  return { errors, out };
}

// GET /v1/ess/things-to-do/options
exports.options = (req, res) => {
  res.json({
    success: true,
    data: {
      filters: Object.keys(FILTERS),
      statuses: STATUSES,
      defaultDate: ymd(today()),
      descriptionMaxLength: DESC_MAX,
    },
  });
};

// GET /v1/ess/things-to-do?filter=Pending|Closed|Both  (default Pending)
exports.list = async (req, res, next) => {
  try {
    const filter = req.query.filter === undefined ? 'Pending' : pick(req.query.filter, Object.keys(FILTERS));
    if (!filter) return badRequest(res, 'filter must be Pending, Closed or Both', ['filter must be Pending, Closed or Both']);

    const { userId, companyCode } = req.user;
    const binds = { userId, companyCode };
    const marks = FILTERS[filter].map((s, i) => {
      binds[`s${i}`] = s;
      return `:s${i}`;
    });
    const { rows } = await query(
      `SELECT PK, SRNO, TTD_DESC, TTD_STATUS, TTD_DATE,
              (SELECT COUNT(*) FROM THINGSTODO p
                WHERE p.EMP_NO = :userId AND p.TTD_STATUS = 'Pending' AND p.COMP_CD = :companyCode) AS PENDING_COUNT
         FROM THINGSTODO
        WHERE EMP_NO = :userId AND TTD_STATUS IN (${marks.join(', ')}) AND COMP_CD = :companyCode`,
      binds
    );
    let pendingCount = rows.length ? num(rows[0].PENDING_COUNT) : null;
    if (pendingCount === null) {
      const r = await query(
        `SELECT COUNT(*) AS N FROM THINGSTODO WHERE EMP_NO = :userId AND TTD_STATUS = 'Pending' AND COMP_CD = :companyCode`,
        { userId, companyCode }
      );
      pendingCount = num(r.rows[0]?.N);
    }
    // Legacy "order by Srno"; sorted numerically here in case SRNO is text.
    const items = rows.map(toItem).sort((a, b) => a.srno - b.srno);
    res.json({ success: true, data: { filter, pendingCount, items } });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/things-to-do  { description, date, status?: "Pending" | "Closed" }
exports.create = async (req, res, next) => {
  try {
    const { errors, out } = readFields(req.body || {}, false);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, userName, companyCode } = req.user;
    const insert = () =>
      withTransaction(async (tx) => {
        const { rows } = await tx(
          `SELECT SRNO FROM THINGSTODO WHERE EMP_NO = :userId AND COMP_CD = :companyCode`,
          { userId, companyCode }
        );
        let srno = rows.reduce((m, r) => Math.max(m, num(r.SRNO) || 0), 0) + 1;
        // Legacy PK = empNo + Srno, which can clash across employees
        // ("E1"+"11" = "E11"+"1"); skip to the next free Srno.
        for (let i = 0; ; i++) {
          const taken = await tx(`SELECT COUNT(*) AS N FROM THINGSTODO WHERE PK = :pk`, { pk: `${userId}${srno}` });
          if (!num(taken.rows[0]?.N)) break;
          if (i >= 50) throw new Error('Could not allocate a THINGSTODO PK');
          srno++;
        }
        const pk = `${userId}${srno}`;
        await tx(
          `INSERT INTO THINGSTODO (PK, SRNO, TTD_DESC, TTD_STATUS, EMP_NO, TTD_DATE, COMP_CD, UCODE, UDATE)
           VALUES (:pk, :srno, :description, :status, :userId, :ttdDate, :companyCode, :ucode, SYSDATE)`,
          {
            pk,
            srno: String(srno),
            description: out.description,
            status: out.status,
            userId,
            ttdDate: out.date,
            companyCode,
            ucode: userName || userId,
          }
        );
        return pk;
      });

    let pk;
    try {
      pk = await insert();
    } catch (err) {
      if (err.errorNum !== 1) throw err; // ORA-00001: a parallel request took the PK; retry once
      pk = await insert();
    }
    const row = await findOne(pk, userId, companyCode);
    res.status(201).json({ success: true, message: 'Things To Do Updated Successfully!', data: toItem(row) });
  } catch (err) {
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// PUT /v1/ess/things-to-do/:pk  { description?, date?, status? }
exports.update = async (req, res, next) => {
  try {
    const { userId, userName, companyCode } = req.user;
    const pk = str(req.params.pk);
    const current = await findOne(pk, userId, companyCode);
    if (!current) return notFound(res, 'Things To Do item not found');

    const { errors, out } = readFields(req.body || {}, true, current);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const sets = [];
    const binds = { pk, userId, companyCode, ucode: userName || userId };
    if (out.description !== undefined) { sets.push('TTD_DESC = :description'); binds.description = out.description; }
    if (out.date !== undefined) { sets.push('TTD_DATE = :ttdDate'); binds.ttdDate = out.date; }
    if (out.status !== undefined) { sets.push('TTD_STATUS = :status'); binds.status = out.status; }
    if (!sets.length) return badRequest(res, 'No fields to update', ['No fields to update']);

    await query(
      `UPDATE THINGSTODO SET ${sets.join(', ')}, UCODE = :ucode, UDATE = SYSDATE
        WHERE PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode`,
      binds
    );
    const row = await findOne(pk, userId, companyCode);
    res.json({ success: true, message: 'Things To Do Updated Successfully!', data: toItem(row) });
  } catch (err) {
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};
