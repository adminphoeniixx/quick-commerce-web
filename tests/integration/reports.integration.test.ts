// Report pipeline against a real database: generate → file → email (dry-run / stubbed SMTP),
// idempotency, failure isolation, retry rules, scheduler de-duplication and stuck-job recovery.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { HAS_DB } from "../setup";

const storage = mkdtempSync(path.join(tmpdir(), "qcp-reports-it-"));
process.env.REPORT_STORAGE_DIR = storage;
delete process.env.REDIS_URL; // in-process pipeline (no BullMQ) for the test

const { prisma } = await import("@/lib/db");
const svc = await import("@/lib/reports/service");
const { createSchedule } = await import("@/lib/reports/schedules");
const { filePath } = await import("@/lib/reports/storage");
const mailer = await import("@/lib/mailer");

let orgId: bigint, brandId: bigint, userId: bigint, platformId: number;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = await f(); if (v) return v; if (Date.now() > end) throw new Error("timed out waiting"); await wait(100); }
}

beforeAll(async () => {
  if (!HAS_DB) return;
  const p = await prisma.platform.upsert({ where: { slug: "blinkit" }, create: { slug: "blinkit", name: "Blinkit" }, update: {} });
  platformId = p.id;
  const org = await prisma.organization.create({ data: { name: `ReportsOrg ${Date.now()}` } });
  orgId = org.id;
  brandId = (await prisma.brand.create({ data: { orgId, name: "ReportsBrand" } })).id;
  userId = (await prisma.user.create({ data: { email: `reports-${Date.now()}@example.test`, passwordHash: "x", emailVerified: true } })).id;
  const line = (i: number, day: string, status: string, gross: number) => ({ orgId, brandId, platformId, orderId: `O${i}`, itemId: "I1", orderDate: new Date(`${day}T00:00:00Z`), productName: i % 2 ? "Almonds" : "Seeds", status, quantity: 2, grossAmount: gross, totalTax: gross * 0.05, customerCity: "Gurugram", customerState: "Haryana" });
  await prisma.channelOrder.createMany({ data: [line(1, "2026-11-20", "DELIVERED", 100), line(2, "2026-11-20", "DELIVERED", 50), line(3, "2026-11-20", "CANCELLED", 70), line(4, "2026-11-21", "DELIVERED", 30), line(5, "2026-11-19", "DELIVERED", 999)] });
});

afterAll(async () => {
  if (!HAS_DB) return;
  await prisma.emailJob.deleteMany({ where: { orgId } });
  await prisma.reportSettings.deleteMany({ where: { orgId } });
  await prisma.taskJob.deleteMany({ where: { orgId } });
  await prisma.reportRun.deleteMany({ where: { orgId } });
  await prisma.report.deleteMany({ where: { orgId } });
  await prisma.auditLog.deleteMany({ where: { orgId } });
  await prisma.channelOrder.deleteMany({ where: { orgId } });
  await prisma.brand.deleteMany({ where: { orgId } });
  await prisma.organization.deleteMany({ where: { id: orgId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  rmSync(storage, { recursive: true, force: true });
  await prisma.$disconnect();
});

describe.skipIf(!HAS_DB)("report pipeline", () => {
  it("generates in the background with correct totals, then emails it (dry-run)", async () => {
    process.env.REPORT_EMAIL_DRY_RUN = "true";
    const { run } = await svc.requestReport({ orgId, brandId, type: "daily_sales", from: "2026-11-20", to: "2026-11-20", timezone: "Asia/Kolkata", format: "CSV", createdBy: userId, recipients: { to: ["ops@example.com", "OPS@example.com"] } });
    expect(run.status).toBe("queued");
    const done = await until(async () => { const r = await prisma.reportRun.findUnique({ where: { id: run.id } }); return r?.status === "completed" && r; });
    const metrics = (done.summary as { metrics: { label: string; value: number }[] }).metrics;
    expect(metrics.find((m) => m.label === "Gross sales")!.value).toBe(150); // 20 Nov, delivered only, IST day boundaries
    expect(done.rowCount).toBe(2);
    expect(existsSync(filePath(done.fileKey!))).toBe(true);
    const email = await until(async () => { const e = await prisma.emailJob.findFirst({ where: { reportRunId: run.id } }); return e?.status === "sent" && e; });
    expect(email.to).toEqual(["ops@example.com"]);
    expect(email.messageId).toMatch(/^dry-run-/);
    expect(email.subject).toBe("Daily Sales Report - 20 Nov 2026");
    const tasks = await until(async () => {
      const t = await prisma.taskJob.findMany({ where: { orgId, id: { in: [done.taskJobId!, email.taskJobId!] } } });
      return t.length === 2 && t.every((x) => x.status === "completed") && t;
    });
    expect(tasks.map((t) => t.name).sort()).toEqual(["email.send", "report.generate"]);
  });

  it("the same idempotency key never makes a second report or email", async () => {
    process.env.REPORT_EMAIL_DRY_RUN = "true";
    const req = { orgId, brandId, type: "revenue", from: "2026-11-20", to: "2026-11-21", format: "XLSX" as const, recipients: { to: ["a@example.com"] }, idempotencyKey: `it-idem-${Date.now()}` };
    const [a, b] = await Promise.all([svc.requestReport(req), svc.requestReport(req)]);
    expect(a.run.id).toBe(b.run.id);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    await until(async () => (await prisma.emailJob.findFirst({ where: { reportRunId: a.run.id, status: "sent" } })));
    await svc.generateReportRun(a.run.id); // a duplicate delivery of the job
    const out = await svc.processReportsJob("report-generate", { runId: a.run.id.toString() }); // what BullMQ stores
    expect(JSON.parse(JSON.stringify(out))).toEqual({ runId: a.run.id.toString(), status: "completed" });
    expect(await prisma.emailJob.count({ where: { reportRunId: a.run.id } })).toBe(1);
    expect(await prisma.reportRun.count({ where: { idempotencyKey: req.idempotencyKey } })).toBe(1);
  });

  it("adds the org's default recipients to every report email, once each", async () => {
    process.env.REPORT_EMAIL_DRY_RUN = "true";
    const { updateReportSettings } = await import("@/lib/reports/settings");
    await updateReportSettings(orgId, userId, { to: ["Nitin <nitin@example.com>", "ops@example.com"], bcc: ["audit@example.com"] });
    const { run } = await svc.requestReport({ orgId, brandId, type: "orders", from: "2026-11-20", to: "2026-11-20", format: "CSV", recipients: { to: ["OPS@example.com"] } });
    const e = await until(async () => { const x = await prisma.emailJob.findFirst({ where: { reportRunId: run.id } }); return x?.status === "sent" && x; });
    expect(e.to).toEqual(["OPS@example.com", "Nitin <nitin@example.com>"]);
    expect(e.bcc).toEqual(["audit@example.com"]);
    // defaults only (no report-specific recipients) also emails
    const only = await svc.requestReport({ orgId, brandId, type: "revenue", from: "2026-11-20", to: "2026-11-20", format: "CSV", emailDefaults: true });
    const e2 = await until(async () => { const x = await prisma.emailJob.findFirst({ where: { reportRunId: only.run.id } }); return x?.status === "sent" && x; });
    expect(e2.to).toEqual(["Nitin <nitin@example.com>", "ops@example.com"]);
    await updateReportSettings(orgId, userId, {});
  });

  it("validates input: unknown type, bad dates, bad recipients", async () => {
    await expect(svc.requestReport({ orgId, type: "nope", from: "2026-11-20", to: "2026-11-20", format: "PDF" })).rejects.toMatchObject({ code: "unknown_report" });
    await expect(svc.requestReport({ orgId, type: "orders", from: "2026-11-21", to: "2026-11-20", format: "PDF" })).rejects.toMatchObject({ code: "invalid_period" });
    await expect(svc.requestReport({ orgId, type: "orders", from: "2026-11-20", to: "2026-11-20", format: "PDF", recipients: { to: ["x@y.com\r\nBcc: evil@z.com"] } })).rejects.toMatchObject({ code: "invalid_recipient" });
  });

  it("a failed report is marked failed and sends no email", async () => {
    const run = await prisma.reportRun.create({ data: { orgId, type: "missing_type", title: "Broken", periodStart: new Date("2026-11-20"), periodEnd: new Date("2026-11-20"), timezone: "Asia/Kolkata", format: "PDF", idempotencyKey: `it-broken-${Date.now()}`, filters: { recipients: { to: ["a@example.com"] } } } });
    await expect(svc.generateReportRun(run.id)).rejects.toBeTruthy();
    const r = await prisma.reportRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(r.status).toBe("failed");
    expect(await prisma.emailJob.count({ where: { reportRunId: run.id } })).toBe(0);
    await expect(svc.createEmailJob(r, { to: ["a@example.com"] })).rejects.toMatchObject({ code: "report_not_ready" });
  });

  it("SMTP auth failure is permanent on the first attempt; a timeout is retried, then gives up", async () => {
    process.env.REPORT_EMAIL_DRY_RUN = "false";
    process.env.SMTP_HOST = "smtp.test.invalid"; process.env.SMTP_FROM = "reports@example.com";
    const run = (await prisma.reportRun.findFirst({ where: { orgId, status: "completed" } }))!;
    const mk = async (k: string) => prisma.emailJob.create({ data: { orgId, reportRunId: run.id, idempotencyKey: `it-${k}-${Date.now()}`, to: ["a@example.com"], subject: "S", maxAttempts: 3 } });
    try {
      mailer.setTransportForTests({ sendMail: async () => { throw Object.assign(new Error("535 Authentication failed"), { code: "EAUTH", responseCode: 535, response: "535 5.7.8 Authentication failed" }); } } as never);
      const auth = await mk("auth");
      await expect(svc.sendEmailJob(auth.id)).rejects.toMatchObject({ code: "smtp_auth_failed", retryable: false });
      expect(await prisma.emailJob.findUniqueOrThrow({ where: { id: auth.id } })).toMatchObject({ status: "permanently_failed", attempts: 1, errorCode: "smtp_auth_failed" });

      mailer.setTransportForTests({ sendMail: async () => { throw Object.assign(new Error("Connection timeout"), { code: "ETIMEDOUT" }); } } as never);
      const slow = await mk("slow");
      for (let i = 1; i <= 3; i++) await expect(svc.sendEmailJob(slow.id)).rejects.toMatchObject({ retryable: true });
      const s = await prisma.emailJob.findUniqueOrThrow({ where: { id: slow.id } });
      expect(s).toMatchObject({ status: "permanently_failed", attempts: 3 });
      await svc.sendEmailJob(slow.id); // no fourth attempt
      expect((await prisma.emailJob.findUniqueOrThrow({ where: { id: slow.id } })).attempts).toBe(3);

      mailer.setTransportForTests({ sendMail: async () => ({ messageId: "<ok@test>", response: "250 OK", accepted: ["a@example.com"], rejected: [] }) } as never);
      await svc.retryEmail(slow.id, userId, orgId);
      await until(async () => (await prisma.emailJob.findUniqueOrThrow({ where: { id: slow.id } })).status === "sent");
      expect((await prisma.emailJob.findUniqueOrThrow({ where: { id: slow.id } })).messageId).toBe("<ok@test>");
    } finally {
      mailer.setTransportForTests(null);
      delete process.env.SMTP_HOST; delete process.env.SMTP_FROM;
    }
  });

  it("a scheduled period runs once even when two ticks race", async () => {
    process.env.REPORT_EMAIL_DRY_RUN = "true";
    const s = await createSchedule(orgId, userId, { type: "daily_operations_summary", brandId: brandId.toString(), scheduleType: "daily", time: "08:00", timezone: "Asia/Kolkata", format: "PDF", to: ["boss@example.com"], cc: [], bcc: [] });
    await expect(createSchedule(orgId, userId, { type: "daily_operations_summary", brandId: brandId.toString(), scheduleType: "daily", time: "08:00", timezone: "Asia/Kolkata", format: "PDF", to: ["x@example.com"], cc: [], bcc: [] })).rejects.toMatchObject({ code: "duplicate_schedule" });
    const due = new Date("2026-11-21T02:30:00Z"); // 21 Nov 08:00 IST → reports 20 Nov
    await prisma.reportSchedule.update({ where: { id: s.id }, data: { nextRunAt: due } });
    await Promise.all([svc.runDueSchedules(new Date("2026-11-21T02:31:00Z")), svc.runDueSchedules(new Date("2026-11-21T02:31:00Z"))]);
    const runs = await prisma.reportRun.findMany({ where: { scheduleId: s.id } });
    expect(runs).toHaveLength(1);
    expect(runs[0].idempotencyKey).toBe(`sched:${s.id}:2026-11-20:2026-11-20`);
    const after = await prisma.reportSchedule.findUniqueOrThrow({ where: { id: s.id } });
    expect(after.nextRunAt!.getTime()).toBeGreaterThan(due.getTime());
    // the same period again (e.g. after an edit that moved nextRunAt back) still makes no second report
    await prisma.reportSchedule.update({ where: { id: s.id }, data: { nextRunAt: due } });
    await svc.runDueSchedules(new Date("2026-11-21T02:32:00Z"));
    expect(await prisma.reportRun.count({ where: { scheduleId: s.id } })).toBe(1);
    // a disabled schedule never runs
    await prisma.reportSchedule.update({ where: { id: s.id }, data: { enabled: false, nextRunAt: new Date("2026-11-22T02:30:00Z") } });
    await svc.runDueSchedules(new Date("2026-11-22T03:00:00Z"));
    expect(await prisma.reportRun.count({ where: { scheduleId: s.id } })).toBe(1);
    await until(async () => (await prisma.emailJob.findFirst({ where: { reportRunId: runs[0].id, status: "sent" } })));
    expect((await prisma.reportSchedule.findUniqueOrThrow({ where: { id: s.id } })).lastStatus).toBe("completed");
  });

  it("recovers work left behind by a crashed worker and expires old files", async () => {
    const stuck = await prisma.reportRun.create({ data: { orgId, type: "orders", title: "Stuck", periodStart: new Date("2026-11-20"), periodEnd: new Date("2026-11-20"), timezone: "Asia/Kolkata", format: "CSV", status: "generating", startedAt: new Date(Date.now() - 3 * 3_600_000), idempotencyKey: `it-stuck-${Date.now()}` } });
    const old = (await prisma.reportRun.findFirst({ where: { orgId, status: "completed", fileKey: { not: null } } }))!;
    await prisma.reportRun.update({ where: { id: old.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const m = await svc.reportMaintenance();
    expect(m.stuckRuns).toBeGreaterThanOrEqual(1);
    expect((await prisma.reportRun.findUniqueOrThrow({ where: { id: stuck.id } })).errorCode).toBe("worker_lost");
    const exp = await prisma.reportRun.findUniqueOrThrow({ where: { id: old.id } });
    expect(exp.status).toBe("expired");
    expect(existsSync(filePath(old.fileKey!))).toBe(false);
  });
});
