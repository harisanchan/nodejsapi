// "Month & Year Selection" (From Month/Year, To Month/Year) shared by the ESS
// history reports. Legacy dropdowns: months 1-12, years 2017 .. next year.

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const FIRST_YEAR = 2017;

const yrmon = (year, month) => `${year}${String(month).padStart(2, '0')}`;
const monthLabel = (year, month) => `${MONTHS[month - 1].slice(0, 3)}-${year}`;
const monthName = (month) => (month >= 1 && month <= 12 ? MONTHS[month - 1] : '');

// Options for the search fields, defaulting to the current month.
function periodOptions() {
  const now = new Date();
  const years = [];
  for (let y = FIRST_YEAR; y <= now.getFullYear() + 1; y++) years.push(y);
  return {
    months: MONTHS.map((name, i) => ({ value: i + 1, name })),
    years,
    defaults: {
      fromMonth: now.getMonth() + 1,
      fromYear: now.getFullYear(),
      toMonth: now.getMonth() + 1,
      toYear: now.getFullYear(),
    },
  };
}

// Reads and validates fromMonth/fromYear/toMonth/toYear from the query string.
// Returns { error } or the period, including:
//   fromYrmon / toYrmon  "YYYYMM" strings
//   fromDate             first day of the from-month (local time)
//   toDateExclusive      first day of the month after the to-month
//   label                "Dec-2026 To Dec-2026"
function readPeriod(q) {
  const now = new Date();
  const maxYear = now.getFullYear() + 1;
  const pick = (name, fallback) => (q[name] === undefined || q[name] === '' ? fallback : Number(q[name]));
  const p = {
    fromMonth: pick('fromMonth', now.getMonth() + 1),
    fromYear: pick('fromYear', now.getFullYear()),
    toMonth: pick('toMonth', now.getMonth() + 1),
    toYear: pick('toYear', now.getFullYear()),
  };
  for (const k of ['fromMonth', 'toMonth']) {
    if (!Number.isInteger(p[k]) || p[k] < 1 || p[k] > 12) return { error: `${k} must be 1-12` };
  }
  for (const k of ['fromYear', 'toYear']) {
    if (!Number.isInteger(p[k]) || p[k] < FIRST_YEAR || p[k] > maxYear) {
      return { error: `${k} must be ${FIRST_YEAR}-${maxYear}` };
    }
  }
  const fromYrmon = yrmon(p.fromYear, p.fromMonth);
  const toYrmon = yrmon(p.toYear, p.toMonth);
  if (Number(fromYrmon) > Number(toYrmon)) {
    return { error: 'From Year & Month Cannot Be Greater Than To Year & Month' };
  }
  return {
    ...p,
    fromYrmon,
    toYrmon,
    fromDate: new Date(p.fromYear, p.fromMonth - 1, 1),
    toDateExclusive: new Date(p.toYear, p.toMonth, 1),
    label: `${monthLabel(p.fromYear, p.fromMonth)} To ${monthLabel(p.toYear, p.toMonth)}`,
  };
}

module.exports = { MONTHS, monthName, periodOptions, readPeriod };
