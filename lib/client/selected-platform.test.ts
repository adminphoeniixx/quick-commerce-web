import { describe, expect, it } from "vitest";
import { pickPlatform } from "./selected-platform";

describe("pickPlatform", () => {
  it("prefers the shared choice over the old seller-only one", () => {
    expect(pickPlatform("instamart", "blinkit")).toBe("instamart");
  });
  it("falls back to the old seller choice, then Blinkit", () => {
    expect(pickPlatform(null, "instamart")).toBe("instamart");
    expect(pickPlatform(null, null)).toBe("blinkit");
  });
  it("ignores values that are not a platform", () => {
    expect(pickPlatform("instamart-ads", "instamart")).toBe("instamart");
    expect(pickPlatform("toString", null)).toBe("blinkit");
  });
});
