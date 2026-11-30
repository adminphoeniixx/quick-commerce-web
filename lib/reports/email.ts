// Report email content: subject, HTML and plain text from a finished ReportRun.
import { headerSafe } from "@/lib/mailer";
import { fmt } from "./render";
import type { Metric } from "./definitions";
import { periodLabel, toUtcDate } from "./period";

export interface MailRun {
  type: string; title: string; periodStart: Date; periodEnd: Date; timezone: string; completedAt: Date | null;
  summary: unknown; partial: boolean; rowCount: number | null; fileName: string | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const d = (x: Date) => x.toISOString().slice(0, 10);

/** "Daily Sales Report - 27 Nov 2026", "Weekly Business Summary - 16 Nov 2026 to 22 Nov 2026", "… - November 2026". */
export function reportSubject(r: Pick<MailRun, "title" | "periodStart" | "periodEnd">) {
  return headerSafe(`${r.title} - ${periodLabel({ from: d(r.periodStart), to: d(r.periodEnd) })}`);
}

export function reportEmailBody(r: MailRun, opts: { downloadUrl?: string | null; attached: boolean; support?: string | null }) {
  const s = (r.summary ?? {}) as { metrics?: Metric[]; warnings?: string[] };
  const metrics = s.metrics ?? [], warnings = [...(s.warnings ?? [])];
  if (r.partial) warnings.unshift("This report is PARTIAL: some data was not available when it was generated.");
  const period = periodLabel({ from: d(r.periodStart), to: d(r.periodEnd) });
  const generated = r.completedAt ? r.completedAt.toISOString().replace("T", " ").slice(0, 16) + " UTC" : "";
  const fileLine = opts.attached ? `The full report is attached (${r.fileName}).`
    : opts.downloadUrl ? `The file is too large to attach. Download it here (link expires): ${opts.downloadUrl}` : "";
  const text = [
    r.title, `Period: ${period} (${r.timezone})`, `Generated: ${generated}`, `Rows: ${r.rowCount ?? 0}`, "",
    ...metrics.map((m) => `${m.label}: ${fmt(m.value, m.type)}`),
    ...(warnings.length ? ["", "Warnings:", ...warnings.map((w) => `- ${w}`)] : []),
    "", fileLine, ...(r.rowCount ? [] : ["No data found for this period."]),
    ...(opts.support ? ["", `Questions: ${opts.support}`] : []),
    "", "Sent by Quick Commerce Pulse. This is an automated report.",
  ].join("\n");
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1f1f1f;max-width:640px">
<h2 style="margin:0 0 4px">${esc(r.title)}</h2>
<p style="margin:0;color:#666;font-size:13px">Period: <b>${esc(period)}</b> (${esc(r.timezone)}) · Generated ${esc(generated)} · ${r.rowCount ?? 0} rows</p>
${warnings.length ? `<div style="margin:14px 0;padding:10px 12px;background:#fff4e0;border:1px solid #f0c37a;border-radius:6px;font-size:13px">${warnings.map((w) => `<div>⚠ ${esc(w)}</div>`).join("")}</div>` : ""}
<table cellpadding="6" style="border-collapse:collapse;margin-top:12px;font-size:14px">${metrics.map((m) => `<tr><td style="border-bottom:1px solid #eee;color:#555">${esc(m.label)}</td><td style="border-bottom:1px solid #eee;text-align:right"><b>${esc(fmt(m.value, m.type))}</b></td></tr>`).join("")}</table>
${r.rowCount ? "" : `<p style="font-size:13px">No data found for this period.</p>`}
<p style="font-size:13px">${opts.downloadUrl && !opts.attached ? `The file is too large to attach. <a href="${esc(opts.downloadUrl)}">Download the report</a> (the link expires).` : esc(fileLine)}</p>
${opts.support ? `<p style="font-size:12px;color:#666">Questions: ${esc(opts.support)}</p>` : ""}
<p style="font-size:12px;color:#888">Sent by Quick Commerce Pulse. This is an automated report.</p>
</body></html>`;
  return { text, html };
}

export const periodOf = (r: Pick<MailRun, "periodStart" | "periodEnd">) => ({ from: d(r.periodStart), to: d(r.periodEnd) });
export { toUtcDate };
