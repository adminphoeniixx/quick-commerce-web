import { describe, expect, it } from "vitest";
import { buildPlan, daysUntil, rootCauses, scoreRow, summarize, type ProductRow } from "./score";

const today = new Date("2026-12-01T00:00:00Z");
const row = (o: Partial<ProductRow> = {}): ProductRow => ({
  facilityId: 1, cityName: "HR-NCR", storeName: "Gurgaon Sector 54 ES108", productId: "P1", itemId: "I1", productName: "Almonds",
  level: "L3", status: "ACTIVE", cpd: 0.05, cpdTarget: 0.2, gmv: 4, gmvTarget: 33, complaintPct: 0, complaintTarget: 3,
  availabilityPct: 90, availabilityTarget: 50, periodEnd: new Date("2026-12-08T00:00:00Z"), remarks: [], ...o,
});

describe("scoreRow", () => {
  it("delist risk: live, below BOTH targets, ending within the window; urgency raises the score", () => {
    const a = scoreRow(row(), {}, today)!;
    expect(a.bucket).toBe("delist_risk");
    expect(a.daysLeft).toBe(7);
    expect(a.atStake).toBe(203); // (33 - 4) × 7
    const later = scoreRow(row({ periodEnd: new Date("2026-12-14T00:00:00Z") }), {}, today)!;
    expect(a.score).toBeGreaterThan(later.score);
  });
  it("meeting either target (units OR value) is not a risk", () => {
    expect(scoreRow(row({ cpd: 0.25 }), {}, today)!.bucket).toBe("leader");
    expect(scoreRow(row({ gmv: 40 }), {}, today)!.bucket).toBe("leader");
  });
  it("outside the window or after the period: no line", () => {
    expect(scoreRow(row({ periodEnd: new Date("2027-01-30T00:00:00Z") }), {}, today)).toBeNull();
    expect(scoreRow(row({ periodEnd: new Date("2026-11-20T00:00:00Z") }), {}, today)).toBeNull();
    expect(scoreRow(row({ status: "INACTIVE" }), {}, today)).toBeNull();
  });
  it("Blinkit recall remark wins over everything", () => {
    const r = scoreRow(row({ status: "INACTIVE", remarks: ["Blinkit has initiated recall of this item from this store due to lack of sales."] }), {}, today)!;
    expect(r.bucket).toBe("recall");
    expect(r.actions[0].kind).toBe("watch");
  });
  it("launch awaited is a launch opportunity", () => {
    expect(scoreRow(row({ status: "LAUNCH_AWAITED" }), {}, today)!.bucket).toBe("launch");
  });
});

describe("root causes", () => {
  it("tags stock, visibility, ads and quality from the signals", () => {
    const tags = rootCauses(row({ availabilityPct: 30, complaintPct: 5 }), {
      areaRank: new Map([["P1|1", null]]), hasAds: true, adCoverage: new Set(["P1|mumbai"]), stockCover: new Map([["I1|hr-ncr", 3]]),
    });
    expect(tags).toEqual(["stock", "visibility", "ads", "quality"]);
  });
  it("a product missing from a searched store's results is not ranked", () => {
    expect(rootCauses(row(), { areaRank: new Map(), searchedStores: new Set([1]) })).toEqual(["visibility"]);
    expect(rootCauses(row(), { areaRank: new Map(), searchedStores: new Set([2]) })).toEqual(["low_demand"]);
  });
  it("no ads data means 'no ads' is not a cause; nothing found means low demand", () => {
    expect(rootCauses(row(), { areaRank: new Map([["P1|1", 2]]) })).toEqual(["low_demand"]);
  });
});

describe("buildPlan", () => {
  it("scores launch items by the product's city average, sorts by score, sums ₹ at stake", () => {
    const lines = buildPlan([row(), row({ facilityId: 2, gmv: 50 }), row({ facilityId: 3, status: "LAUNCH_AWAITED", gmv: null })], {}, today);
    expect(lines.map((l) => l.bucket).sort()).toEqual(["delist_risk", "launch", "leader"]);
    const launch = lines.find((l) => l.bucket === "launch")!;
    expect(launch.metrics.cityAvgGmv).toBe(27); // (4 + 50) / 2
    expect(summarize(lines)).toEqual({ counts: { delist_risk: 1, recall: 0, launch: 1, leader: 1 }, atStake: 203 });
    expect(daysUntil(null, today)).toBeNull();
  });
});
