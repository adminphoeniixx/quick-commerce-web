import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { renderReport, type RenderInput } from "./render";
import { filePath, safeFileName, signDownload, verifyDownload } from "./storage";

const dir = mkdtempSync(path.join(tmpdir(), "qcp-render-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function* chunks(n: number, size = 1000) { for (let i = 0; i < n; i += size) yield Array.from({ length: Math.min(size, n - i) }, (_, k) => ({ date: "2026-11-27", product: `P${i + k}`, units: i + k, gross: (i + k) * 1.5 })); }
const input = (rows: number, extra: Partial<RenderInput> = {}): RenderInput => ({
  title: "Daily Sales Report", periodLabel: "27 Nov 2026", timezone: "Asia/Kolkata", generatedAt: new Date("2026-11-28T02:30:00Z"),
  columns: [{ key: "date", label: "Date", type: "date" }, { key: "product", label: "Product", type: "text" }, { key: "units", label: "Units", type: "number" }, { key: "gross", label: "Gross", type: "money" }],
  metrics: [{ label: "Gross sales", value: 123.5, type: "money" }], warnings: [], chunks: chunks(rows), ...extra,
});

describe("renderReport", () => {
  it("CSV streams every row (chunked) and neutralises formulas", async () => {
    const f = path.join(dir, "a.csv");
    async function* evil() { yield [{ date: "2026-11-27", product: "=HYPERLINK(\"x\")", units: 1, gross: 1 }]; }
    expect(await renderReport("CSV", input(12_345), f)).toBe(12_345);
    expect(readFileSync(f, "utf8").trim().split("\n")).toHaveLength(12_346);
    await renderReport("CSV", input(0, { chunks: evil() }), f);
    expect(readFileSync(f, "utf8")).toContain("'=HYPERLINK");
  });
  it("XLSX has a summary and a data sheet", async () => {
    const f = path.join(dir, "a.xlsx");
    expect(await renderReport("XLSX", input(2500), f)).toBe(2500);
    const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(f);
    expect(wb.getWorksheet("Summary")!.getCell("A1").value).toBe("Daily Sales Report");
    expect(wb.getWorksheet("Data")!.rowCount).toBe(2501);
  });
  it("PDF is a valid file, also when empty", async () => {
    const f = path.join(dir, "a.pdf"), g = path.join(dir, "empty.pdf");
    expect(await renderReport("PDF", input(50), f)).toBe(50);
    expect(readFileSync(f).subarray(0, 5).toString()).toBe("%PDF-");
    expect(await renderReport("PDF", input(0), g)).toBe(0);
    expect(statSync(g).size).toBeGreaterThan(500);
  });
});

describe("storage", () => {
  it("makes safe file names and refuses path tricks", () => {
    expect(safeFileName("Daily Sales Report 2026-11-27 / ../x", "pdf")).toBe("daily-sales-report-2026-11-27-x.pdf");
    expect(() => filePath("../etc/passwd")).toThrow();
    expect(() => filePath("a/b.pdf")).toThrow();
    expect(filePath("run-1-2.pdf")).toMatch(/run-1-2\.pdf$/);
  });
  it("signed links: valid, expired, tampered", () => {
    const now = Date.now();
    const s = signDownload(7n, 60, now);
    expect(verifyDownload(7n, s.exp, s.sig, now)).toBe("ok");
    expect(verifyDownload(7n, s.exp, s.sig, now + 61_000)).toBe("expired");
    expect(verifyDownload(8n, s.exp, s.sig, now)).toBe("invalid");
    expect(verifyDownload(7n, s.exp + 1, s.sig, now)).toBe("invalid");
    expect(verifyDownload(7n, s.exp, "", now)).toBe("invalid");
  });
});

describe("report folder", () => {
  it("an unwritable folder is a clear, non-retryable error", async () => {
    const { chmodSync, mkdtempSync: mk } = await import("node:fs");
    const ro = mk(path.join(tmpdir(), "qcp-ro-"));
    chmodSync(ro, 0o500);
    const prev = process.env.REPORT_STORAGE_DIR;
    process.env.REPORT_STORAGE_DIR = path.join(ro, "reports");
    try {
      const { vi } = await import("vitest");
      vi.resetModules();
      const s = await import("./storage");
      await expect(s.ensureStorage()).rejects.toMatchObject({ code: "storage_not_writable", retryable: false });
    } finally {
      process.env.REPORT_STORAGE_DIR = prev;
      chmodSync(ro, 0o700); rmSync(ro, { recursive: true, force: true });
    }
  });
});
