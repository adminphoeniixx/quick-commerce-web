import { describe, it, expect } from "vitest";
import { getAdapter } from "./index";

describe("blinkit sales adapter", () => {
  const adapter = getAdapter("blinkit");

  it("normalizes valid rows", () => {
    const { rows, errors } = adapter.parse([
      { "SKU Code": "CF-1", "Date": "2026-10-01", "GMV": "₹1,200", "Units Sold": "10", "ASP": "120" },
      { "SKU Code": "CF-2", "Date": "02/10/2026", "GMV": "800", "Units Sold": "8" },
    ]);
    expect(errors).toHaveLength(0);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ skuCode: "CF-1", date: "2026-10-01", gmv: 1200, unitsSold: 10, avgSellPrice: 120 });
    expect(rows[1].date).toBe("2026-10-02"); // DD/MM/YYYY parsed
  });

  it("flags missing/invalid fields with row numbers", () => {
    const { rows, errors } = adapter.parse([
      { "SKU Code": "", "Date": "2026-10-01", "GMV": "100", "Units Sold": "1" },      // missing sku
      { "SKU Code": "CF-3", "Date": "not-a-date", "GMV": "100", "Units Sold": "1" },  // bad date
      { "SKU Code": "CF-4", "Date": "2026-10-01", "GMV": "abc", "Units Sold": "1" },  // bad gmv
    ]);
    expect(rows).toHaveLength(0);
    expect(errors).toHaveLength(3);
    expect(errors[0].row).toBe(2); // first data row = line 2 (after header)
    expect(errors[1].message).toMatch(/date/i);
  });

  it("rejects negative values", () => {
    const { errors } = adapter.parse([{ "SKU Code": "X", "Date": "2026-10-01", "GMV": "-5", "Units Sold": "1" }]);
    expect(errors[0].message).toMatch(/negative/i);
  });
});

describe("all four platform adapters exist with required columns", () => {
  for (const slug of ["blinkit", "zepto", "instamart", "bigbasket"] as const) {
    it(`${slug} adapter`, () => {
      const a = getAdapter(slug);
      expect(a.platform).toBe(slug);
      expect(a.requiredColumns.length).toBeGreaterThanOrEqual(4);
    });
  }
});

describe("instamart sales adapter: Brand Portal Sales Summary report", () => {
  it("reads the portal's columns, including the date-time ORDERED_DATE and product details", () => {
    const { rows, errors } = getAdapter("instamart").parse([
      { BRAND: "FROZEN FUN", ORDERED_DATE: "2026-11-29T00:00:00.000Z", CITY: "delhi", AREA_NAME: "Saket", STORE_ID: "1203", L3_CATEGORY: "Ice Cream Cup",
        PRODUCT_NAME: "FROZEN FUN Belgian Chocolate Ice Cream Cup", ITEM_CODE: "DL8UUPI0JR", BASE_MRP: "210", UNITS_SOLD: "3", GMV: "630" },
    ]);
    expect(errors).toHaveLength(0);
    expect(rows[0]).toMatchObject({ skuCode: "DL8UUPI0JR", date: "2026-11-29", gmv: 630, unitsSold: 3, productName: "FROZEN FUN Belgian Chocolate Ice Cream Cup", mrp: 210, category: "Ice Cream Cup" });
  });

  it("keeps the dark store of each row (STORE_ID, AREA_NAME, CITY)", () => {
    const { rows } = getAdapter("instamart").parse([
      { ORDERED_DATE: "2026-11-29", CITY: "delhi", AREA_NAME: "saket", STORE_ID: " 1203 ", ITEM_CODE: "A1", UNITS_SOLD: "1", GMV: "210" },
    ]);
    expect(rows[0]).toMatchObject({ storeId: "1203", storeArea: "saket", storeCity: "delhi" });
  });

  it("leaves store fields empty for platforms without store-level exports", () => {
    const { rows } = getAdapter("blinkit").parse([{ "SKU Code": "B1", Date: "2026-11-29", GMV: "100", "Units Sold": "1", STORE_ID: "9" }]);
    expect(rows[0].storeId).toBeUndefined();
  });
});
