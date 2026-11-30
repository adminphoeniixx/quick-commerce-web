import { describe, expect, it } from "vitest";
import { localDate, periodFor, periodLabel, validatePeriod } from "./period";
import { cronFor, executionKey, nextRunAt, validateCron } from "./schedule";

describe("periods", () => {
  it("uses the calendar day in the timezone, not UTC", () => {
    // 27 Nov 20:00 UTC = 28 Nov 01:30 IST
    expect(localDate(new Date("2026-11-27T20:00:00Z"), "Asia/Kolkata")).toBe("2026-11-28");
    expect(localDate(new Date("2026-11-27T20:00:00Z"), "UTC")).toBe("2026-11-27");
  });
  it("daily = yesterday, weekly = previous Mon–Sun, monthly = previous month (IST)", () => {
    const runAt = new Date("2026-12-01T02:30:00Z"); // Tue 1 Dec 08:00 IST
    expect(periodFor("daily", runAt, "Asia/Kolkata")).toMatchObject({ from: "2026-11-30", to: "2026-11-30" });
    expect(periodFor("weekly", runAt, "Asia/Kolkata")).toMatchObject({ from: "2026-11-23", to: "2026-11-29" });
    expect(periodFor("monthly", runAt, "Asia/Kolkata")).toMatchObject({ from: "2026-11-01", to: "2026-11-30" });
    expect(periodFor("monthly", new Date("2026-03-01T03:00:00Z"), "Asia/Kolkata")).toMatchObject({ from: "2026-02-01", to: "2026-02-28" });
    // Monday run: last week is Mon..Sun before it
    expect(periodFor("weekly", new Date("2026-11-30T02:30:00Z"), "Asia/Kolkata")).toMatchObject({ from: "2026-11-23", to: "2026-11-29" });
  });
  it("validates ranges", () => {
    const now = new Date("2026-11-28T10:00:00Z");
    expect(validatePeriod("2026-11-01", "2026-11-27", "Asia/Kolkata", now)).toMatchObject({ from: "2026-11-01" });
    expect(() => validatePeriod("2026-11-27", "2026-11-01", "Asia/Kolkata", now)).toThrow(/after/);
    expect(() => validatePeriod("2026-02-30", "2026-03-01", "Asia/Kolkata", now)).toThrow(/YYYY-MM-DD/);
    expect(() => validatePeriod("2026-12-05", "2026-12-06", "Asia/Kolkata", now)).toThrow(/future/);
    expect(() => validatePeriod("2020-01-01", "2026-11-01", "Asia/Kolkata", now)).toThrow(/at most/);
    expect(() => validatePeriod("2026-11-01", "2026-11-02", "Mars/Base", now)).toThrow(/timezone/);
  });
  it("labels periods", () => {
    expect(periodLabel({ from: "2026-11-27", to: "2026-11-27" })).toBe("27 Nov 2026");
    expect(periodLabel({ from: "2026-11-01", to: "2026-11-30" })).toBe("November 2026");
    expect(periodLabel({ from: "2026-11-16", to: "2026-11-22" })).toBe("16 Nov 2026 to 22 Nov 2026");
  });
});

describe("schedules", () => {
  it("builds cron per type and validates it", () => {
    expect(cronFor("daily", "08:30")).toBe("30 8 * * *");
    expect(cronFor("weekly", "07:05")).toBe("5 7 * * 1");
    expect(cronFor("monthly")).toBe("0 8 1 * *");
    expect(() => cronFor("daily", "25:00")).toThrow();
    expect(() => cronFor("custom", "08:00", "")).toThrow();
    expect(() => validateCron("* * * * *")).toThrow(/once an hour/);
    expect(() => validateCron("0 8 * *")).toThrow(/5 fields/);
    expect(() => validateCron("0 8 * * 1", "Nowhere/X")).toThrow(/timezone/);
    expect(() => validateCron("0 8 * * 1")).not.toThrow();
  });
  it("computes the next run in the schedule's timezone, with start/end bounds", () => {
    const after = new Date("2026-11-28T10:00:00Z"); // Sat 15:30 IST
    expect(nextRunAt("0 8 * * *", "Asia/Kolkata", after)!.toISOString()).toBe("2026-11-29T02:30:00.000Z");
    expect(nextRunAt("0 8 * * 1", "Asia/Kolkata", after)!.toISOString()).toBe("2026-11-30T02:30:00.000Z");
    expect(nextRunAt("0 8 * * *", "UTC", after)!.toISOString()).toBe("2026-11-29T08:00:00.000Z");
    expect(nextRunAt("0 8 * * *", "Asia/Kolkata", after, { startAt: new Date("2026-12-10T00:00:00Z") })!.toISOString()).toBe("2026-12-10T02:30:00.000Z");
    expect(nextRunAt("0 8 * * *", "Asia/Kolkata", after, { endAt: new Date("2026-11-28T23:00:00Z") })).toBeNull();
  });
  it("execution key is per schedule and period", () => {
    expect(executionKey(5n, { from: "2026-11-27", to: "2026-11-27" })).toBe("sched:5:2026-11-27:2026-11-27");
  });
});
