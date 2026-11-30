// Report periods as inclusive calendar dates (YYYY-MM-DD) in a timezone. Sales/order data is stored
// per calendar day (@db.Date, Indian day), so a period is a range of days, never a clock-time window.
// Stored on ReportRun as UTC midnight of the first and last day (the @db.Date convention).

export const DEFAULT_TZ = process.env.REPORT_DEFAULT_TIMEZONE || "Asia/Kolkata";
export const MAX_RANGE_DAYS = Number(process.env.REPORT_MAX_RANGE_DAYS ?? 400);

export interface Period { from: string; to: string; timezone: string }

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function isValidTimezone(tz: string) {
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; }
}

/** Calendar date of `at` in `tz`, as YYYY-MM-DD. */
export function localDate(at: Date, tz: string) {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(at);
  const g = (t: string) => p.find((x) => x.type === t)!.value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}

export const toUtcDate = (d: string) => new Date(`${d}T00:00:00.000Z`);
export const addDays = (d: string, n: number) => new Date(toUtcDate(d).getTime() + n * 86_400_000).toISOString().slice(0, 10);
const weekday = (d: string) => toUtcDate(d).getUTCDay(); // 0 Sun … 6 Sat

/** Validates a requested range: real dates, from ≤ to, not in the future, at most MAX_RANGE_DAYS. */
export function validatePeriod(from: string, to: string, tz = DEFAULT_TZ, now = new Date()): Period {
  if (!isValidTimezone(tz)) throw new RangeError(`Unknown timezone "${tz}"`);
  if (!ISO.test(from) || !ISO.test(to) || Number.isNaN(toUtcDate(from).getTime()) || Number.isNaN(toUtcDate(to).getTime()) || toUtcDate(from).toISOString().slice(0, 10) !== from || toUtcDate(to).toISOString().slice(0, 10) !== to)
    throw new RangeError("Dates must be YYYY-MM-DD");
  if (from > to) throw new RangeError("Start date is after end date");
  if (from > localDate(now, tz)) throw new RangeError("Start date is in the future");
  const days = (toUtcDate(to).getTime() - toUtcDate(from).getTime()) / 86_400_000 + 1;
  if (days > MAX_RANGE_DAYS) throw new RangeError(`A report can cover at most ${MAX_RANGE_DAYS} days`);
  return { from, to, timezone: tz };
}

export type ScheduleType = "daily" | "weekly" | "monthly" | "custom";

/**
 * The period a scheduled run covers, given when it runs:
 * daily → yesterday; weekly → previous Monday–Sunday; monthly → previous calendar month;
 * custom → yesterday (custom cron schedules report the last full day).
 */
export function periodFor(type: ScheduleType, runAt: Date, tz = DEFAULT_TZ): Period {
  const today = localDate(runAt, tz);
  if (type === "weekly") {
    const sinceMonday = (weekday(today) + 6) % 7; // Monday → 0
    const thisMonday = addDays(today, -sinceMonday);
    return { from: addDays(thisMonday, -7), to: addDays(thisMonday, -1), timezone: tz };
  }
  if (type === "monthly") {
    const [y, m] = today.split("-").map(Number);
    const first = `${y}-${String(m).padStart(2, "0")}-01`;
    const prevLast = addDays(first, -1);
    return { from: `${prevLast.slice(0, 7)}-01`, to: prevLast, timezone: tz };
  }
  const y = addDays(today, -1);
  return { from: y, to: y, timezone: tz };
}

/** Human label: "27 Nov 2026", "16 Nov 2026 to 22 Nov 2026", "November 2026". */
export function periodLabel(p: Pick<Period, "from" | "to">) {
  const f = (d: string, o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", ...o }).format(toUtcDate(d));
  if (p.from === p.to) return f(p.from, { day: "2-digit", month: "short", year: "numeric" });
  if (p.from.endsWith("-01") && addDays(p.to, 1).endsWith("-01") && p.from.slice(0, 7) === p.to.slice(0, 7)) return f(p.from, { month: "long", year: "numeric" });
  return `${f(p.from, { day: "2-digit", month: "short", year: "numeric" })} to ${f(p.to, { day: "2-digit", month: "short", year: "numeric" })}`;
}
