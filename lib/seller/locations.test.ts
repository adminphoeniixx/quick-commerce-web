import { describe, expect, it } from "vitest";
import { bestRanks, istDay, parseLocationAnalytics, productFlags, productKeywords, rankProducts, storeArea } from "./locations";

const payload = {
  fetchedAt: 1795400000,
  cities: [
    { cityId: 959, cityName: "Ahmedabad", counts: { active: 3, trial: 0, inactive: 0, launch_awaited: 0 }, darkstores: [
      { facilityId: 387, name: "Ahmedabad Chandkheda ES1", servingWarehouse: "Ahmedabad A2 - Feeder", counts: { active: 3, trial: 0, inactive: 0, launch_awaited: 0 }, products: [
        { productId: "787477", itemId: "10310443", name: "King Uncle Himalayan Pink Salt Edamame Beans", upc: "8906127410642", unit: "190 g", level: "L3", status: "ACTIVE",
          metric: { cpd: 0, gmv: 0, complaint: null, availability: 100 }, target: { cpd: 0.2, gmv: 14, complaint: 3, availability: 50 },
          periodStart: "2026-11-13T00:00:00Z", periodEnd: "2026-12-12T00:00:00Z", remarks: [] },
        { productId: "725593", itemId: "10269147", name: "King Uncle Mamra Almonds", level: "L4", status: "ACTIVE",
          metric: { cpd: null, gmv: null, complaint: null, availability: 0 }, target: { cpd: 0.2, gmv: 33, complaint: 3, availability: 50 }, remarks: [{ remark: "x" }] },
        { productId: "725593", name: "duplicate is dropped" },
        { name: "no id is dropped" },
      ] },
      { facilityId: 388, name: "Ahmedabad Makarba ES22", counts: { active: 0 }, products: [] },
      { facilityId: 387, name: "duplicate store dropped" },
    ] },
    { cityId: 1, cityName: "Agra", error: "Seller Hub kept failing" },
    { cityName: "no id" },
  ],
};

describe("parseLocationAnalytics", () => {
  const p = parseLocationAnalytics(payload);
  it("reads cities, stores and products", () => {
    expect(p.cities).toEqual([{ cityId: 959, cityName: "Ahmedabad", active: 3, trial: 0, inactive: 0, eligible: 0, darkstores: 3 }]);
    expect(p.stores.map((s) => s.facilityId)).toEqual([387, 388]);
    expect(p.stores[0].servingWarehouse).toBe("Ahmedabad A2 - Feeder");
    expect(p.products).toHaveLength(2);
  });
  it("keeps metrics and targets as numbers, nulls stay null", () => {
    const [a, b] = p.products;
    expect(a).toMatchObject({ level: "L3", cpd: 0, cpdTarget: 0.2, gmv: 0, gmvTarget: 14, availabilityPct: 100, availabilityTarget: 50, complaintPct: null });
    expect(a.periodEnd?.toISOString()).toBe("2026-12-12T00:00:00.000Z");
    expect(b).toMatchObject({ gmv: null, availabilityPct: 0, remarks: ['{"remark":"x"}'] });
  });
  it("lists failed cities instead of inventing zeros", () => {
    expect(p.failedCities).toEqual(["Agra"]);
  });
});

describe("productFlags", () => {
  it("flags low availability and below-target sales", () => {
    expect(productFlags({ status: "ACTIVE", availabilityPct: 0, availabilityTarget: 50, gmv: 10, gmvTarget: 33, cpd: 0.1, cpdTarget: 0.2 })).toEqual({ inactive: false, lowAvailability: true, belowSales: true });
  });
  it("meeting either sales target is not below", () => {
    expect(productFlags({ status: "INACTIVE", availabilityPct: 100, availabilityTarget: 50, gmv: 10, gmvTarget: 33, cpd: 0.3, cpdTarget: 0.2 })).toEqual({ inactive: true, lowAvailability: false, belowSales: false });
  });
});

describe("istDay", () => {
  it("uses the IST calendar day", () => {
    expect(istDay(new Date("2026-11-22T20:00:00Z")).toISOString()).toBe("2026-11-23T00:00:00.000Z");
  });
});

describe("rankProducts", () => {
  const key = (c: string) => c.toLowerCase().replace(/[^a-z]/g, "").replace("gurugram", "gurgaon");
  const products = [
    { productId: "1", name: "Salt", imageUrl: null, status: "ACTIVE", cityName: "Gurugram" },
    { productId: "1", name: "Salt", imageUrl: null, status: "INACTIVE", cityName: "Delhi" },
    { productId: "2", name: "Almonds", imageUrl: null, status: "TRIAL", cityName: "Delhi" },
    { productId: "3", name: "Beans", imageUrl: null, status: "ACTIVE", cityName: "Delhi" },
  ];
  const obs = [
    { city: "Gurgaon", keyword: "salt", productId: "1", rank: 4, organicRank: 3, isAd: false },
    { city: "Delhi", keyword: "pink salt", productId: "1", rank: 9, organicRank: 7, isAd: false },
    { city: "Delhi", keyword: "salt", productId: "1", rank: 1, organicRank: null, isAd: true },
    { city: "Mumbai", keyword: "salt", productId: "1", rank: 1, organicRank: 1, isAd: false },
    { city: "Delhi", keyword: "almonds", productId: "2", rank: 2, organicRank: null, isAd: true },
  ];
  const r = rankProducts(products, obs, key);
  it("prefers organic rank, ignores cities outside scope, sorts organic before ad-only before unranked", () => {
    expect(r.map((p) => p.productId)).toEqual(["1", "2", "3"]);
    const salt = r.find((p) => p.productId === "1")!;
    expect(salt).toMatchObject({ bestRank: 3, bestKeyword: "salt", bestCity: "Gurgaon", avgRank: 5, keywords: 2, adOnly: false, stores: 2, liveStores: 1 });
  });
  it("reports ad-only and unranked products", () => {
    expect(r.find((p) => p.productId === "2")).toMatchObject({ bestRank: 2, adOnly: true, liveStores: 1 });
    expect(r.find((p) => p.productId === "3")).toMatchObject({ bestRank: null, keywords: 0 });
  });
});

describe("area rank helpers", () => {
  it("guesses the delivery area from the dark store name", () => {
    expect(storeArea("Gurugram Sector 50 ES1", "Gurugram")).toBe("Sector 50, Gurugram");
    expect(storeArea("Gurgaon DLF Phase 3 ES2", "Gurugram")).toBe("DLF Phase 3, Gurgaon");
    expect(storeArea("Ahmedabad Chandkheda ES1", "Ahmedabad")).toBe("Chandkheda, Ahmedabad");
    expect(storeArea("Ahmedabad ES1", "Ahmedabad")).toBe("Ahmedabad");
    expect(storeArea("Gurgaon Sector 54 ES108", "HR-NCR")).toBe("Sector 54, Gurgaon");
    expect(storeArea("Noida Sector 62 ES12", "UP-NCR")).toBe("Sector 62, Noida");
  });
  it("turns product names into keywords without the shared brand and pack size", () => {
    expect(productKeywords(["King Uncle Pumpkin Seeds 200 g", "King Uncle Trail Mix Smart Snacking", "King Uncle Pumpkin Seeds"])).toEqual(["pumpkin seeds", "trail mix"]);
    expect(productKeywords(["King Uncle Himalayan Pink Salt Edamame Beans", "King Uncle Peri Peri & Pink Salt Edamame Snack Combo", "King Uncle Walnut Kernels (Californian)", "King Uncle Tragacanth Gum / Gond Katira"]))
      .toEqual(["edamame beans", "edamame snack", "walnut kernels", "gond katira"]);
    expect(productKeywords(["Roasted Makhana 100g"])).toEqual(["roasted makhana"]);
  });
  it("keeps the best organic rank per product", () => {
    const b = bestRanks([
      { city: "Gurgaon", keyword: "salt", productId: "1", rank: 1, organicRank: null, isAd: true },
      { city: "Gurgaon", keyword: "pink salt", productId: "1", rank: 6, organicRank: 4, isAd: false },
      { city: "Gurgaon", keyword: "rock salt", productId: "1", rank: 3, organicRank: 2, isAd: false },
    ]);
    expect(b.get("1")).toEqual({ rank: 2, adOnly: false, keyword: "rock salt", keywords: 3 });
  });
});
