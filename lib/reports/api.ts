// Shared bits for the /api/reports/* routes: who may call them, request schemas, and JSON views.
// Report monitoring and actions are admin-only: report:manage (OWNER, ORG_ADMIN).
import { z } from "zod";
import type { EmailJob, ReportRun, ReportSchedule, TaskJob, Report } from "@prisma/client";
import { requireSession, assertCsrf, type Session } from "@/lib/auth/session";
import { requirePermission, resolveOrgId } from "@/lib/rbac/authorize";
import { BadRequest, NotFound } from "@/lib/http";
import { TaskError } from "@/lib/tasks/runner";
import { splitAddresses } from "@/lib/mailer";

export async function reportAdmin(req: Request, write = false): Promise<{ session: Session; orgId: bigint }> {
  if (write) assertCsrf(req);
  const session = await requireSession(req);
  const orgId = resolveOrgId(session, new URL(req.url).searchParams.get("orgId"));
  await requirePermission(session, orgId, "report:manage");
  return { session, orgId };
}

export const idParam = (v: string) => { if (!/^\d{1,18}$/.test(v ?? "")) throw NotFound(); return BigInt(v); };

/** TaskError (validation, bad recipient, …) → 400 with its safe message; everything else re-thrown. */
export function asBadRequest(e: unknown): never {
  if (e instanceof TaskError && !e.retryable) throw BadRequest(e.userMessage);
  if (e instanceof RangeError) throw BadRequest(e.message);
  throw e;
}

const emails = z.union([z.array(z.string().max(254)).max(50), z.string().max(5000)]).optional();
export const recipientsSchema = { to: emails, cc: emails, bcc: emails };
/** Accepts an array or a comma/semicolon separated string; validation happens in checkRecipients. */
export const asList = (v: string[] | string | undefined) => (Array.isArray(v) ? v : v ? splitAddresses(v) : []);
export const formatSchema = z.enum(["PDF", "XLSX", "CSV"]);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const runRequestSchema = z.object({
  type: z.string().min(1).max(60), from: date, to: date, timezone: z.string().max(60).optional(), format: formatSchema,
  brandId: z.string().regex(/^\d+$/).nullable().optional(),
  email: z.object(recipientsSchema).optional(), // optional: email the file once it is generated
  emailDefaults: z.boolean().optional(), // also email the org's default recipients
});

export const scheduleSchema = z.object({
  type: z.string().min(1).max(60), brandId: z.string().regex(/^\d+$/).nullable().optional(),
  scheduleType: z.enum(["daily", "weekly", "monthly", "custom"]), time: z.string().regex(/^\d{1,2}:\d{2}$/).default("08:00"),
  cron: z.string().max(100).nullable().optional(), timezone: z.string().max(60).optional(), format: formatSchema,
  enabled: z.boolean().default(true), startAt: z.string().datetime().nullable().optional(), endAt: z.string().datetime().nullable().optional(),
  ...recipientsSchema,
});

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const day = (d: Date) => d.toISOString().slice(0, 10);

export const runView = (r: ReportRun) => ({
  id: r.id.toString(), type: r.type, title: r.title, from: day(r.periodStart), to: day(r.periodEnd), timezone: r.timezone, format: r.format, status: r.status,
  fileName: r.fileName, fileSize: r.fileSize, rowCount: r.rowCount, partial: r.partial, summary: r.summary, errorCode: r.errorCode, errorMessage: r.errorMessage,
  scheduleId: r.scheduleId?.toString() ?? null, createdAt: iso(r.createdAt), completedAt: iso(r.completedAt), expiresAt: iso(r.expiresAt),
});

export const emailView = (e: EmailJob & { reportRun?: Pick<ReportRun, "title"> | null }) => ({
  id: e.id.toString(), reportRunId: e.reportRunId?.toString() ?? null, report: e.reportRun?.title ?? null, to: e.to, cc: e.cc, bcc: e.bcc, subject: e.subject,
  attachmentName: e.attachmentName, attachmentSize: e.attachmentSize, status: e.status, attempts: e.attempts, maxAttempts: e.maxAttempts,
  messageId: e.messageId, smtpResponse: e.smtpResponse, errorCode: e.errorCode, failureReason: e.failureReason, sentAt: iso(e.sentAt), failedAt: iso(e.failedAt), createdAt: iso(e.createdAt),
});

export const taskView = (t: TaskJob) => ({
  id: t.id.toString(), name: t.name, status: t.status, attempts: t.attempts, maxAttempts: t.maxAttempts, input: t.input, result: t.result,
  errorCode: t.errorCode, errorMessage: t.errorMessage, retryable: t.retryable, durationMs: t.durationMs,
  startedAt: iso(t.startedAt), finishedAt: iso(t.finishedAt), nextRetryAt: iso(t.nextRetryAt), createdAt: iso(t.createdAt),
});

export const scheduleView = (s: ReportSchedule & { report: Report }) => ({
  id: s.id.toString(), type: s.report.type, name: s.report.name, brandId: s.report.brandId?.toString() ?? null, scheduleType: s.scheduleType, cron: s.cron, timezone: s.timezone,
  format: s.format, enabled: s.enabled, to: s.recipients, cc: s.cc, bcc: s.bcc, startAt: iso(s.startAt), endAt: iso(s.endAt),
  nextRunAt: iso(s.nextRunAt), lastRunAt: iso(s.lastRunAt), lastStatus: s.lastStatus, createdAt: iso(s.createdAt), updatedAt: iso(s.updatedAt),
});
