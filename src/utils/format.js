// Small value helpers shared by the ESS controllers.

const str = (v) => (v === null || v === undefined ? '' : String(v));
const num = (v) => (v === null || v === undefined || v === '' ? 0 : Number(v));

// Oracle DATE -> "YYYY-MM-DD" using local getters, so a date at local midnight
// is not shifted a day by a UTC conversion.
function ymd(v) {
  if (!(v instanceof Date) || Number.isNaN(v.getTime())) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${v.getFullYear()}-${p(v.getMonth() + 1)}-${p(v.getDate())}`;
}

module.exports = { str, num, ymd };
