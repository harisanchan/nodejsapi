// Education Details ("Update Centre" -> Educational Details), ported from
// NDSCCentralESS/EmployeeSelfService1.aspx(.cs).
//
// Legacy                                                -> API
//   Page_Load: ddlQualifcationDetails (ACCADEMICMAST),   -> GET    /v1/ess/education/options
//   ddlYearDetails (1990 .. this year)
//   RetreivingGridViewEducation() (EMPEDU grid)          -> GET    /v1/ess/education
//   btnInsert / btnOk ("Add Record", certificate upload)  -> POST   /v1/ess/education
//   btnEdit                                              -> PUT    /v1/ess/education/:pk
//   btnDelete                                            -> DELETE /v1/ess/education/:pk
//   "~/Documents/" + FILEPATH link                       -> GET    /v1/ess/education/:pk/document
//
// The legacy page never saved education rows: "Ok" only added them to the
// on-screen grid, the "Update" button wrote the employment-history grid to
// EMPHIS instead, and "Delete" was empty. The API writes EMPEDU directly.
//
// Certificates are sent as base64 in JSON ({ fileName, contentBase64 }) and
// stored in DOCUMENTS_DIR (default ./uploads/documents) under a generated name,
// which is what EMPEDU.FILEPATH holds.
const fs = require('fs/promises');
const path = require('path');
const { query } = require('../config/db');
const { str } = require('../utils/format');

const FIRST_YEAR = 1990; // legacy ddlYearDetails starts at 1990
const UNIVERSITY_MAX = 50; // legacy txtUniversityDetails MaxLength
const MAX_FILE_BYTES = Number(process.env.EDU_DOC_MAX_BYTES) || 5 * 1024 * 1024;
const ALLOWED_EXT = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.doc', '.docx']);
const MIME = {
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
};

const documentsDir = () => path.resolve(process.env.DOCUMENTS_DIR || path.join(__dirname, '../../uploads/documents'));

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}

// ---- PK generation --------------------------------------------------------
// EMPEDU.PK has no sequence in the legacy code. Its type is read once from the
// data dictionary: NUMBER -> MAX(PK)+1, otherwise text -> "<empNo>-<n>".
let pkIsNumberPromise;
function pkIsNumber() {
  if (!pkIsNumberPromise) {
    pkIsNumberPromise = query(
      `SELECT MAX(DATA_TYPE) AS DATA_TYPE FROM ALL_TAB_COLUMNS
        WHERE TABLE_NAME = 'EMPEDU' AND COLUMN_NAME = 'PK'`
    )
      .then(({ rows }) => str(rows[0]?.DATA_TYPE).toUpperCase() === 'NUMBER')
      .catch((err) => {
        pkIsNumberPromise = undefined;
        throw err;
      });
  }
  return pkIsNumberPromise;
}

async function nextPk(userId) {
  if (await pkIsNumber()) {
    const { rows } = await query(`SELECT NVL(MAX(PK), 0) + 1 AS NEXT_PK FROM EMPEDU`);
    return Number(rows[0].NEXT_PK);
  }
  const { rows } = await query(
    `SELECT PK FROM EMPEDU WHERE PK LIKE :prefix ESCAPE '\\'`,
    { prefix: `${userId.replace(/[\\%_]/g, '\\$&')}-%` }
  );
  const used = rows.map((r) => Number(str(r.PK).slice(userId.length + 1))).filter(Number.isInteger);
  return `${userId}-${(used.length ? Math.max(...used) : 0) + 1}`;
}

// ---- Validation -----------------------------------------------------------
async function qualificationName(code) {
  const { rows } = await query(`SELECT ACCAD_DESC FROM ACCADEMICMAST WHERE ACCAD_CODE = :code`, { code });
  return rows.length ? str(rows[0].ACCAD_DESC) : null;
}

// Validates body fields; `partial` allows any of them to be missing (PUT).
async function readFields(body, partial) {
  const errors = [];
  const out = {};
  const maxYear = new Date().getFullYear();

  if (body.year !== undefined || !partial) {
    const year = Number(body.year);
    if (!Number.isInteger(year) || year < FIRST_YEAR || year > maxYear) {
      errors.push(`year must be ${FIRST_YEAR}-${maxYear}`);
    } else out.year = String(year);
  }
  if (body.qualificationCode !== undefined || !partial) {
    const code = str(body.qualificationCode).trim();
    if (!code || code === '0') errors.push('qualificationCode is required');
    else if (!(await qualificationName(code))) errors.push('qualificationCode is not a valid qualification');
    else out.qualificationCode = code;
  }
  if (body.university !== undefined || !partial) {
    const university = str(body.university).trim();
    if (!university) errors.push('university is required');
    else if (university.length > UNIVERSITY_MAX) errors.push(`university must be at most ${UNIVERSITY_MAX} characters`);
    else out.university = university;
  }
  if (body.document !== undefined && body.document !== null) {
    const d = body.document;
    const ext = path.extname(str(d.fileName)).toLowerCase();
    const b64 = str(d.contentBase64).replace(/^data:[^;]+;base64,/, '');
    if (!ALLOWED_EXT.has(ext)) {
      errors.push(`document.fileName must end with one of ${[...ALLOWED_EXT].join(', ')}`);
    } else if (!b64 || !/^[A-Za-z0-9+/\s]+=*$/.test(b64)) {
      errors.push('document.contentBase64 must be base64 data');
    } else {
      const bytes = Buffer.from(b64, 'base64');
      if (!bytes.length) errors.push('document is empty');
      else if (bytes.length > MAX_FILE_BYTES) errors.push(`document must be at most ${MAX_FILE_BYTES} bytes`);
      else out.document = { ext, bytes };
    }
  }
  return { errors, out };
}

// ---- Files ----------------------------------------------------------------
async function saveDocument(userId, doc) {
  const dir = documentsDir();
  await fs.mkdir(dir, { recursive: true });
  const safeId = userId.replace(/[^A-Za-z0-9]/g, '');
  const name = `EDU_${safeId}_${Date.now().toString(36)}${doc.ext}`;
  await fs.writeFile(path.join(dir, name), doc.bytes, { flag: 'wx' });
  return name;
}

// Only removes files this API created (EDU_ prefix), never legacy uploads.
async function removeDocument(fileName) {
  const name = path.basename(str(fileName));
  if (!name.startsWith('EDU_')) return;
  await fs.unlink(path.join(documentsDir(), name)).catch(() => {});
}

// ---- Reads ----------------------------------------------------------------
function toItem(r, baseUrl) {
  const pk = str(r.PK);
  const filePath = str(r.FILEPATH);
  return {
    pk,
    year: Number(r.YEAR) || str(r.YEAR),
    qualificationCode: str(r.ACCAD_CODE),
    qualification: str(r.ACCAD_DESC),
    university: str(r.UNIVERSITY),
    fileName: filePath || null,
    documentUrl: filePath ? `${baseUrl}/ess/education/${encodeURIComponent(pk)}/document` : null,
  };
}

async function findOne(pk, userId, companyCode) {
  const { rows } = await query(
    `SELECT a.PK, a.YEAR, a.UNIVERSITY, a.ACCAD_CODE, a.FILEPATH, b.ACCAD_DESC
       FROM EMPEDU a
       LEFT JOIN ACCADEMICMAST b ON b.ACCAD_CODE = a.ACCAD_CODE
      WHERE a.PK = :pk AND a.EMP_NO = :userId AND a.COMP_CD = :companyCode`,
    { pk, userId, companyCode }
  );
  return rows[0] || null;
}

// GET /v1/ess/education/options
exports.options = async (req, res, next) => {
  try {
    const { rows } = await query(`SELECT ACCAD_CODE, ACCAD_DESC FROM ACCADEMICMAST ORDER BY ACCAD_DESC`);
    const years = [];
    for (let y = new Date().getFullYear(); y >= FIRST_YEAR; y--) years.push(y);
    res.json({
      success: true,
      data: {
        qualifications: rows.map((r) => ({ code: str(r.ACCAD_CODE), name: str(r.ACCAD_DESC) })),
        years,
        universityMaxLength: UNIVERSITY_MAX,
        document: { allowedExtensions: [...ALLOWED_EXT], maxBytes: MAX_FILE_BYTES },
      },
    });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/education
exports.list = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    // Legacy used an inner join, which hid rows with an unknown qualification.
    const { rows } = await query(
      `SELECT a.PK, a.YEAR, a.UNIVERSITY, a.ACCAD_CODE, a.FILEPATH, b.ACCAD_DESC
         FROM EMPEDU a
         LEFT JOIN ACCADEMICMAST b ON b.ACCAD_CODE = a.ACCAD_CODE
        WHERE a.EMP_NO = :userId AND a.COMP_CD = :companyCode
        ORDER BY a.YEAR, a.PK`,
      { userId, companyCode }
    );
    res.json({ success: true, data: rows.map((r) => toItem(r, req.baseUrl)) });
  } catch (err) {
    next(err);
  }
};

// POST /v1/ess/education  { year, qualificationCode, university, document?: { fileName, contentBase64 } }
exports.create = async (req, res, next) => {
  let savedFile;
  try {
    const { errors, out } = await readFields(req.body || {}, false);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, companyCode } = req.user;
    if (out.document) savedFile = await saveDocument(userId, out.document);

    // One retry in case another request took the same PK in between.
    let pk;
    for (let attempt = 0; ; attempt++) {
      pk = await nextPk(userId);
      try {
        await query(
          `INSERT INTO EMPEDU (PK, EMP_NO, YEAR, UNIVERSITY, ACCAD_CODE, FILEPATH, COMP_CD)
           VALUES (:pk, :userId, :year, :university, :code, :filePath, :companyCode)`,
          {
            pk,
            userId,
            year: out.year,
            university: out.university,
            code: out.qualificationCode,
            filePath: savedFile || null,
            companyCode,
          }
        );
        break;
      } catch (err) {
        if (err.errorNum === 1 && attempt === 0) continue; // ORA-00001 unique constraint
        throw err;
      }
    }

    const row = await findOne(pk, userId, companyCode);
    res.status(201).json({ success: true, message: 'Education Details Added Successfully', data: toItem(row, req.baseUrl) });
  } catch (err) {
    if (savedFile) await removeDocument(savedFile);
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// PUT /v1/ess/education/:pk  (any of year, qualificationCode, university, document;
// "document": null removes the attached certificate)
exports.update = async (req, res, next) => {
  let savedFile;
  try {
    const body = req.body || {};
    const { errors, out } = await readFields(body, true);
    if (errors.length) return badRequest(res, errors.join('; '), errors);

    const { userId, companyCode } = req.user;
    const existing = await findOne(req.params.pk, userId, companyCode);
    if (!existing) return res.status(404).json({ success: false, message: 'Education record not found' });

    const sets = [];
    const binds = { pk: req.params.pk, userId, companyCode };
    if (out.year !== undefined) { sets.push('YEAR = :year'); binds.year = out.year; }
    if (out.qualificationCode !== undefined) { sets.push('ACCAD_CODE = :code'); binds.code = out.qualificationCode; }
    if (out.university !== undefined) { sets.push('UNIVERSITY = :university'); binds.university = out.university; }
    const replacingFile = out.document || body.document === null;
    if (out.document) savedFile = await saveDocument(userId, out.document);
    if (replacingFile) { sets.push('FILEPATH = :filePath'); binds.filePath = savedFile || null; }
    if (!sets.length) return badRequest(res, 'No fields to update');

    await query(
      `UPDATE EMPEDU SET ${sets.join(', ')}
        WHERE PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode`,
      binds
    );
    if (replacingFile) await removeDocument(existing.FILEPATH);

    const row = await findOne(req.params.pk, userId, companyCode);
    res.json({ success: true, message: 'Education Details Updated Successfully', data: toItem(row, req.baseUrl) });
  } catch (err) {
    if (savedFile) await removeDocument(savedFile);
    if (err && err.errorNum === 12899) return badRequest(res, 'A value is too long for its field');
    next(err);
  }
};

// DELETE /v1/ess/education/:pk
exports.remove = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const existing = await findOne(req.params.pk, userId, companyCode);
    if (!existing) return res.status(404).json({ success: false, message: 'Education record not found' });

    await query(`DELETE FROM EMPEDU WHERE PK = :pk AND EMP_NO = :userId AND COMP_CD = :companyCode`, {
      pk: req.params.pk,
      userId,
      companyCode,
    });
    await removeDocument(existing.FILEPATH);
    res.json({ success: true, message: 'Education Details Deleted Successfully' });
  } catch (err) {
    next(err);
  }
};

// GET /v1/ess/education/:pk/document
// Serves the file from DOCUMENTS_DIR. Certificates uploaded through the legacy
// web page live in its ~/Documents folder; set LEGACY_DOCUMENTS_URL (e.g.
// https://server/NDSC/Documents) to redirect to those when not found locally.
exports.document = async (req, res, next) => {
  try {
    const { userId, companyCode } = req.user;
    const row = await findOne(req.params.pk, userId, companyCode);
    const fileName = row && path.basename(str(row.FILEPATH));
    if (!fileName) return res.status(404).json({ success: false, message: 'Document not found' });

    const filePath = path.join(documentsDir(), fileName);
    try {
      await fs.access(filePath);
    } catch {
      const legacy = (process.env.LEGACY_DOCUMENTS_URL || '').replace(/\/+$/, '');
      if (legacy) return res.redirect(`${legacy}/${encodeURIComponent(fileName)}`);
      return res.status(404).json({ success: false, message: 'Document not found' });
    }
    res.type(MIME[path.extname(fileName).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/"/g, '')}"`);
    res.sendFile(filePath);
  } catch (err) {
    next(err);
  }
};
