import { describe, expect, it } from "vitest";
import { adSpendAlerts, availabilityDrop, delistRisk, priceChanges, rankDrops, salesAnomaly, stockAlerts } from "./detectors";
import { numbersGrounded, digestBody } from "./digest";
import { alertTypesFor } from "./hooks";

describe("salesAnomaly", () => {
  const daily = new Map([["2026-11-02", 1000], ["2026-11-09", 1100], ["2026-11-16", 900], ["2026-11-23", 1000], ["2026-11-30", 500]]);
  it("compares with the median of the same weekday in the 4 weeks before", () => {
    const f = salesAnomaly(daily, "2026-11-30", { dropPct: 30, minDailySales: 500 }, "B");
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ type: "SALES_ANOMALY", severity: "warning", payload: { baseline: 1000, sales: 500, changePct: -50 } });
    expect(f[0].title).toContain("Monday");
  });
  it("ignores small drops and tiny baselines", () => {
    expect(salesAnomaly(daily, "2026-11-30", { dropPct: 60, minDailySales: 500 }, "B")).toEqual([]);
    expect(salesAnomaly(daily, "2026-11-30", { dropPct: 30, minDailySales: 5000 }, "B")).toEqual([]);
  });
});

describe("stockAlerts", () => {
  it("out of stock only when it was selling; low stock by days of cover", () => {
    const f = stockAlerts([
      { itemId: "1", itemName: "Almonds", warehouse: "GGN", city: "Gurgaon", sellable: 0, sold7d: 0, sold30d: 40 },
      { itemId: "2", itemName: "Seeds", warehouse: "GGN", city: "Gurgaon", sellable: 0, sold7d: 0, sold30d: 0 },
      { itemId: "3", itemName: "Dates", warehouse: "GGN", city: "Gurgaon", sellable: 20, sold7d: 70, sold30d: 300 },
      { itemId: "4", itemName: "Salt", warehouse: "GGN", city: "Gurgaon", sellable: 200, sold7d: 70, sold30d: 300 },
    ], { coverDays: 7 });
    expect(f.map((x) => [x.type, x.payload.itemId, x.severity])).toEqual([["STOCKOUT", "1", "critical"], ["LOW_STOCK", "3", "critical"]]);
  });
});

describe("other detectors", () => {
  it("availability drop needs a previous snapshot and a big enough increase", () => {
    const now = { count: 40, date: "2026-11-28", worst: [] };
    expect(availabilityDrop(now, null, { minIncrease: 10 }, "B")).toEqual([]);
    expect(availabilityDrop(now, { count: 35, date: "2026-11-27" }, { minIncrease: 10 }, "B")).toEqual([]);
    expect(availabilityDrop(now, { count: 25, date: "2026-11-27" }, { minIncrease: 10 }, "B")[0]).toMatchObject({ type: "AVAILABILITY_DROP", severity: "warning" });
  });
  it("rank drop: worse by N or gone", () => {
    const prev = [{ keyword: "almonds", area: "Sector 54", productId: "P1", product: "Almonds", rank: 2 }, { keyword: "salt", area: "Sector 54", productId: "P2", product: "Salt", rank: 3 }, { keyword: "dates", area: "Sector 54", productId: "P3", product: "Dates", rank: 4 }];
    const f = rankDrops([{ ...prev[0], rank: 9 }, { ...prev[1], rank: null }, { ...prev[2], rank: 6 }], prev, { positions: 5 });
    expect(f.map((x) => x.title)).toEqual(['Almonds fell from #2 to #9 for "almonds" in Sector 54', 'Salt no longer shows for "salt" in Sector 54 (was #3)']);
  });
  it("ad spend spike and low ROAS", () => {
    const days = [...Array(7)].map((_, i) => ({ campaignId: "C", name: "Brand", date: `2026-11-2${i}`, spend: 1000, sales: 3000 })).concat([{ campaignId: "C", name: "Brand", date: "2026-11-27", spend: 2500, sales: 1000 }]);
    const f = adSpendAlerts(days, { spikeMultiple: 2, minSpend: 200, minRoas: 1 });
    expect(f.map((x) => x.entity)).toEqual(["ads:C:2026-11-27:spike", "ads:C:2026-11-27:roas"]);
  });
  it("price change for own and competitor products", () => {
    const f = priceChanges([{ productId: "X", name: "Rival Almonds", brand: "Rival", own: false, price: 180 }, { productId: "Y", name: "Ours", brand: null, own: true, price: 99 }],
      [{ productId: "X", name: "Rival Almonds", brand: "Rival", own: false, price: 200 }, { productId: "Y", name: "Ours", brand: null, own: true, price: 100 }], { changePct: 5 });
    expect(f).toHaveLength(1);
    expect(f[0].title).toBe('Competitor Rival "Rival Almonds" cut its price 10%: ₹200 → ₹180');
  });
  it("delist risk sums sales at stake for lines within N days", () => {
    const f = delistRisk([{ product: "A", store: "S1", daysLeft: 2, atStake: 100 }, { product: "B", store: "S2", daysLeft: 6, atStake: 50 }, { product: "C", store: "S3", daysLeft: 20, atStake: 999 }], { withinDays: 7 }, "B", "2026-11-28");
    expect(f[0]).toMatchObject({ severity: "critical", payload: { count: 2, atStake: 150 } });
  });
});

describe("digest", () => {
  it("only accepts AI text whose numbers are in the data", () => {
    const src = JSON.stringify([{ title: "Sales on 2026-11-30 were ₹500, 50% below" }]);
    expect(numbersGrounded("Sales fell 50% to ₹500.", src)).toBe(true);
    expect(numbersGrounded("Sales fell 63% to ₹500.", src)).toBe(false);
    expect(numbersGrounded("Fix these 3 things first.", src)).toBe(true); // small counts are fine
  });
  it("groups by rule, critical first, escapes HTML", () => {
    const mk = (id: number, severity: "critical" | "warning", ruleName: string, title: string) => ({ id: BigInt(id), alertRuleId: 1n, orgId: 1n, payload: {}, status: "NEW" as const, triggeredAt: new Date(), brandId: null, severity, title, entity: null, dedupeKey: null, acknowledgedAt: null, acknowledgedBy: null, emailJobId: null, ruleName });
    const d = digestBody([mk(1, "warning", "Low stock", "Seeds low"), mk(2, "critical", "Out of stock", "<b>Almonds</b> out")], ["Restock almonds"], "http://x", "2026-11-30");
    expect(d.subject).toBe("Alerts 2026-11-30: 2 new, 1 critical");
    expect(d.text.indexOf("Out of stock")).toBeLessThan(d.text.indexOf("Low stock"));
    expect(d.html).toContain("&lt;b&gt;Almonds&lt;/b&gt;");
  });
});

describe("after-sync alert types", () => {
  const base = { orgId: 1n, brandId: 1n, platformId: 1, platformSlug: "blinkit", opts: {} };
  it("maps what a sync brought in to the alerts it can change", () => {
    expect(alertTypesFor({ ...base, trigger: "locations", opts: { locations: true } })).toEqual(["AVAILABILITY_DROP", "DELIST_RISK"]);
    expect(alertTypesFor({ ...base, trigger: "manual", opts: { search: { keywords: ["a"] } } })).toEqual(["RANK_DROP", "PRICE_CHANGE"]);
    expect(alertTypesFor({ ...base, trigger: "scheduled", opts: {} })).toEqual(["SALES_ANOMALY", "STOCKOUT", "LOW_STOCK"]);
    expect(alertTypesFor({ ...base, platformSlug: "blinkit-ads", trigger: "scheduled", opts: {} })).toEqual(["AD_SPEND_SPIKE"]);
  });
});
