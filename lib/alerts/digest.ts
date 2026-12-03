// Daily 9 AM (IST) alert digest: one email per org with every NEW alert, through the report email
// pipeline (EmailJob: retries, history, SMTP). An optional AI "what happened" summary is only used when
// every number in it appears in the alert data, so it can never invent a figure.
import { z } from "zod";
import type { Alert, EmailJob } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { aiConfigured, aiJson } from "@/lib/ai/client";
import { cleanRecipients, headerSafe } from "@/lib/mailer";
import { localDate, DEFAULT_TZ } from "@/lib/reports/period";
import { getReportSettings, mergeRecipients } from "@/lib/reports/settings";
import { RULES } from "./rules";

const SEV_ORDER = { critical: 0, warning: 1, info: 2 } as const;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** True when every number in `text` (ignoring tiny ones like list counts) appears in the source data. */
export function numbersGrounded(text: string, source: string) {
  const nums = text.match(/\d[\d,]*(?:\.\d+)?/g) ?? [];
  const pool = new Set((source.match(/\d+(?:\.\d+)?/g) ?? []).map((n) => String(Number(n))));
  return nums.every((n) => { const v = String(Number(n.replace(/,/g, ""))); return Number(v) <= 10 || pool.has(v); });
}

async function aiSummary(orgId: bigint, alerts: (Alert & { ruleName: string })[]): Promise<string[] | null> {
  if (!aiConfigured() || !alerts.length) return null;
  const input = alerts.slice(0, 40).map((a) => ({ alert: a.ruleName, severity: a.severity, title: a.title }));
  try {
    const r = await aiJson({
      purpose: "alerts.digest", promptVersion: "alert-digest-v1", orgId, input, maxTokens: 600,
      schema: z.object({ bullets: z.array(z.string().max(240)).min(1).max(4) }),
      system: "You write the top of a daily alert email for a brand selling on Blinkit. In 2-4 short bullets say what needs attention first and why, most urgent first. " +
        'Use only facts and numbers from the alerts given; do not add numbers. Return JSON only: {"bullets":["..."]}.',
    });
    const src = JSON.stringify(input);
    return r.bullets.every((b) => numbersGrounded(b, src)) ? r.bullets : null;
  } catch { return null; }
}

export function digestBody(alerts: (Alert & { ruleName: string })[], summary: string[] | null, appUrl: string, date: string) {
  const sorted = [...alerts].sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity]);
  const groups = new Map<string, typeof sorted>();
  for (const a of sorted) (groups.get(a.ruleName) ?? groups.set(a.ruleName, []).get(a.ruleName)!).push(a);
  const crit = alerts.filter((a) => a.severity === "critical").length;
  const text = [
    `Quick Commerce Pulse alerts for ${date}: ${alerts.length} new (${crit} critical).`, "",
    ...(summary ? ["What needs attention:", ...summary.map((s) => `- ${s}`), ""] : []),
    ...[...groups].flatMap(([name, list]) => [`${name} (${list.length})`, ...list.slice(0, 15).map((a) => `  [${a.severity}] ${a.title}`), ...(list.length > 15 ? [`  …and ${list.length - 15} more`] : []), ""]),
    `Open alerts: ${appUrl}/dashboard/alerts`, "", "Sent by Quick Commerce Pulse. Change rules and recipients on the Alerts page.",
  ].join("\n");
  const color = { critical: "#b42318", warning: "#b54708", info: "#475467" } as const;
  const html = `<!doctype html><html><body style="font-family:Arial,Helvetica,sans-serif;color:#1f1f1f;max-width:680px">
<h2 style="margin:0 0 4px">Alerts for ${esc(date)}</h2>
<p style="margin:0 0 12px;color:#666;font-size:13px">${alerts.length} new · <b style="color:${color.critical}">${crit} critical</b></p>
${summary ? `<div style="background:#f6f7f9;border-radius:6px;padding:10px 14px;font-size:14px"><b>What needs attention</b><ul style="margin:6px 0 0;padding-left:18px">${summary.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></div>` : ""}
${[...groups].map(([name, list]) => `<h3 style="font-size:15px;margin:18px 0 6px">${esc(name)} (${list.length})</h3><ul style="margin:0;padding-left:18px;font-size:13px">${list.slice(0, 15).map((a) => `<li style="margin:3px 0"><b style="color:${color[a.severity]}">${a.severity}</b> ${esc(a.title)}</li>`).join("")}${list.length > 15 ? `<li>…and ${list.length - 15} more</li>` : ""}</ul>`).join("")}
<p style="margin-top:18px"><a href="${esc(appUrl)}/dashboard/alerts">Open alerts</a></p>
<p style="font-size:12px;color:#888">Sent by Quick Commerce Pulse. Change rules and recipients on the Alerts page.</p></body></html>`;
  return { text, html, subject: headerSafe(`Alerts ${date}: ${alerts.length} new${crit ? `, ${crit} critical` : ""}`) };
}

/**
 * Creates today's digest EmailJob for every org with NEW, not-yet-emailed alerts (one per org per day,
 * by idempotency key) and links the alerts to it. Returns the email jobs to send.
 */
export async function createDigests(now = new Date()): Promise<EmailJob[]> {
  const date = localDate(now, DEFAULT_TZ);
  const pending = await prisma.alert.findMany({ where: { status: "NEW", emailJobId: null }, include: { rule: { select: { recipients: true, channels: true } } }, orderBy: { triggeredAt: "asc" }, take: 5000 });
  const byOrg = new Map<bigint, typeof pending>();
  for (const a of pending) if (((a.rule.channels as string[]) ?? ["email"]).includes("email")) (byOrg.get(a.orgId) ?? byOrg.set(a.orgId, []).get(a.orgId)!).push(a);
  const jobs: EmailJob[] = [];
  for (const [orgId, alerts] of byOrg) {
    const key = `alert-digest:${orgId}:${date}`;
    const existing = await prisma.emailJob.findUnique({ where: { idempotencyKey: key } });
    if (existing && existing.status === "sent") continue; // today's digest already went; these wait for tomorrow
    const ruleTo = alerts.flatMap((a) => (a.rule.recipients as string[]) ?? []);
    const rec = mergeRecipients({ to: cleanRecipients(ruleTo).ok }, await getReportSettings(orgId));
    if (!rec.to.length && !rec.cc.length && !rec.bcc.length) { logger.warn("alerts.digest_no_recipients", { orgId }); continue; }
    const email = existing ?? await prisma.emailJob.create({
      data: { orgId, idempotencyKey: key, to: rec.to.length ? rec.to : rec.cc, cc: rec.to.length ? rec.cc : [], bcc: rec.bcc, subject: `Alerts ${date}`, maxAttempts: Number(process.env.REPORT_EMAIL_MAX_RETRIES ?? 3) },
    });
    await prisma.alert.updateMany({ where: { id: { in: alerts.map((a) => a.id) }, emailJobId: null }, data: { emailJobId: email.id } });
    jobs.push(email);
  }
  return jobs;
}

/** Builds the digest content for an EmailJob from its linked alerts (used by the email sender). */
export async function digestContent(emailJobId: bigint, orgId: bigint | null) {
  const alerts = await prisma.alert.findMany({ where: { emailJobId }, include: { rule: { select: { type: true, name: true } } } });
  if (!alerts.length) return null;
  // the digest's own day (alert-digest:<org>:<YYYY-MM-DD>), not when the first alert fired (often the day before)
  const key = (await prisma.emailJob.findUnique({ where: { id: emailJobId }, select: { idempotencyKey: true } }))?.idempotencyKey ?? "";
  const date = /:(\d{4}-\d{2}-\d{2})$/.exec(key)?.[1] ?? localDate(new Date(), DEFAULT_TZ);
  const named = alerts.map((a) => ({ ...a, ruleName: a.rule.name || RULES[a.rule.type].name }));
  const summary = orgId ? await aiSummary(orgId, named) : null;
  return digestBody(named, summary, process.env.APP_URL ?? "http://localhost:3000", date);
}

export async function markDigestSent(emailJobId: bigint) {
  await prisma.alert.updateMany({ where: { emailJobId, status: "NEW" }, data: { status: "SENT" } });
}
