// Expense Claims (Request box -> "Expense Claims"), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs), region "ExpenseClaim".
//
// Legacy                                                    -> API
//   imgExpenseClaim_Click (claim no, today's date),         -> GET  /v1/ess/expense-claims/options
//   rbtnExpenseClaimType items, btnExpenseClaimMainAcSearch
//   (GLACTDIR heads), btnExpenseClaimAdvanceNoSearch +
//   txtExpenseClaimAdvanceNo_TextChanged (own processed
//   travel advances + their travel request), ddlPayType
//   lnkExpClaimPending_Click / lnkExpClaimClosed_Click      -> GET  /v1/ess/expense-claims?status=pending|closed
//   btnExpenseClaimExpenseSearch + txtExpenseClaimExpenseNo  -> GET  /v1/ess/expense-claims/:claimNo
//   _TextChanged + RetreivingGridViewExpenseClaim +
//   grvExpenseClaim_RowDataBound (head names, totals)
//   btnExpenseClaimInsert/Edit/Delete/Ok/CancelED (in-memory -> lines[] in the request body
//   grid only), fuDocuments1 attachment                      (document as base64 JSON per line)
//   btnExpenseClaimUpdate_Click + InsertEmployeeExpenses     -> POST /v1/ess/expense-claims
//   Amount (EXPENSECLAIM + EXPENSECLAIMDET)
//   "~/Documents/" + FILEPATH link                           -> GET  /v1/ess/expense-claims/:claimNo/lines/:pk/document
//
// The legacy page cannot change or delete a saved claim (loading one disables
// Update/Add/Edit/Delete), so there is no PUT/DELETE here.
// Attachments are stored in DOCUMENTS_DIR (default ./uploads/documents) under a
// generated name, which is what EXPENSECLAIMDET.FILEPATH holds.
const fs = require('fs/promises');
const path = require('path');
const { query, withTransaction } = require('../config/db');
const { str, num, ymd } = require('../utils/format');

const TYPES = ['Travel Related', 'Other']; // legacy rbtnExpenseClaimType items
const PAY_TYPES = { CPV: 'Cash', BPV: 'Cheque', BTV: 'Transfer' }; // legacy ddlPayType
const DOC_APPROVAL_CODE = '09'; // legacy DocumentAppCode for expense claims
const DETAILS_MAX = 250; // txtExpenseClaimExpenseDetailsDet MaxLength
const DESCRIPTION_MAX = 250; // txtExpenseClaimDescription MaxLength
const MAX_LINES = 100;
const MAX_FILE_BYTES = Number(process.env.EXP_DOC_MAX_BYTES) || 5 * 1024 * 1024;
const ALLOWED_EXT = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx']);
const MIME = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};
const FILE_PREFIX = 'EXPC_';

const documentsDir = () => path.resolve(process.env.DOCUMENTS_DIR || path.join(__dirname, '../../uploads/documents'));

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}
const notFound = (res, message = 'Expense claim not found') => res.status(404).json({ success: false, message });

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

const today = () => {
  const n = new Date();
  return new Date(n.getFullYear(), n.getMonth(), n.getDate());
};
const dateOrNull = (v) => (v instanceof Date ? v : null);

// Legacy FormatParamDecimals: PARAMDET.GCURR_DEC (session ParamCurrencyDecimals).
async function currencyDecimals(companyCode) {
  const { rows } = await query(`SELECT GCURR_DEC FROM PARAMDET WHERE COMP_CD = :companyCode`, { companyCode });
  const dp = rows[0] ? rows[0].GCURR_DEC : null;
  return dp === null || dp === undefined ? 3 : num(dp);
}
const round = (v, dp) => Math.round((num(v) + Number.EPSILON) * 10 ** dp) / 10 ** dp;

// ---- Claim number ---------------------------------------------------------
// Legacy DAC.GeneratResumeCode(yy + MM, "ExpenseClaimdet", "exp_claim_no"):
// companyCode + yy + MM + 4-digit serial. The legacy took MAX over the whole
// detail table (every company and month); here it is scoped to the prefix and
// checks both header and detail tables.
const claimPrefix = (companyCode, date) =>
  `${companyCode}${String(date.getFullYear()).slice(2)}${String(date.getMonth() + 1).padStart(2, '0')}`;

async function nextClaimNo(run, companyCode, date) {
  const prefix = claimPrefix(companyCode, date);
  const binds = { pattern: `${prefix.replace(/[\\%_]/g, '\\$&')}%`, len: prefix.length + 4 };
  const { rows } = await run(
    `SELECT MAX(NO) AS MAX_NO FROM (
       SELECT EXP_CLAIM_NO AS NO FROM EXPENSECLAIM
        WHERE EXP_CLAIM_NO LIKE :pattern ESCAPE '\\' AND LENGTH(EXP_CLAIM_NO) = :len
       UNION ALL
       SELECT EXP_CLAIM_NO FROM EXPENSECLAIMDET
        WHERE EXP_CLAIM_NO LIKE :pattern ESCAPE '\\' AND LENGTH(EXP_CLAIM_NO) = :len)`,
    binds
  );
  const serial = Number(str(rows[0] && rows[0].MAX_NO).slice(prefix.length));
  const next = Number.isInteger(serial) && serial > 0 ? serial + 1 : 1;
  if (next > 9999) throw Object.assign(new Error('Expense claim numbers for this month are exhausted'), { status: 409 });
  return `${prefix}${String(next).padStart(4, '0')}`;
}

// ---- Lookups --------------------------------------------------------------
async function loadEmployee(userId, companyCode) {
  const { rows } = await query(
    `SELECT EMP_NO, EMP_NAME, DESG_CODE FROM EMPLOYEE
      WHERE EMP_NO = :userId AND RETIRED = 'No' AND COMP_CD = :companyCode`,
    { userId, companyCode }
  );
  return rows[0] || null;
}

async function expenseHeads(companyCode) {
  const { rows } = await query(
    `SELECT GLA_CODE, GLA_DESC FROM GLACTDIR WHERE GLA_TRN = 'X' AND COMP_CD = :companyCode ORDER BY GLA_CODE`,
    { companyCode }
  );
  return rows;
}

// Travel advance of this employee joined with its travel request
// (legacy txtExpenseClaimAdvanceNo_TextChanged). `processedOnly` for linking.
const ADVANCE_SQL = `
  SELECT a.TRAVEL_ADV_NO, a.TRAVEL_ADV_DT, a.TRAVEL_REQ_NO, a.TRAVEL_RQ_DT, a.ADV_AMT, a.REASON,
         a.PAY_REF_NO, a.PAY_TYPE, a.PAY_REF_DATE, a.STATUS,
         t.FROM_DT, t.TO_DT, t.DEPARTURE_DT, t.NEW_PHONE,
         (SELECT MAX(c.EXP_CLAIM_NO) FROM EXPENSECLAIM c
           WHERE c.TRAVEL_ADV_NO = a.TRAVEL_ADV_NO AND c.COMP_CD = a.COMP_CD
             AND NVL(c.STATUS, 'Pending') <> 'Rejected') AS CLAIM_NO
    FROM TRAVELREQADV a
    LEFT JOIN TRAVELREQ t ON t.LVEAPP_NO = a.TRAVEL_REQ_NO AND t.COMP_CD = a.COMP_CD
   WHERE a.EMP_NO = :userId AND a.COMP_CD = :companyCode`;

async function findAdvance(advanceNo, userId, companyCode, processedOnly) {
  const { rows } = await query(
    `${ADVANCE_SQL} AND a.TRAVEL_ADV_NO = :advanceNo${processedOnly ? ` AND a.STATUS = 'Processed'` : ''}`,
    { advanceNo, userId, companyCode }
  );
  return rows[0] || null;
}

function toAdvance(r, dp) {
  return {
    advanceNo: str(r.TRAVEL_ADV_NO),
    advanceDate: ymd(r.TRAVEL_ADV_DT),
    amount: round(r.ADV_AMT, dp),
    reason: str(r.REASON),
    status: str(r.STATUS),
    payment: {
      type: str(r.PAY_TYPE) || null,
      typeName: PAY_TYPES[str(r.PAY_TYPE)] || null,
      refNo: str(r.PAY_REF_NO) || null,
      refDate: ymd(r.PAY_REF_DATE),
    },
    travelRequest: {
      requestNo: str(r.TRAVEL_REQ_NO),
      requestDate: ymd(r.TRAVEL_RQ_DT),
      fromDate: ymd(r.FROM_DT),
      toDate: ymd(r.TO_DT),
      departureDate: ymd(r.DEPARTURE_DT),
      newPhone: str(r.NEW_PHONE) || null,
    },
    claimedInClaimNo: str(r.CLAIM_NO) || null,
  };
}

// ---- Reads ----------------------------------------------------------------
async function findClaim(claimNo, userId, companyCode) {
  const { rows } = await query(
    `SELECT EXP_CLAIM_NO, EXP_CLAIM_DT, TRAVEL_TYPE, OTHER_DETAILS, TRAVEL_ADV_NO, TRAVEL_ADV_DT,
            TRAVEL_REQ_NO, TRAVEL_RQ_DT, STATUS, DESG_CODE,
            APPR1, STATUS1, SIGNDT1, APPR2, STATUS2, SIGNDT2, APPR3, STATUS3, SIGNDT3,
            APPR4, STATUS4, SIGNDT4, APPR5, STATUS5, SIGNDT5, UCODE, UDATE
       FROM EXPENSECLAIM
      WHERE EXP_CLAIM_NO = :claimNo AND EMP_NO = :userId AND COMP_CD = :companyCode`,
    { claimNo, userId, companyCode }
  );
  return rows[0] || null;
}

async function findLines(claimNo, userId, companyCode) {
  const { rows } = await query(
    `SELECT d.PK, d.EXP_DETAILS, d.EXP_HEAD, d.EXP_AMT, d.FILEPATH,
            (SELECT MAX(g.GLA_DESC) FROM GLACTDIR g
              WHERE g.GLA_CODE = d.EXP_HEAD AND g.GLA_TRN = 'X' AND g.COMP_CD = d.COMP_CD) AS GLA_DESC
       FROM EXPENSECLAIMDET d
      WHERE d.EXP_CLAIM_NO = :claimNo AND d.EMP_NO = :userId AND d.COMP_CD = :companyCode
      ORDER BY LENGTH(d.PK), d.PK`,
    { claimNo, userId, companyCode }
  );
  return rows;
}

async function claimView(claimNo, req) {
  const { userId, companyCode } = req.user;
  const h = await findClaim(claimNo, userId, companyCode);
  if (!h) return null;
  const [lineRows, dp] = await Promise.all([findLines(claimNo, userId, companyCode), currencyDecimals(companyCode)]);
  const advRow = str(h.TRAVEL_ADV_NO) ? await findAdvance(str(h.TRAVEL_ADV_NO), userId, companyCode, false) : null;

  const base = `${req.baseUrl}/ess/expense-claims/${encodeURIComponent(str(h.EXP_CLAIM_NO))}/lines`;
  const lines = lineRows.map((r) => {
    const filePath = str(r.FILEPATH);
    return {
      pk: str(r.PK),
      details: str(r.EXP_DETAILS),
      expenseHead: { code: str(r.EXP_HEAD), name: str(r.GLA_DESC) },
      amount: round(r.EXP_AMT, dp),
      fileName: filePath || null,
      documentUrl: filePath ? `${base}/${encodeURIComponent(str(r.PK))}/document` : null,
    };
  });

  // Legacy grvExpenseClaim_RowDataBound: total of lines; balance = advance - total
  // only when an advance is linked and its amount is > 0, else 0.
  const totalAmount = round(lines.reduce((s, l) => s + l.amount, 0), dp);
  const advanceAmount = advRow ? round(advRow.ADV_AMT, dp) : 0;
  const balanceAmount = str(h.TRAVEL_ADV_NO) && advanceAmount > 0 ? round(advanceAmount - totalAmount, dp) : 0;

  const approvers = [];
  for (let i = 1; i <= 5; i++) {
    if (str(h[`APPR${i}`])) {
      approvers.push({ level: i, empNo: str(h[`APPR${i}`]), status: str(h[`STATUS${i}`]), signedDate: ymd(h[`SIGNDT${i}`]) });
    }
  }

  return {
    claimNo: str(h.EXP_CLAIM_NO),
    claimDate: ymd(h.EXP_CLAIM_DT),
    type: str(h.TRAVEL_TYPE),
    description: str(h.OTHER_DETAILS),
    status: str(h.STATUS),
    advance: advRow
      ? toAdvance(advRow, dp)
      : str(h.TRAVEL_ADV_NO)
        ? { advanceNo: str(h.TRAVEL_ADV_NO), advanceDate: ymd(h.TRAVEL_ADV_DT), amount: 0,
            travelRequest: { requestNo: str(h.TRAVEL_REQ_NO), requestDate: ymd(h.TRAVEL_RQ_DT) } }
        : null,
    lines,
    noOfRecords: lines.length,
    totalAmount,
    advanceAmount,
    balanceAmount,
    currencyDecimals: dp,
    approvers,
    createdBy: str(h.UCODE),
    createdAt: h.UDATE instanceof Date ? h.UDATE.toISOString() : null,
  };
}

// GET /v1/ess/expense-claims/options
exports.options = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const [heads, dp, adv] = await Promise.all([
      expenseHeads(companyCode),
      currencyDecimals(companyCode),
      query(`${ADVANCE_SQL} AND a.STATUS = 'Processed' ORDER BY a.TRAVEL_ADV_NO`, { userId, companyCode }),
    ]);
    const now = today();
    res.json({
      success: true,
      data: {
        types: TYPES,
        defaultType: TYPES[0],
        claimDate: ymd(now),
        nextClaimNo: await nextClaimNo(query, companyCode, now), // preview; assigned on save
        expenseHeads: heads.map((r) => ({ code: str(r.GLA_CODE), name: str(r.GLA_DESC) })),
        // Own "Processed" travel advances; ones already used by a claim are flagged.
        travelAdvances: adv.rows.map((r) => toAdvance(r, dp)),
        payTypes: Object.entries(PAY_TYPES).map(([code, name]) => ({ code, name })),
        currencyDecimals: dp,
        detailsMaxLength: DETAILS_MAX,
        descriptionMaxLength: DESCRIPTION_MAX,
        document: { allowedExtensions: [...ALLOWED_EXT], maxBytes: MAX_FILE_BYTES },
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/expense-claims?status=pending|closed[&year=YYYY]
// pending = lnkExpClaimPending_Click; closed = lnkExpClaimClosed_Click (claims
// dated in the current year unless `year` is given).
exports.list = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const status = str(req.query.status || 'pending').toLowerCase();
    if (!['pending', 'closed'].includes(status)) return badRequest(res, 'status must be pending or closed');
    const binds = { userId, companyCode };
    let filter = `c.STATUS = 'Pending'`;
    if (status === 'closed') {
      const year = req.query.year === undefined ? new Date().getFullYear() : Number(req.query.year);
      if (!Number.isInteger(year) || year < 1900 || year > 9999) return badRequest(res, 'year must be a 4-digit year');
      filter = `c.STATUS = 'Closed' AND EXTRACT(YEAR FROM c.EXP_CLAIM_DT) = :year`;
      binds.year = year;
    }
    const [{ rows }, dp] = await Promise.all([
      query(
        `SELECT c.EXP_CLAIM_NO, c.EXP_CLAIM_DT, c.TRAVEL_TYPE, c.TRAVEL_ADV_NO, c.STATUS,
                (SELECT NVL(SUM(d.EXP_AMT), 0) FROM EXPENSECLAIMDET d
                  WHERE d.EXP_CLAIM_NO = c.EXP_CLAIM_NO AND d.COMP_CD = c.COMP_CD) AS TOTAL_AMT
           FROM EXPENSECLAIM c
          WHERE ${filter} AND c.EMP_NO = :userId AND c.COMP_CD = :companyCode
          ORDER BY c.EXP_CLAIM_DT DESC, c.EXP_CLAIM_NO DESC`,
        binds
      ),
      currencyDecimals(companyCode),
    ]);
    res.json({
      success: true,
      data: rows.map((r) => ({
        claimNo: str(r.EXP_CLAIM_NO),
        claimDate: ymd(r.EXP_CLAIM_DT),
        type: str(r.TRAVEL_TYPE),
        advanceNo: str(r.TRAVEL_ADV_NO) || null,
        status: str(r.STATUS),
        totalAmount: round(r.TOTAL_AMT, dp),
      })),
    });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/expense-claims/:claimNo
exports.get = async (req, res, next) => {
  try {
    const data = await claimView(str(req.params.claimNo).trim(), req);
    if (!data) return notFound(res);
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
};

// ---- Create ---------------------------------------------------------------
function readDocument(d, prefix, errors) {
  if (d === undefined || d === null) return null;
  const ext = path.extname(str(d.fileName)).toLowerCase();
  const b64 = str(d.contentBase64).replace(/^data:[^;]+;base64,/, '');
  if (!ALLOWED_EXT.has(ext)) {
    errors.push(`${prefix}.fileName must end with one of ${[...ALLOWED_EXT].join(', ')}`);
  } else if (!b64 || !/^[A-Za-z0-9+/\s]+=*$/.test(b64)) {
    errors.push(`${prefix}.contentBase64 must be base64 data`);
  } else {
    const bytes = Buffer.from(b64, 'base64');
    if (!bytes.length) errors.push(`${prefix} is empty`);
    else if (bytes.length > MAX_FILE_BYTES) errors.push(`${prefix} must be at most ${MAX_FILE_BYTES} bytes`);
    else return { ext, bytes };
  }
  return null;
}

async function saveDocument(userId, doc) {
  const dir = documentsDir();
  await fs.mkdir(dir, { recursive: true });
  const safeId = userId.replace(/[^A-Za-z0-9]/g, '');
  const name = `${FILE_PREFIX}${safeId}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}${doc.ext}`;
  await fs.writeFile(path.join(dir, name), doc.bytes, { flag: 'wx' });
  return name;
}

// Only removes files this API created, never legacy uploads.
async function removeDocument(fileName) {
  const name = path.basename(str(fileName));
  if (!name.startsWith(FILE_PREFIX)) return;
  await fs.unlink(path.join(documentsDir(), name)).catch(() => {});
}

// POST /v1/ess/expense-claims
// { type: "Travel Related" | "Other", claimDate?, advanceNo? (Travel Related),
//   description? (Other), lines: [{ details, expenseHeadCode?, amount,
//   document?: { fileName, contentBase64 } }] }
exports.create = async (req, res, next) => {
  const savedFiles = [];
  try {
    const body = req.body || {};
    const { userId, userName, companyCode } = req.user;
    const errors = [];

    const type = str(body.type || TYPES[0]).trim();
    if (!TYPES.includes(type)) errors.push('Select Travel Type Options (Travel Related or Other)');

    let claimDate = today();
    if (body.claimDate !== undefined && body.claimDate !== null && body.claimDate !== '') {
      claimDate = parseDate(body.claimDate);
      if (!claimDate) errors.push('claimDate must be YYYY-MM-DD or dd/MM/yyyy');
    }

    const advanceNo = type === 'Travel Related' ? str(body.advanceNo).trim().toUpperCase() : '';
    if (type === 'Travel Related' && !advanceNo) errors.push('Advance Number Cannot Be Null,Selected Option As Travel Related');

    const description = type === 'Other' ? str(body.description).trim() : '';
    if (description.length > DESCRIPTION_MAX) errors.push(`description must be at most ${DESCRIPTION_MAX} characters`);

    const lines = Array.isArray(body.lines) ? body.lines : [];
    if (!lines.length) errors.push('Add at least one expense line');
    if (lines.length > MAX_LINES) errors.push(`At most ${MAX_LINES} expense lines`);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const [emp, heads, dp] = await Promise.all([
      loadEmployee(userId, companyCode),
      expenseHeads(companyCode),
      currencyDecimals(companyCode),
    ]);
    if (!emp) return notFound(res, 'Employee not found');
    const headMap = new Map(heads.map((r) => [str(r.GLA_CODE).toUpperCase(), r]));

    const outLines = lines.map((l, i) => {
      const p = `lines[${i}]`;
      l = l || {};
      const details = str(l.details).trim();
      if (!details) errors.push(`${p}: Enter Expense Details`);
      else if (details.length > DETAILS_MAX) errors.push(`${p}: details must be at most ${DETAILS_MAX} characters`);

      const headCode = str(l.expenseHeadCode).trim().toUpperCase();
      if (headCode && !headMap.has(headCode)) errors.push(`${p}: Invalid Expense Head A/C`);

      const raw = l.amount === '' || l.amount === null || l.amount === undefined ? 0 : Number(l.amount);
      const amount = Number.isFinite(raw) ? round(raw, dp) : NaN;
      if (Number.isNaN(amount)) errors.push(`${p}: amount must be a number`);
      else if (amount <= 0) errors.push(`${p}: Enter Expense Amount`);

      const document = readDocument(l.document, `${p}.document`, errors);
      const head = headMap.get(headCode);
      return { details, headCode: head ? str(head.GLA_CODE) : null, amount, document };
    });

    let advance = null;
    if (type === 'Travel Related') {
      advance = await findAdvance(advanceNo, userId, companyCode, true);
      if (!advance) errors.push(`Invalid Travel Request Advance Code : ${advanceNo}`);
      else if (round(advance.ADV_AMT, dp) <= 0) errors.push('Advance Amount Cannot Be Null');
      else if (str(advance.CLAIM_NO)) {
        errors.push(`Travel Request Advance ${advanceNo} Is Already Claimed In Expense Claim ${str(advance.CLAIM_NO)}`);
      }
    }
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    for (const l of outLines) if (l.document) savedFiles.push((l.fileName = await saveDocument(userId, l.document)));

    const advDt = advance ? dateOrNull(advance.TRAVEL_ADV_DT) : null;
    const claimNo = await withTransaction(async (tx) => {
      const { rows: apprRows } = await tx(
        `SELECT APPR1, APPR2, APPR3, APPR4, APPR5 FROM DOCUMENTAPPROVAL WHERE DOC_CODE = :code`,
        { code: DOC_APPROVAL_CODE }
      );
      const appr = apprRows[0];

      // Serialise number generation so two saves can't take the same number.
      await tx(`LOCK TABLE EXPENSECLAIM IN EXCLUSIVE MODE`);
      const no = await nextClaimNo(tx, companyCode, claimDate);

      const binds = {
        no,
        claimDate,
        advNo: advance ? str(advance.TRAVEL_ADV_NO) : null,
        advDt,
        reqNo: advance ? str(advance.TRAVEL_REQ_NO) || null : null,
        reqDt: advance ? dateOrNull(advance.TRAVEL_RQ_DT) : null,
        userId,
        desgCode: str(emp.DESG_CODE) || null,
        type,
        description: description || null,
        companyCode,
        ucode: userName || userId,
      };
      for (let i = 1; i <= 5; i++) {
        binds[`appr${i}`] = appr ? str(appr[`APPR${i}`]) || null : null;
        binds[`st${i}`] = appr ? 'Pending' : null; // legacy: 'Pending' for all 5 levels when the doc code exists
      }
      await tx(
        `INSERT INTO EXPENSECLAIM
                (EXP_CLAIM_NO, EXP_CLAIM_DT, TRAVEL_ADV_NO, TRAVEL_ADV_DT, TRAVEL_REQ_NO, TRAVEL_RQ_DT,
                 EMP_NO, DESG_CODE, STATUS, TRAVEL_TYPE, OTHER_DETAILS,
                 APPR1, STATUS1, SIGNDT1, APPR2, STATUS2, SIGNDT2, APPR3, STATUS3, SIGNDT3,
                 APPR4, STATUS4, SIGNDT4, APPR5, STATUS5, SIGNDT5, COMP_CD, UCODE, UDATE)
         VALUES (:no, :claimDate, :advNo, :advDt, :reqNo, :reqDt,
                 :userId, :desgCode, 'Pending', :type, :description,
                 :appr1, :st1, NULL, :appr2, :st2, NULL, :appr3, :st3, NULL,
                 :appr4, :st4, NULL, :appr5, :st5, NULL, :companyCode, :ucode, SYSDATE)`,
        binds
      );

      // Legacy InsertEmployeeExpensesAmount: PK = claim no + running line number.
      for (let i = 0; i < outLines.length; i++) {
        const l = outLines[i];
        await tx(
          `INSERT INTO EXPENSECLAIMDET
                  (PK, EXP_CLAIM_NO, EXP_CLAIM_DT, TRAVEL_ADV_NO, TRAVEL_ADV_DT, EMP_NO,
                   EXP_DETAILS, EXP_HEAD, EXP_AMT, FILEPATH, COMP_CD, UCODE, UDATE)
           VALUES (:pk, :no, :claimDate, :advNo, :advDt, :userId,
                   :details, :head, :amount, :filePath, :companyCode, :ucode, SYSDATE)`,
          {
            pk: `${no}${i + 1}`,
            no,
            claimDate,
            advNo: binds.advNo,
            advDt,
            userId,
            details: l.details,
            head: l.headCode,
            amount: l.amount,
            filePath: l.fileName || null,
            companyCode,
            ucode: binds.ucode,
          }
        );
      }
      return no;
    });

    const data = await claimView(claimNo, req);
    res.status(201).json({ success: true, message: 'Expense Claim Saved Successfully', data });
  } catch (err) {
    for (const f of savedFiles) await removeDocument(f);
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    if (err && err.status === 409) return res.status(409).json({ success: false, message: err.message });
    next(err);
  }
};

// GET /v1/ess/expense-claims/:claimNo/lines/:pk/document
// Serves the file from DOCUMENTS_DIR; for files uploaded through the legacy page
// (its ~/Documents folder) set LEGACY_DOCUMENTS_URL to redirect there.
exports.document = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const { rows } = await query(
      `SELECT FILEPATH FROM EXPENSECLAIMDET
        WHERE EXP_CLAIM_NO = :claimNo AND PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode`,
      { claimNo: str(req.params.claimNo).trim(), pk: str(req.params.pk), userId, companyCode }
    );
    const fileName = rows[0] && path.basename(str(rows[0].FILEPATH).replace(/\\/g, '/'));
    if (!fileName) return notFound(res, 'Document not found');

    const filePath = path.join(documentsDir(), fileName);
    try {
      await fs.access(filePath);
    } catch {
      const legacy = (process.env.LEGACY_DOCUMENTS_URL || '').replace(/\/+$/, '');
      if (legacy) return res.redirect(`${legacy}/${encodeURIComponent(fileName)}`);
      return notFound(res, 'Document not found');
    }
    res.type(MIME[path.extname(fileName).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
};
