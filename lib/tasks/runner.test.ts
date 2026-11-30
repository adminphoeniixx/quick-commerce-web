import { describe, expect, it } from "vitest";
import { backoffMs, isRetryable, runTaskGraph, TaskError, withRetry, withTimeout } from "./runner";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("runTaskGraph", () => {
  it("runs independent tasks in parallel under the cap and dependents after their dependencies", async () => {
    const log: string[] = [];
    let running = 0, peak = 0;
    const t = (id: string, ms: number, dependsOn?: string[]) => ({ id, dependsOn, run: async () => { running++; peak = Math.max(peak, running); log.push(`start ${id}`); await wait(ms); log.push(`end ${id}`); running--; return id; } });
    const res = await runTaskGraph([t("a", 30), t("b", 30), t("c", 30), t("d", 5, ["a", "b"]), t("e", 5, ["d"])], 2);
    expect(res.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "fulfilled", "fulfilled"]);
    expect(peak).toBe(2);
    expect(log.indexOf("start d")).toBeGreaterThan(Math.max(log.indexOf("end a"), log.indexOf("end b")));
    expect(log.indexOf("start e")).toBeGreaterThan(log.indexOf("end d"));
  });
  it("a failure stops only the tasks that depend on it", async () => {
    const res = await runTaskGraph([
      { id: "report", run: async () => { throw new Error("db down"); } },
      { id: "email", dependsOn: ["report"], run: async () => "sent" },
      { id: "archive", dependsOn: ["email"], run: async () => "ok" },
      { id: "other", run: async () => "fine" },
    ], 4);
    expect(res.map((r) => [r.id, r.status])).toEqual([["report", "rejected"], ["email", "skipped"], ["archive", "skipped"], ["other", "fulfilled"]]);
  });
  it("rejects cycles and unknown dependencies", async () => {
    await expect(runTaskGraph([{ id: "a", dependsOn: ["b"], run: async () => 1 }, { id: "b", dependsOn: ["a"], run: async () => 1 }], 2)).rejects.toThrow(/cycle/);
    await expect(runTaskGraph([{ id: "a", dependsOn: ["x"], run: async () => 1 }], 2)).rejects.toThrow(/unknown/);
  });
  it("handles an empty graph", async () => { expect(await runTaskGraph([], 3)).toEqual([]); });
});

describe("withRetry", () => {
  it("retries retryable errors with exponential backoff, then succeeds", async () => {
    const delays: number[] = [];
    let n = 0;
    const v = await withRetry(async () => { if (++n < 3) throw Object.assign(new Error("reset"), { code: "ECONNRESET" }); return "ok"; },
      { maxAttempts: 5, baseDelayMs: 100, sleep: async (ms) => { delays.push(ms); } });
    expect(v).toBe("ok");
    expect(delays).toEqual([100, 200]);
  });
  it("does not retry permanent errors", async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw new TaskError("validation", "Bad input", false); }, { maxAttempts: 5, baseDelayMs: 1, sleep: async () => {} })).rejects.toThrow("Bad input");
    expect(n).toBe(1);
  });
  it("stops at maxAttempts", async () => {
    let n = 0;
    await expect(withRetry(async () => { n++; throw new TaskError("smtp_network", "net", true); }, { maxAttempts: 3, baseDelayMs: 1, sleep: async () => {} })).rejects.toThrow("net");
    expect(n).toBe(3);
  });
  it("times out a slow call", async () => {
    await expect(withTimeout(wait(200), 20)).rejects.toMatchObject({ code: "timeout", retryable: true });
  });
});

describe("error classification", () => {
  it("knows retryable vs permanent", () => {
    expect(isRetryable({ code: "P1001" })).toBe(true);
    expect(isRetryable({ code: "P2002" })).toBe(false);
    expect(isRetryable(new TypeError("x"))).toBe(false);
    expect(isRetryable(new TaskError("x", "x", false))).toBe(false);
    expect(backoffMs(1, 5000)).toBe(5000);
    expect(backoffMs(4, 5000)).toBe(40000);
    expect(backoffMs(30, 5000)).toBe(300000);
  });
});
