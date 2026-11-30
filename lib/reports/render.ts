// Writes a report to a file as CSV, XLSX or PDF, consuming the row chunks as they arrive so memory
// stays flat. PDF is a readable summary + the first PDF_MAX_ROWS rows (wider data belongs in Excel).
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import ExcelJS from "exceljs";
import PDFDocument from "pdfkit";
import type { Column, Metric, Row } from "./definitions";

export const PDF_MAX_ROWS = Number(process.env.REPORT_PDF_MAX_ROWS ?? 1000);
export type Format = "CSV" | "XLSX" | "PDF";
export const EXT: Record<Format, string> = { CSV: "csv", XLSX: "xlsx", PDF: "pdf" };
export const MIME: Record<Format, string> = { CSV: "text/csv", XLSX: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", PDF: "application/pdf" };

export interface RenderInput {
  title: string; periodLabel: string; timezone: string; generatedAt: Date;
  columns: Column[]; metrics: Metric[]; warnings: string[]; chunks: AsyncIterable<Row[]>;
}

const csvCell = (v: unknown) => {
  if (v == null) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const fmt = (v: unknown, type?: string) => {
  if (v == null || v === "") return "—";
  if (typeof v === "number") {
    if (type === "money") return `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    if (type === "percent") return `${v}%`;
    return v.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  }
  return String(v);
};

async function write(stream: NodeJS.WritableStream, s: string) { if (!stream.write(s)) await once(stream, "drain"); }

async function renderCsv(i: RenderInput, file: string) {
  const out = createWriteStream(file);
  let rows = 0;
  await write(out, "﻿" + i.columns.map((c) => csvCell(c.label)).join(",") + "\n");
  for await (const chunk of i.chunks) {
    for (const r of chunk) await write(out, i.columns.map((c) => csvCell(r[c.key])).join(",") + "\n");
    rows += chunk.length;
  }
  out.end(); await once(out, "finish");
  return rows;
}

async function renderXlsx(i: RenderInput, file: string) {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ filename: file, useStyles: true });
  const sum = wb.addWorksheet("Summary");
  sum.addRow([i.title]).commit();
  sum.addRow([`Period: ${i.periodLabel} (${i.timezone})`]).commit();
  sum.addRow([`Generated: ${i.generatedAt.toISOString()}`]).commit();
  sum.addRow([]).commit();
  for (const m of i.metrics) sum.addRow([m.label, typeof m.value === "number" ? m.value : m.value ?? ""]).commit();
  for (const w of i.warnings) sum.addRow([`Warning: ${w}`]).commit();
  sum.commit();
  const ws = wb.addWorksheet("Data");
  ws.columns = i.columns.map((c) => ({ header: c.label, key: c.key, width: Math.min(40, Math.max(12, c.label.length + 2)) }));
  let rows = 0;
  for await (const chunk of i.chunks) {
    for (const r of chunk) ws.addRow(Object.fromEntries(i.columns.map((c) => [c.key, r[c.key] ?? null]))).commit();
    rows += chunk.length;
  }
  ws.commit();
  await wb.commit();
  return rows;
}

async function renderPdf(i: RenderInput, file: string) {
  const doc = new PDFDocument({ size: "A4", layout: i.columns.length > 6 ? "landscape" : "portrait", margin: 36, info: { Title: i.title } });
  const out = createWriteStream(file);
  doc.pipe(out);
  const width = doc.page.width - 72;
  doc.fontSize(16).text(i.title).moveDown(0.2);
  doc.fontSize(9).fillColor("#555").text(`Period: ${i.periodLabel} · Timezone: ${i.timezone} · Generated: ${i.generatedAt.toISOString().replace("T", " ").slice(0, 16)} UTC`).fillColor("#000").moveDown(0.8);
  doc.fontSize(11).text("Summary").moveDown(0.3).fontSize(9);
  for (const m of i.metrics) doc.text(`${m.label}: ${fmt(m.value, m.type).replace("₹", "Rs ")}`);
  for (const w of i.warnings) doc.fillColor("#a15c00").text(`Warning: ${w}`).fillColor("#000");
  doc.moveDown(0.8).fontSize(11).text("Details").moveDown(0.3).fontSize(8);
  const colW = width / i.columns.length;
  const line = (cells: string[], bold = false) => {
    if (doc.y > doc.page.height - 60) doc.addPage();
    const y = doc.y;
    let h = 0;
    cells.forEach((c, k) => {
      doc.font(bold ? "Helvetica-Bold" : "Helvetica").text(c, 36 + k * colW, y, { width: colW - 4, height: 30, ellipsis: true });
      h = Math.max(h, doc.y - y);
    });
    doc.x = 36; doc.y = y + h + 2;
  };
  line(i.columns.map((c) => c.label), true);
  let rows = 0, shown = 0;
  for await (const chunk of i.chunks) {
    for (const r of chunk) {
      if (shown < PDF_MAX_ROWS) { line(i.columns.map((c) => fmt(r[c.key], c.type).replace("₹", "Rs "))); shown++; }
    }
    rows += chunk.length;
  }
  if (!rows) doc.moveDown().fontSize(10).text("No data found for this period.");
  if (rows > shown) doc.moveDown().fontSize(9).fillColor("#a15c00").text(`Showing the first ${shown} of ${rows} rows. Use the Excel or CSV format for all rows.`).fillColor("#000");
  doc.end();
  await once(out, "finish");
  return rows;
}

/** Writes the file and returns how many data rows it has. */
export function renderReport(format: Format, i: RenderInput, file: string): Promise<number> {
  return format === "CSV" ? renderCsv(i, file) : format === "XLSX" ? renderXlsx(i, file) : renderPdf(i, file);
}
