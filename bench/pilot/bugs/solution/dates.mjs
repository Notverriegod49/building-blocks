/** All functions take and return UTC dates as "YYYY-MM-DD". */
const DAY = 86400000;
const parse = (text) => new Date(text + "T00:00:00Z");
const format = (date) => date.toISOString().slice(0, 10);

/** Adds months, which can be negative. A day the target month doesn't have becomes its last day. */
export function addMonths(text, months) {
  const date = parse(text);
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + months);
  const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
  date.setUTCDate(Math.min(day, last));
  return format(date);
}

/** Days from Monday to Friday between two dates, both included. 0 when `to` is before `from`. */
export function workdays(from, to) {
  let count = 0;
  for (let time = parse(from).getTime(); time <= parse(to).getTime(); time += DAY) {
    const day = new Date(time).getUTCDay();
    if (day !== 0 && day !== 6) count++;
  }
  return count;
}

/** ISO 8601 week such as "2026-W01". Weeks start on Monday, and week 1 holds the year's first Thursday. The year is the one the week belongs to. */
export function isoWeek(text) {
  const date = parse(text);
  date.setUTCDate(date.getUTCDate() + 4 - (date.getUTCDay() || 7));
  const start = Date.UTC(date.getUTCFullYear(), 0, 1);
  const week = Math.floor((date.getTime() - start) / DAY / 7) + 1;
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}
