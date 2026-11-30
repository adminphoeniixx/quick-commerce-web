// Create / update / delete report schedules (admin). Keeps one Report definition per schedule.
import type { ReportFormat } from "@prisma/client";
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { TaskError } from "@/lib/tasks/runner";
import { reportDef } from "./definitions";
import { DEFAULT_TZ } from "./period";
import { cronFor, nextRunAt, validateCron } from "./schedule";
import { checkRecipients } from "./service";
import type { ScheduleType } from "./period";

export interface ScheduleInput {
  type: string; brandId?: string | null; scheduleType: ScheduleType; time?: string; cron?: string | null; timezone?: string; format: ReportFormat;
  enabled?: boolean; startAt?: string | null; endAt?: string | null; to: string[]; cc: string[]; bcc: string[];
}

function prepare(i: ScheduleInput) {
  const def = reportDef(i.type);
  if (!def) throw new TaskError("unknown_report", `Unknown report type "${i.type}"`, false);
  const tz = i.timezone || DEFAULT_TZ;
  let cron: string;
  try { cron = cronFor(i.scheduleType, i.time, i.cron); validateCron(cron, tz); } catch (e) { throw new TaskError("invalid_schedule", (e as Error).message, false); }
  const rec = checkRecipients({ to: i.to, cc: i.cc, bcc: i.bcc });
  // To may be empty: the org's default recipients (Reports › Settings) are always added when it sends.
  const startAt = i.startAt ? new Date(i.startAt) : null, endAt = i.endAt ? new Date(i.endAt) : null;
  if (startAt && endAt && endAt <= startAt) throw new TaskError("invalid_schedule", "End date must be after the start date", false);
  return { def, tz, cron, rec, startAt, endAt };
}

async function assertBrand(orgId: bigint, brandId?: string | null) {
  if (!brandId) return null;
  const b = await prisma.brand.findFirst({ where: { id: BigInt(brandId), orgId }, select: { id: true } });
  if (!b) throw new TaskError("brand_not_found", "Brand not found", false);
  return b.id;
}

/** Same org + report + brand + timing + timezone + format = duplicate. */
async function duplicateOf(orgId: bigint, type: string, brandId: bigint | null, cron: string, tz: string, format: ReportFormat, exceptId?: bigint) {
  return prisma.reportSchedule.findFirst({ where: { cron, timezone: tz, format, report: { orgId, type, brandId }, ...(exceptId ? { NOT: { id: exceptId } } : {}) }, select: { id: true } });
}

export async function createSchedule(orgId: bigint, userId: bigint, i: ScheduleInput) {
  const p = prepare(i);
  const brandId = await assertBrand(orgId, i.brandId);
  if (await duplicateOf(orgId, p.def.type, brandId, p.cron, p.tz, i.format)) throw new TaskError("duplicate_schedule", "This report already has the same schedule", false);
  const enabled = i.enabled ?? true;
  const s = await prisma.reportSchedule.create({
    data: {
      cron: p.cron, format: i.format, recipients: p.rec.to, cc: p.rec.cc, bcc: p.rec.bcc, enabled, scheduleType: i.scheduleType, timezone: p.tz,
      startAt: p.startAt, endAt: p.endAt, nextRunAt: enabled ? nextRunAt(p.cron, p.tz, new Date(), p) : null, createdBy: userId, updatedBy: userId,
      report: { create: { orgId, brandId, name: p.def.title, type: p.def.type, config: brandId ? { brandId: brandId.toString() } : {}, createdBy: userId } },
    },
    include: { report: true },
  });
  await writeAudit({ orgId, userId, action: "report.schedule_created", target: s.id.toString(), meta: { type: p.def.type, cron: p.cron, timezone: p.tz } });
  return s;
}

export async function updateSchedule(orgId: bigint, userId: bigint, id: bigint, i: ScheduleInput) {
  const cur = await prisma.reportSchedule.findFirst({ where: { id, report: { orgId } }, include: { report: true } });
  if (!cur) throw new TaskError("not_found", "Schedule not found", false);
  const p = prepare(i);
  const brandId = await assertBrand(orgId, i.brandId);
  if (await duplicateOf(orgId, p.def.type, brandId, p.cron, p.tz, i.format, id)) throw new TaskError("duplicate_schedule", "This report already has the same schedule", false);
  const enabled = i.enabled ?? cur.enabled;
  // nextRunAt is recomputed from now: an edit never triggers a catch-up run, and lastRunKey still
  // blocks a second report for a period that already ran.
  const s = await prisma.reportSchedule.update({
    where: { id },
    data: {
      cron: p.cron, format: i.format, recipients: p.rec.to, cc: p.rec.cc, bcc: p.rec.bcc, enabled, scheduleType: i.scheduleType, timezone: p.tz,
      startAt: p.startAt, endAt: p.endAt, nextRunAt: enabled ? nextRunAt(p.cron, p.tz, new Date(), p) : null, updatedBy: userId,
      report: { update: { brandId, name: p.def.title, type: p.def.type, config: brandId ? { brandId: brandId.toString() } : {} } },
    },
    include: { report: true },
  });
  await writeAudit({ orgId, userId, action: enabled ? "report.schedule_updated" : "report.schedule_disabled", target: id.toString(), meta: { cron: p.cron, enabled } });
  return s;
}

export async function setScheduleEnabled(orgId: bigint, userId: bigint, id: bigint, enabled: boolean) {
  const cur = await prisma.reportSchedule.findFirst({ where: { id, report: { orgId } } });
  if (!cur) throw new TaskError("not_found", "Schedule not found", false);
  const s = await prisma.reportSchedule.update({ where: { id }, data: { enabled, nextRunAt: enabled ? nextRunAt(cur.cron, cur.timezone, new Date(), cur) : null, updatedBy: userId }, include: { report: true } });
  await writeAudit({ orgId, userId, action: enabled ? "report.schedule_enabled" : "report.schedule_disabled", target: id.toString() });
  return s;
}

/** Deleting stops future runs at once (the row is gone); past reports and emails stay in history. */
export async function deleteSchedule(orgId: bigint, userId: bigint, id: bigint) {
  const cur = await prisma.reportSchedule.findFirst({ where: { id, report: { orgId } }, select: { id: true, reportId: true } });
  if (!cur) throw new TaskError("not_found", "Schedule not found", false);
  await prisma.reportSchedule.delete({ where: { id } });
  if (!(await prisma.reportSchedule.count({ where: { reportId: cur.reportId } }))) await prisma.report.delete({ where: { id: cur.reportId } });
  await writeAudit({ orgId, userId, action: "report.schedule_deleted", target: id.toString() });
}
