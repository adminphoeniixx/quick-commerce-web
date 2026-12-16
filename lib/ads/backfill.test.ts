import { describe, expect, it } from "vitest";
import { backfillWindows } from "./backfill";

describe("backfillWindows", () => {
  it("covers the whole span of ads that stopped, without gaps or overlap", () => {
    const w = backfillWindows("2026-01-04", "2026-07-27", "2026-12-16", 31);
    expect(w).toHaveLength(7);
    expect(w[0]).toBe("2026-01-04..2026-02-03");
    expect(w[1]).toBe("2026-02-04..2026-03-06");
    expect(w[6]).toBe("2026-07-09..2026-07-27");
  });
  it("asks only for finished windows while ads still run", () => {
    expect(backfillWindows("2026-11-01", "2026-12-15", "2026-12-16", 31)).toEqual(["2026-11-01..2026-12-01"]);
    expect(backfillWindows("2026-12-01", "2026-12-15", "2026-12-16", 31)).toEqual([]);
  });
  it("does not go further back than the portal's year", () => {
    expect(backfillWindows("2024-01-01", "2026-01-05", "2026-12-16", 90)[0]).toBe("2025-12-17..2026-01-05");
  });
});
