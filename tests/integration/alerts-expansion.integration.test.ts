// Dark store action plan + alerts against a real database: plan build (rule-based, no model), decisions
// survive a rebuild, outcomes, alert dedupe / cooldown, and the daily digest email (dry-run).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HAS_DB } from "../setup";

delete process.env.REDIS_URL;
delete process.env.MODEL_ACCESS_KEY; // rule-based path; the AI path is unit-tested with a fake model
process.env.REPORT_EMAIL_DRY_RUN = "true";

const { prisma } = await import("@/lib/db");
const { buildExpansionPlan } = await import("@/lib/expansion/service");
const { evaluateAlerts } = await import("@/lib/alerts/evaluate");
const { sendAlertDigests } = await import("@/lib/reports/service");
const { updateReportSettings } = await import("@/lib/reports/settings");

let orgId: bigint, brandId: bigint, platformId: number, userId: bigint;
const D = (s: string) => new Date(`${s}T00:00:00Z`);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function snapshot(date: string, rows: { facilityId: number; productId: string; status: string; cpd: number; gmv: number; periodEnd: string; avail?: number; remarks?: string[] }[]) {
  await prisma.sellerLocationCity.create({ data: { orgId, brandId, platformId, snapshotDate: D(date), cityId: 1, cityName: "HR-NCR", active: 1 } });
  await prisma.sellerLocationStore.createMany({ data: [...new Set(rows.map((r) => r.facilityId))].map((f) => ({ orgId, brandId, platformId, snapshotDate: D(date), cityId: 1, facilityId: f, name: `Gurgaon Store ${f}` })) });
  await prisma.sellerLocationProduct.createMany({ data: rows.map((r) => ({
    orgId, brandId, platformId, snapshotDate: D(date), cityId: 1, facilityId: r.facilityId, productId: r.productId, name: `Product ${r.productId}`, level: "L3", status: r.status,
    cpd: r.cpd, cpdTarget: 0.2, gmv: r.gmv, gmvTarget: 33, availabilityPct: r.avail ?? 90, availabilityTarget: 50, complaintPct: 0, complaintTarget: 3, periodEnd: D(r.periodEnd), remarks: r.remarks ?? [],
  })) });
}

beforeAll(async () => {
  if (!HAS_DB) return;
  platformId = (await prisma.platform.upsert({ where: { slug: "blinkit" }, create: { slug: "blinkit", name: "Blinkit" }, update: {} })).id;
  orgId = (await prisma.organization.create({ data: { name: `AlertsOrg ${Date.now()}` } })).id;
  brandId = (await prisma.brand.create({ data: { orgId, name: "AlertsBrand" } })).id;
  userId = (await prisma.user.create({ data: { email: `alerts-${Date.now()}@example.test`, passwordHash: "x", emailVerified: true } })).id;
  await prisma.membership.create({ data: { userId, orgId, role: "OWNER" } });
  await updateReportSettings(orgId, userId, { to: ["Ops <ops@example.com>"] });
});

afterAll(async () => {
  if (!HAS_DB) return;
  await prisma.alert.deleteMany({ where: { orgId } });
  await prisma.alertRule.deleteMany({ where: { orgId } });
  await prisma.emailJob.deleteMany({ where: { orgId } });
  await prisma.taskJob.deleteMany({ where: { orgId } });
  await prisma.report.deleteMany({ where: { orgId } });
  await prisma.expansionRun.deleteMany({ where: { orgId } });
  await prisma.reportSettings.deleteMany({ where: { orgId } });
  for (const m of ["sellerLocationProduct", "sellerLocationStore", "sellerLocationCity"] as const) await (prisma[m] as unknown as { deleteMany: (a: unknown) => Promise<unknown> }).deleteMany({ where: { orgId } });
  await prisma.auditLog.deleteMany({ where: { orgId } });
  await prisma.membership.deleteMany({ where: { orgId } });
  await prisma.brand.deleteMany({ where: { orgId } });
  await prisma.organization.deleteMany({ where: { id: orgId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

describe.skipIf(!HAS_DB)("dark store action plan", () => {
  it("builds buckets from the latest snapshot, keeps decisions on rebuild, records outcomes", async () => {
    await snapshot("2026-11-27", [
      { facilityId: 1, productId: "A", status: "ACTIVE", cpd: 0.05, gmv: 4, periodEnd: "2026-12-05", avail: 20 }, // delist risk, stock cause
      { facilityId: 2, productId: "A", status: "ACTIVE", cpd: 0.3, gmv: 40, periodEnd: "2026-12-05" },              // leader
      { facilityId: 3, productId: "B", status: "INACTIVE", cpd: 0, gmv: 0, periodEnd: "2026-12-05", remarks: ["Blinkit has initiated recall of this item from this store due to lack of sales."] },
      { facilityId: 4, productId: "B", status: "LAUNCH_AWAITED", cpd: 0, gmv: 0, periodEnd: "2026-12-05" },
    ]);
    const run = await buildExpansionPlan(orgId, brandId, platformId, new Date("2026-11-28T06:00:00Z"));
    expect(run).toMatchObject({ status: "completed", aiMode: "deterministic-fallback", counts: { delist_risk: 1, recall: 1, launch: 1, leader: 1 } });
    expect(run!.atStake).toBe(29 * 7); // (33 - 4) × 7 days left
    const risk = (await prisma.expansionAction.findFirst({ where: { runId: run!.id, bucket: "delist_risk" } }))!;
    expect(risk.tags).toEqual(["stock"]);
    await prisma.expansionAction.update({ where: { id: risk.id }, data: { status: "accepted" } });
    const again = await buildExpansionPlan(orgId, brandId, platformId, new Date("2026-11-28T07:00:00Z"));
    expect(again!.id).toBe(run!.id);
    expect((await prisma.expansionAction.findFirst({ where: { runId: run!.id, bucket: "delist_risk" } }))!.status).toBe("accepted");
    // the first plan created the weekly email schedule once
    expect(await prisma.reportSchedule.count({ where: { report: { orgId, type: "dark_store_action_plan" } } })).toBe(1);
    // next snapshot: the accepted line met its target → outcome recorded
    await snapshot("2026-11-29", [{ facilityId: 1, productId: "A", status: "ACTIVE", cpd: 0.25, gmv: 35, periodEnd: "2026-12-05" }]);
    await buildExpansionPlan(orgId, brandId, platformId, new Date("2026-11-30T06:00:00Z"));
    const done = await prisma.expansionAction.findFirst({ where: { runId: run!.id, bucket: "delist_risk" } });
    expect(done!.outcome).toBe("met_target");
  });
});

describe.skipIf(!HAS_DB)("alerts", () => {
  it("creates default rules, never duplicates within the cooldown, and emails one daily digest", async () => {
    // availability got worse between the two snapshots above (1 → 0 lines); make it worse instead
    await prisma.sellerLocationProduct.updateMany({ where: { orgId, snapshotDate: D("2026-11-29") }, data: { availabilityPct: 10 } });
    await prisma.alertRule.deleteMany({ where: { orgId } });
    const now = new Date("2026-11-30T06:00:00Z");
    // a fresh plan for the latest snapshot with a delist risk inside 7 days
    await prisma.sellerLocationProduct.updateMany({ where: { orgId, snapshotDate: D("2026-11-29") }, data: { cpd: 0.01, gmv: 1 } });
    await buildExpansionPlan(orgId, brandId, platformId, now);
    const first = await evaluateAlerts(orgId, undefined, now);
    expect(first).toBeGreaterThanOrEqual(1);
    expect(await prisma.alertRule.count({ where: { orgId } })).toBe(8);
    const types = (await prisma.alert.findMany({ where: { orgId }, include: { rule: true } })).map((a) => a.rule.type).sort();
    expect(types).toContain("DELIST_RISK");
    expect(await evaluateAlerts(orgId, undefined, new Date(now.getTime() + 60_000))).toBe(0); // same window: no duplicates

    const { digests } = await sendAlertDigests(now);
    expect(digests).toBe(1);
    const email = await (async () => { for (let i = 0; i < 100; i++) { const e = await prisma.emailJob.findFirst({ where: { orgId, idempotencyKey: { startsWith: "alert-digest:" } } }); if (e?.status === "sent") return e; await wait(100); } return null; })();
    expect(email).toMatchObject({ status: "sent", to: ["Ops <ops@example.com>"] });
    expect(email!.subject).toMatch(/^Alerts 2026-11-30: \d+ new/);
    expect(await prisma.alert.count({ where: { orgId, status: "NEW" } })).toBe(0);
    expect((await sendAlertDigests(now)).digests).toBe(0); // nothing new: no second email
  });
});
