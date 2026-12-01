// Report pipeline. Dependent steps, in order:  ReportRun generate → file saved → EmailJob → SMTP send.
// An email is only ever created for a COMPLETED run whose file exists; a failed report sends nothing.
// Independent work runs in parallel with a cap: due schedules (REPORT_CONCURRENCY at once), and the
// reports of one schedule tick never wait for each other.
//
// Every step is a TaskJob (status, attempts, errors) keyed by the row's idempotency key, and goes
// through the "qcp-reports" BullMQ queue when Redis is configured (retries with exponential backoff,
// UnrecoverableError for permanent failures); without Redis it runs in-process with the same retry rules.
import { randomUUID } from "node:crypto";
import { rename, stat, readFile } from "node:fs/promises";
import { UnrecoverableError } from "bullmq";
import type { EmailJob, ReportFormat, ReportRun } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { writeAudit } from "@/lib/audit";
import { cleanRecipients, MailError, sendReportMail } from "@/lib/mailer";
import { queuesEnabled } from "@/lib/queue/connection";
import { reportsQueue } from "@/lib/queue/queues";
import { mapLimit } from "@/lib/util/map-limit";
import { backoffMs, isRetryable, TaskError, withRetry } from "@/lib/tasks/runner";
import { completeTask, createTask, failTask, recoverStuckTasks, startTask } from "@/lib/tasks/store";
import { reportDef } from "./definitions";
import { periodOf, reportEmailBody, reportSubject } from "./email";
import { DEFAULT_TZ, toUtcDate, validatePeriod } from "./period";
import { EXT, MIME, renderReport } from "./render";
import { executionKey, nextRunAt, scheduledPeriod } from "./schedule";
import { getReportSettings, mergeRecipients } from "./settings";
import { ensureStorage, FILE_EXPIRY_HOURS, filePath, removeFile, safeFileName, signDownload, sweepOrphans } from "./storage";

export const REPORT_CONCURRENCY = Number(process.env.REPORT_CONCURRENCY ?? 5);
export const REPORT_JOB_TIMEOUT_MS = Number(process.env.REPORT_JOB_TIMEOUT_MS ?? 300_000);
export const EMAIL_MAX_RETRIES = Number(process.env.REPORT_EMAIL_MAX_RETRIES ?? 3);
export const EMAIL_RETRY_DELAY_MS = Number(process.env.REPORT_EMAIL_RETRY_DELAY_MS ?? 5000);
export const MAX_ATTACHMENT_BYTES = Number(process.env.REPORT_EMAIL_MAX_ATTACHMENT_MB ?? 10) * 1024 * 1024;
const appUrl = () => process.env.APP_URL ?? "http://localhost:3000";

export interface Recipients { to: string[]; cc?: string[]; bcc?: string[] }

/** Validates recipients for storage: throws a TaskError naming the invalid addresses. */
export function checkRecipients(r: { to?: unknown; cc?: unknown; bcc?: unknown }): Required<Recipients> {
  const to = cleanRecipients(r.to ?? []), cc = cleanRecipients(r.cc ?? []), bcc = cleanRecipients(r.bcc ?? []);
  const bad = [...to.invalid, ...cc.invalid, ...bcc.invalid];
  if (bad.length) throw new TaskError("invalid_recipient", `Invalid email address: ${bad.join(", ")}`, false);
  if (to.ok.length + cc.ok.length + bcc.ok.length > 50) throw new TaskError("too_many_recipients", "At most 50 recipients per report", false);
  return { to: to.ok, cc: cc.ok, bcc: bcc.ok };
}

// ── request ──────────────────────────────────────────────────────────────────────────────────

export interface ReportRequest {
  orgId: bigint; brandId?: bigint | null; type: string; from: string; to: string; timezone?: string; format: ReportFormat;
  createdBy?: bigint | null; scheduleId?: bigint | null; reportId?: bigint | null; recipients?: Recipients | null; idempotencyKey?: string;
  /** Email the finished report to the org's default recipients (Reports › Settings), even with no recipients here. */
  emailDefaults?: boolean;
}

/** Creates (or returns the existing, for the same idempotency key) a ReportRun and queues its generation. */
export async function requestReport(q: ReportRequest): Promise<{ run: ReportRun; created: boolean }> {
  const def = reportDef(q.type);
  if (!def) throw new TaskError("unknown_report", `Unknown report type "${q.type}"`, false);
  let period;
  try { period = validatePeriod(q.from, q.to, q.timezone ?? DEFAULT_TZ); } catch (e) { throw new TaskError("invalid_period", (e as Error).message, false); }
  const recipients = q.recipients ? checkRecipients(q.recipients) : null;
  const key = (q.idempotencyKey ?? `manual:${randomUUID()}`).slice(0, 250);
  const existing = await prisma.reportRun.findUnique({ where: { idempotencyKey: key } });
  if (existing) return { run: existing, created: false };
  let run: ReportRun;
  try {
    run = await prisma.reportRun.create({
      data: {
        orgId: q.orgId, brandId: q.brandId ?? null, reportId: q.reportId ?? null, scheduleId: q.scheduleId ?? null, type: def.type, title: def.title,
        periodStart: toUtcDate(period.from), periodEnd: toUtcDate(period.to), timezone: period.timezone, format: q.format,
        filters: recipients || q.emailDefaults ? { ...(recipients ? { recipients } : {}), ...(q.emailDefaults ? { emailDefaults: true } : {}) } : undefined, idempotencyKey: key, createdBy: q.createdBy ?? null,
      },
    });
  } catch (e) {
    if ((e as { code?: string }).code === "P2002") return { run: (await prisma.reportRun.findUnique({ where: { idempotencyKey: key } }))!, created: false };
    throw e;
  }
  const { task } = await createTask({ name: "report.generate", idempotencyKey: `report:${key}`, orgId: q.orgId, userId: q.createdBy, input: { runId: run.id, type: def.type, from: period.from, to: period.to, format: q.format }, maxAttempts: 3 });
  await prisma.reportRun.update({ where: { id: run.id }, data: { taskJobId: task.id } });
  await enqueue("report-generate", { runId: run.id.toString() }, `report-${run.id}`);
  return { run, created: true };
}

async function enqueue(name: "report-generate" | "email-send", data: { runId?: string; emailId?: string }, jobId: string) {
  if (queuesEnabled()) {
    const attempts = name === "email-send" ? EMAIL_MAX_RETRIES : 3;
    await reportsQueue().add(name, data, { jobId, attempts, backoff: { type: "exponential", delay: name === "email-send" ? EMAIL_RETRY_DELAY_MS : 5000 } });
    return;
  }
  // No Redis: same steps in-process, same retry rules, never blocking the HTTP request.
  const fn = async (): Promise<unknown> => (name === "report-generate" ? generateReportRun(BigInt(data.runId!)) : sendEmailJob(BigInt(data.emailId!)));
  void withRetry(fn, { maxAttempts: name === "email-send" ? EMAIL_MAX_RETRIES : 3, baseDelayMs: name === "email-send" ? EMAIL_RETRY_DELAY_MS : 5000 })
    .catch((error) => logger.error("reports.inline_failed", { job: name, id: data.runId ?? data.emailId, code: (error as { code?: string }).code }));
}

/** BullMQ processor for the reports queue: permanent failures stop BullMQ retrying. */
export async function processReportsJob(name: string, data: { runId?: string; emailId?: string; orgId?: string; brandId?: string; platformId?: number; connectionId?: string }) {
  try {
    // BullMQ stores the return value as JSON: return small plain objects (no BigInt rows).
    if (name === "report-generate") { const r = await generateReportRun(BigInt(data.runId!)); return { runId: r.id.toString(), status: r.status }; }
    if (name === "email-send") { const e = await sendEmailJob(BigInt(data.emailId!)); return { emailId: e.id.toString(), status: e.status }; }
    if (name === "report-scheduler") return await runDueSchedules();
    if (name === "report-maintenance") return await reportMaintenance();
    if (name === "alerts-evaluate") return await (await import("@/lib/alerts/evaluate")).evaluateAllOrgs();
    if (name === "alerts-digest") return await sendAlertDigests();
    if (name === "area-rank-rerun") {
      const { rerunRecentAreaRanks } = await import("@/lib/seller/area-rank");
      return { done: await rerunRecentAreaRanks(BigInt(data.connectionId!)) };
    }
    if (name === "expansion-build") {
      const { buildExpansionPlan } = await import("@/lib/expansion/service");
      const r = await buildExpansionPlan(BigInt(data.orgId!), BigInt(data.brandId!), Number(data.platformId));
      return { runId: r?.id.toString() ?? null, status: r?.status ?? "no-data" };
    }
    throw new TaskError("unknown_job", `Unknown reports job ${name}`, false);
  } catch (e) {
    if (!isRetryable(e)) throw new UnrecoverableError(`${(e as { code?: string }).code ?? "error"}: ${(e as Error).message}`);
    throw e;
  }
}

// ── generate ─────────────────────────────────────────────────────────────────────────────────

/** Builds the file for one run. Safe to call twice: a completed run is returned as is. */
export async function generateReportRun(runId: bigint) {
  const run = await prisma.reportRun.findUnique({ where: { id: runId } });
  if (!run) throw new TaskError("run_missing", "Report not found", false);
  if (run.status === "completed" || run.status === "deleted" || run.status === "expired") return run;
  const claimed = await prisma.reportRun.updateMany({ where: { id: runId, status: { in: ["queued", "failed"] } }, data: { status: "generating", startedAt: new Date(), errorCode: null, errorMessage: null } });
  if (!claimed.count) {
    // Another worker holds it ("generating"); recovery resets it if that worker died.
    return run;
  }
  const task = run.taskJobId ? await startTask(run.taskJobId) : null;
  const def = reportDef(run.type)!;
  const ctx = { orgId: run.orgId, brandId: run.brandId, ...periodOf(run), timezone: run.timezone };
  const fileName = safeFileName(`${run.title} ${periodOf(run).from}${periodOf(run).from === periodOf(run).to ? "" : ` to ${periodOf(run).to}`}`, EXT[run.format]);
  const key = `run-${run.id}-${Date.now()}.${EXT[run.format]}`;
  const part = filePath(key) + ".part";
  try {
    await ensureStorage(); // inside the try: an unwritable folder fails the run (and its task) instead of leaving it "generating"
    const result = await withTimeoutOrThrow((async () => {
      const summary = await def.summary(ctx);
      const rowCount = await renderReport(run.format, {
        title: run.title, periodLabel: `${ctx.from}${ctx.from === ctx.to ? "" : ` to ${ctx.to}`}`, timezone: run.timezone, generatedAt: new Date(),
        columns: def.columns, metrics: summary.metrics, warnings: summary.warnings ?? [], chunks: def.rows(ctx),
      }, part);
      return { summary, rowCount };
    })(), REPORT_JOB_TIMEOUT_MS);
    await rename(part, filePath(key));
    const size = (await stat(filePath(key))).size;
    const done = await prisma.reportRun.update({
      where: { id: runId },
      data: {
        status: "completed", fileKey: key, fileName, fileSize: size, rowCount: result.rowCount, completedAt: new Date(),
        summary: JSON.parse(JSON.stringify(result.summary)), partial: (result.summary.warnings ?? []).some((w) => w.startsWith("PARTIAL:")), // stale data in the period; "no data" is not partial
        expiresAt: new Date(Date.now() + FILE_EXPIRY_HOURS * 3_600_000),
      },
    });
    if (task) await completeTask(task, { rows: result.rowCount, bytes: size });
    if (run.scheduleId) await prisma.reportSchedule.updateMany({ where: { id: run.scheduleId, lastRunKey: run.idempotencyKey }, data: { lastStatus: "completed" } });
    await writeAudit({ orgId: run.orgId, userId: run.createdBy ?? undefined, action: "report.generated", target: run.id.toString(), meta: { type: run.type, format: run.format, rows: result.rowCount } });
    logger.info("reports.generated", { runId: run.id, type: run.type, rows: result.rowCount, bytes: size });
    // Dependent step: email only after the file exists.
    const f = run.filters as { recipients?: Recipients; emailDefaults?: boolean } | null;
    const recipients = f?.recipients;
    if (recipients?.to?.length || recipients?.cc?.length || recipients?.bcc?.length || f?.emailDefaults) await createEmailJob(done, recipients ?? { to: [] });
    return done;
  } catch (e) {
    await removeFile(key + ".part").catch(() => {});
    const err = e instanceof TaskError ? e : new TaskError(isRetryable(e) ? "report_temporary" : "report_failed", "The report could not be generated", isRetryable(e), (e as Error)?.message?.slice(0, 300));
    await prisma.reportRun.update({ where: { id: runId }, data: { status: "failed", errorCode: err.code, errorMessage: (err.internal ? `${err.userMessage}: ${err.internal}` : err.userMessage).slice(0, 500) } });
    if (task) await failTask(task, err, backoffMs(task.attempts, 5000));
    if (run.scheduleId) await prisma.reportSchedule.updateMany({ where: { id: run.scheduleId, lastRunKey: run.idempotencyKey }, data: { lastStatus: `failed: ${err.userMessage}`.slice(0, 180) } });
    logger.error("reports.generate_failed", { runId: run.id, type: run.type, code: err.code, retryable: err.retryable });
    throw err;
  }
}

async function withTimeoutOrThrow<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new TaskError("timeout", `Report took longer than ${Math.round(ms / 1000)}s`, true)), ms); })]);
  } finally { if (t) clearTimeout(t); }
}

// ── email ────────────────────────────────────────────────────────────────────────────────────

/** One EmailJob per completed run (same key → same row, never a second email). The org's default recipients are always added. */
export async function createEmailJob(run: ReportRun, r: Recipients, opts: { force?: boolean } = {}) {
  if (run.status !== "completed" || !run.fileKey) throw new TaskError("report_not_ready", "Only a completed report can be emailed", false);
  const rec = checkRecipients(mergeRecipients(r, await getReportSettings(run.orgId)));
  if (!rec.to.length && !rec.cc.length && !rec.bcc.length) throw new TaskError("no_recipient", "No recipients: add some here or set default recipients in Reports › Settings", false);
  if (!rec.to.length) { rec.to = rec.cc.length ? rec.cc.splice(0, 1) : rec.bcc.splice(0, 1); }
  const key = opts.force ? `email:${run.idempotencyKey}:${randomUUID()}` : `email:${run.idempotencyKey}`;
  let email = await prisma.emailJob.findUnique({ where: { idempotencyKey: key } });
  if (!email) {
    try {
      email = await prisma.emailJob.create({
        data: { orgId: run.orgId, reportRunId: run.id, idempotencyKey: key, to: rec.to, cc: rec.cc, bcc: rec.bcc, subject: reportSubject(run), attachmentName: run.fileName, attachmentSize: run.fileSize, maxAttempts: EMAIL_MAX_RETRIES },
      });
    } catch (e) {
      if ((e as { code?: string }).code !== "P2002") throw e;
      email = (await prisma.emailJob.findUnique({ where: { idempotencyKey: key } }))!;
    }
    const { task } = await createTask({ name: "email.send", idempotencyKey: key, orgId: run.orgId, input: { emailId: email.id, runId: run.id }, maxAttempts: EMAIL_MAX_RETRIES });
    email = await prisma.emailJob.update({ where: { id: email.id }, data: { taskJobId: task.id } });
    await enqueue("email-send", { emailId: email.id.toString() }, `email-${email.id}`);
  }
  return email;
}

/** Sends one EmailJob over SMTP. Missing file → permanent failure, never an email without the report. */
export async function sendEmailJob(emailId: bigint): Promise<EmailJob> {
  const email = await prisma.emailJob.findUnique({ where: { id: emailId }, include: { reportRun: true } });
  if (!email) throw new TaskError("email_missing", "Email not found", false);
  if (email.status === "sent" || email.status === "permanently_failed") return email;
  const claimed = await prisma.emailJob.updateMany({ where: { id: emailId, status: { in: ["queued", "failed", "retrying"] } }, data: { status: "sending", attempts: { increment: 1 } } });
  if (!claimed.count) return email;
  const task = email.taskJobId ? await startTask(email.taskJobId) : null;
  const attempts = email.attempts + 1;
  try {
    // Alert digest: no report, the body is built from the alerts linked to this email.
    if (!email.reportRunId && email.idempotencyKey.startsWith("alert-digest:")) {
      const { digestContent, markDigestSent } = await import("@/lib/alerts/digest");
      const d = await digestContent(email.id, email.orgId);
      if (!d) throw new TaskError("digest_empty", "No alerts are linked to this digest", false);
      const res = await sendReportMail({ to: email.to as string[], cc: email.cc as string[], bcc: email.bcc as string[], subject: d.subject, text: d.text, html: d.html });
      const sent = await prisma.emailJob.update({ where: { id: emailId }, data: { status: "sent", subject: d.subject, sentAt: new Date(), messageId: res.messageId.slice(0, 250), smtpResponse: res.response, errorCode: null, failureReason: null, nextRetryAt: null } });
      await markDigestSent(email.id);
      if (task) await completeTask(task, { messageId: res.messageId, dryRun: res.dryRun });
      logger.info("alerts.digest_sent", { emailId, dryRun: res.dryRun });
      return sent;
    }
    const run = email.reportRun;
    if (!run || run.status !== "completed" || !run.fileKey) throw new TaskError("report_missing", "The report file is missing or the report did not complete", false);
    const content = await readFile(filePath(run.fileKey)).catch(() => { throw new TaskError("report_file_missing", "The report file no longer exists (expired or deleted)", false); });
    const attach = content.length <= MAX_ATTACHMENT_BYTES;
    let downloadUrl: string | null = null;
    if (!attach) { const s = signDownload(run.id, Math.min(7 * 86_400, FILE_EXPIRY_HOURS * 3600)); downloadUrl = `${appUrl()}/api/reports/runs/${run.id}/download?exp=${s.exp}&sig=${s.sig}`; }
    const body = reportEmailBody(run, { attached: attach, downloadUrl, support: process.env.SUPPORT_EMAIL ?? null });
    const res = await sendReportMail({
      to: email.to as string[], cc: email.cc as string[], bcc: email.bcc as string[], subject: email.subject, text: body.text, html: body.html,
      attachment: attach ? { filename: run.fileName ?? `report.${EXT[run.format]}`, content, contentType: MIME[run.format] } : undefined,
    });
    const sent = await prisma.emailJob.update({ where: { id: emailId }, data: { status: "sent", sentAt: new Date(), messageId: res.messageId.slice(0, 250), smtpResponse: res.response, errorCode: null, failureReason: null, nextRetryAt: null } });
    if (task) await completeTask(task, { messageId: res.messageId, dryRun: res.dryRun });
    logger.info("reports.email_sent", { emailId, runId: run.id, dryRun: res.dryRun, recipients: (email.to as string[]).length });
    return sent;
  } catch (e) {
    const err = e instanceof MailError || e instanceof TaskError ? e : new MailError("smtp_unknown", "Sending failed", true);
    const retryable = (err as { retryable: boolean }).retryable;
    const last = !retryable || attempts >= email.maxAttempts;
    await prisma.emailJob.update({
      where: { id: emailId },
      data: {
        status: last ? "permanently_failed" : "retrying", failedAt: new Date(), errorCode: (err as { code: string }).code, failureReason: err.message.slice(0, 500),
        smtpResponse: (err as MailError).smtpResponse ?? null, nextRetryAt: last ? null : new Date(Date.now() + backoffMs(attempts, EMAIL_RETRY_DELAY_MS)),
      },
    });
    if (task) await failTask(task, err, backoffMs(attempts, EMAIL_RETRY_DELAY_MS));
    if ((err as { code: string }).code === "smtp_auth_failed") logger.error("reports.smtp_auth_failed_admin_alert", { emailId, hint: "Check SMTP_USER / SMTP_PASSWORD" });
    logger.warn("reports.email_failed", { emailId, code: (err as { code: string }).code, retryable, final: last });
    throw err;
  }
}

/** 9 AM: create each org's alert digest and queue it like a report email (TaskJob + retries). */
export async function sendAlertDigests(now = new Date()) {
  const { createDigests } = await import("@/lib/alerts/digest");
  const jobs = await createDigests(now);
  for (const email of jobs) {
    if (email.status === "sent") continue;
    const { task } = await createTask({ name: "email.send", idempotencyKey: email.idempotencyKey, orgId: email.orgId, input: { emailId: email.id, digest: true }, maxAttempts: email.maxAttempts });
    if (!email.taskJobId) await prisma.emailJob.update({ where: { id: email.id }, data: { taskJobId: task.id } });
    await enqueue("email-send", { emailId: email.id.toString() }, `email-${email.id}`);
  }
  return { digests: jobs.length };
}

/** Admin retry: a failed email gets a fresh attempt budget and is queued again. */
export async function retryEmail(emailId: bigint, userId: bigint, orgId: bigint) {
  const r = await prisma.emailJob.updateMany({ where: { id: emailId, orgId, status: { in: ["failed", "permanently_failed", "retrying"] } }, data: { status: "queued", attempts: 0, nextRetryAt: null } });
  if (!r.count) throw new TaskError("not_retryable", "Only a failed email can be retried", false);
  const e = await prisma.emailJob.findUniqueOrThrow({ where: { id: emailId } });
  if (e.taskJobId) await prisma.taskJob.update({ where: { id: e.taskJobId }, data: { status: "queued", attempts: 0, errorCode: null, errorMessage: null } });
  await enqueue("email-send", { emailId: emailId.toString() }, `email-${emailId}-retry-${Date.now()}`);
  await writeAudit({ orgId, userId, action: "report.email_retried", target: emailId.toString() });
}

/** Admin retry of a failed report generation. */
export async function retryReport(runId: bigint, userId: bigint, orgId: bigint) {
  const r = await prisma.reportRun.updateMany({ where: { id: runId, orgId, status: "failed" }, data: { status: "queued" } });
  if (!r.count) throw new TaskError("not_retryable", "Only a failed report can be retried", false);
  const run = await prisma.reportRun.findUniqueOrThrow({ where: { id: runId } });
  if (run.taskJobId) await prisma.taskJob.update({ where: { id: run.taskJobId }, data: { status: "queued", attempts: 0, errorCode: null, errorMessage: null } });
  await enqueue("report-generate", { runId: runId.toString() }, `report-${runId}-retry-${Date.now()}`);
  await writeAudit({ orgId, userId, action: "report.retried", target: runId.toString() });
}

// ── scheduler ────────────────────────────────────────────────────────────────────────────────

/**
 * One scheduler tick (every minute, a single BullMQ repeatable job, so one worker at a time).
 * Each due schedule is claimed with a compare-and-set on nextRunAt, so a second tick or worker that
 * sees the same row does nothing. Due schedules run in parallel (REPORT_CONCURRENCY); one failing
 * never stops the others.
 */
export async function runDueSchedules(now = new Date()) {
  const due = await prisma.reportSchedule.findMany({
    where: { enabled: true, nextRunAt: { lte: now }, OR: [{ startAt: null }, { startAt: { lte: now } }] },
    include: { report: true }, take: 200, orderBy: { nextRunAt: "asc" },
  });
  const results = await mapLimit(due, REPORT_CONCURRENCY, async (s) => {
    try {
      if (s.endAt && s.endAt < now) { await prisma.reportSchedule.update({ where: { id: s.id }, data: { enabled: false, nextRunAt: null, lastStatus: "ended" } }); return "ended"; }
      const runAt = s.nextRunAt!;
      const period = scheduledPeriod(s.scheduleType, runAt, s.timezone);
      const key = executionKey(s.id, period);
      const next = nextRunAt(s.cron, s.timezone, now, { startAt: s.startAt, endAt: s.endAt });
      const claimed = await prisma.reportSchedule.updateMany({ where: { id: s.id, nextRunAt: runAt, enabled: true }, data: { nextRunAt: next, lastRunAt: now, lastRunKey: key, lastStatus: "queued" } });
      if (!claimed.count) return "taken";
      if (s.lastRunKey === key) return "duplicate";
      const rec = s.recipients as unknown;
      const recipients = Array.isArray(rec) || typeof rec === "string" ? { to: rec as string[], cc: s.cc as string[], bcc: s.bcc as string[] } : { to: [], cc: s.cc as string[], bcc: s.bcc as string[] };
      const brandId = (s.report.config as { brandId?: string } | null)?.brandId;
      await requestReport({
        orgId: s.report.orgId, brandId: s.report.brandId ?? (brandId ? BigInt(brandId) : null), type: s.report.type, from: period.from, to: period.to, timezone: s.timezone,
        format: s.format, scheduleId: s.id, reportId: s.reportId, createdBy: s.updatedBy ?? s.createdBy, recipients, idempotencyKey: key, emailDefaults: true,
      });
      return "queued";
    } catch (e) {
      await prisma.reportSchedule.update({ where: { id: s.id }, data: { lastStatus: `failed: ${(e as Error).message.slice(0, 150)}` } }).catch(() => {});
      logger.error("reports.schedule_failed", { scheduleId: s.id, code: (e as { code?: string }).code });
      return "failed";
    }
  });
  if (due.length) logger.info("reports.scheduler_tick", { due: due.length, results });
  return { due: due.length, results };
}

// ── maintenance ──────────────────────────────────────────────────────────────────────────────

/** Hourly: expire old files, put stuck work back in line, remove orphan files. */
export async function reportMaintenance(now = new Date()) {
  const expired = await prisma.reportRun.findMany({ where: { status: "completed", expiresAt: { lt: now } }, select: { id: true, fileKey: true }, take: 500 });
  await mapLimit(expired, 5, async (r) => { await removeFile(r.fileKey).catch(() => {}); await prisma.reportRun.update({ where: { id: r.id }, data: { status: "expired", fileKey: null } }); });
  const stuckCut = new Date(now.getTime() - 2 * REPORT_JOB_TIMEOUT_MS);
  const stuckRuns = await prisma.reportRun.updateMany({ where: { status: "generating", startedAt: { lt: stuckCut } }, data: { status: "failed", errorCode: "worker_lost", errorMessage: "The worker stopped while generating this report; retry it" } });
  const stuckEmails = await prisma.emailJob.updateMany({ where: { status: "sending", updatedAt: { lt: new Date(now.getTime() - 10 * 60_000) } }, data: { status: "failed", errorCode: "worker_lost", failureReason: "The worker stopped while sending; retry it" } });
  const tasks = await recoverStuckTasks(now);
  const known = new Set((await prisma.reportRun.findMany({ where: { fileKey: { not: null } }, select: { fileKey: true } })).map((r) => r.fileKey!));
  const orphans = await sweepOrphans(known);
  return { expired: expired.length, stuckRuns: stuckRuns.count, stuckEmails: stuckEmails.count, stuckTasks: tasks.length, orphans };
}

/** Registers the per-minute scheduler and the hourly maintenance on the reports queue (once per worker start). */
export async function registerReportJobs() {
  if (!queuesEnabled()) return false;
  const q = reportsQueue();
  await q.add("report-scheduler", {}, { jobId: "report-scheduler", repeat: { pattern: "* * * * *" }, attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } });
  await q.add("report-maintenance", {}, { jobId: "report-maintenance", repeat: { pattern: "17 * * * *" }, attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } });
  await q.add("alerts-evaluate", {}, { jobId: "alerts-evaluate", repeat: { pattern: "23 * * * *" }, attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } });
  await q.add("alerts-digest", {}, { jobId: "alerts-digest", repeat: { pattern: process.env.ALERT_DIGEST_CRON ?? "0 9 * * *", tz: DEFAULT_TZ }, attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 50 } });
  return true;
}
