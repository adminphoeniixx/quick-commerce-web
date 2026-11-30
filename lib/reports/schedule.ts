// Schedule timing: cron per schedule type, next run in the schedule's timezone, and the execution key
// that makes one schedule × one period run at most once (scheduler restarts, two workers, edits).
//
// Missed runs (worker down at the time): the next tick runs the schedule ONCE for the most recent
// period, then moves nextRunAt forward from now. Older missed periods are not back-filled; generate
// them by hand from Reports if needed.
import cronParser from "cron-parser";
import { DEFAULT_TZ, isValidTimezone, periodFor, type Period, type ScheduleType } from "./period";

export const SCHEDULE_TYPES: ScheduleType[] = ["daily", "weekly", "monthly", "custom"];

/** Default cron for a type at hh:mm local time: daily = every morning, weekly = Monday, monthly = the 1st. */
export function cronFor(type: ScheduleType, time = "08:00", custom?: string | null) {
  if (type === "custom") {
    if (!custom?.trim()) throw new RangeError("A custom schedule needs a cron expression");
    return custom.trim();
  }
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!m) throw new RangeError("Time must be HH:MM (24h)");
  const [h, mi] = [Number(m[1]), Number(m[2])];
  return type === "daily" ? `${mi} ${h} * * *` : type === "weekly" ? `${mi} ${h} * * 1` : `${mi} ${h} 1 * *`;
}

/** Throws a RangeError for an invalid cron or timezone; also refuses runs more often than hourly. */
export function validateCron(cron: string, tz = DEFAULT_TZ) {
  if (!isValidTimezone(tz)) throw new RangeError(`Unknown timezone "${tz}"`);
  if (cron.trim().split(/\s+/).length !== 5) throw new RangeError("Cron must have 5 fields: minute hour day month weekday");
  let it;
  try { it = cronParser.parseExpression(cron, { tz }); } catch (e) { throw new RangeError(`Invalid cron: ${(e as Error).message}`); }
  const a = it.next().toDate().getTime(), b = it.next().toDate().getTime();
  if (b - a < 60 * 60_000) throw new RangeError("A report schedule may run at most once an hour");
}

/** Next run strictly after `after`, in the schedule's timezone; null once past endAt. */
export function nextRunAt(cron: string, tz: string, after: Date, bounds: { startAt?: Date | null; endAt?: Date | null } = {}): Date | null {
  const from = bounds.startAt && bounds.startAt > after ? new Date(bounds.startAt.getTime() - 1000) : after;
  const next = cronParser.parseExpression(cron, { tz, currentDate: from }).next().toDate();
  return bounds.endAt && next > bounds.endAt ? null : next;
}

/** Unique per schedule and covered period: the same period never produces a second report or email. */
export const executionKey = (scheduleId: bigint | string, p: Pick<Period, "from" | "to">) => `sched:${scheduleId}:${p.from}:${p.to}`;

export function scheduledPeriod(type: string, runAt: Date, tz: string) {
  return periodFor((SCHEDULE_TYPES as string[]).includes(type) ? (type as ScheduleType) : "custom", runAt, tz);
}
