import { describe, expect, it } from "vitest";
import { pickAreaReruns } from "./area-rank";

describe("pickAreaReruns", () => {
  const at = (h: number) => new Date(Date.UTC(2026, 10, 27, h));
  it("takes each store's newest run, newest stores first, capped", () => {
    const rows = [
      { facilityId: 1, location: "Sector 54, Gurugram", city: "Gurugram", keyword: "old kw", observedAt: at(1) },
      { facilityId: 1, location: "Sector 54, Gurugram", city: "Gurugram", keyword: "date crunch", observedAt: at(5) },
      { facilityId: 1, location: "Sector 54, Gurugram", city: "Gurugram", keyword: "trail mix", observedAt: at(5) },
      { facilityId: 2, location: null, city: "Delhi", keyword: "makhana", observedAt: at(3) },
      { facilityId: 3, location: "Noida", city: "Noida", keyword: "x", observedAt: at(2) },
      { facilityId: null, location: "City run", city: "Delhi", keyword: "y", observedAt: at(9) },
    ];
    expect(pickAreaReruns(rows, 2)).toEqual([
      { facilityId: 1, location: "Sector 54, Gurugram", keywords: ["date crunch", "trail mix"] },
      { facilityId: 2, location: "Delhi", keywords: ["makhana"] },
    ]);
  });
});
