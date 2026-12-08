// Helpers shared by the "Task" box controllers (tasks.js, messages.js, thingsToDo.js).
const { str } = require('./format');

// Legacy status values (rbtnTaskToTeamStatus, ddlTtdStatus, TASKMESSAGE.STATUS).
const STATUSES = ['Pending', 'Closed'];

function badRequest(res, message, errors) {
  return res.status(400).json({ success: false, message, ...(errors && { errors }) });
}

function notFound(res, message) {
  return res.status(404).json({ success: false, message });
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

// Case-insensitive match against a list of allowed values; returns the canonical value or null.
function pick(value, allowed) {
  const s = str(value).trim().toLowerCase();
  return allowed.find((a) => a.toLowerCase() === s) || null;
}

// TASKTEAM.PK / TASKMESSAGE.PK are not unique in the legacy data (grid row
// numbers / "<empNo><n>"), so rows are addressed by ROWID. It is exposed as a
// URL-safe id ("+" -> "-", "/" -> "_").
const encodeRowId = (rid) => str(rid).replace(/\+/g, '-').replace(/\//g, '_');
function decodeRowId(id) {
  const s = str(id).trim();
  if (!/^[A-Za-z0-9_-]{18}$/.test(s)) return null; // extended ROWID is 18 base64 chars
  return s.replace(/-/g, '+').replace(/_/g, '/');
}

module.exports = { STATUSES, badRequest, notFound, parseDate, today, pick, encodeRowId, decodeRowId };
