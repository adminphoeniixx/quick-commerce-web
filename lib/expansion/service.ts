// Builds and stores the dark store action plan for one brand from its latest Location analytics
// snapshot, then (for the previous run) records what happened to the lines the seller acted on.
// Runs after every successful Location analytics sync and on "Refresh plan".
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { bestRanks } from "@/lib/seller/locations";
import { reviewPlan } from "./agent";
import { buildPlan, LOW_COVER_DAYS, summarize, type ProductRow, type Signals } from "./score";

// Blinkit groups some cities into regions in Location analytics; stock and ads use the city name.
const REGION: Record<string, string> = { gurgaon: "hr-ncr", gurugram: "hr-ncr", faridabad: "hr-ncr", noida: "up-ncr", "greater noida": "up-ncr", ghaziabad: "up-ncr", bengaluru: "bangalore" };
export const regionKey = (city: string) => { const k = city.trim().toLowerCase(); return REGION[k] ?? k; };

async function signals(brandId: bigint, platformId: number, facilityIds: number[]): Promise<Signals> {
  const [rankRows, campaigns, inv] = await Promise.all([
    prisma.searchListingObservation.findMany({
      where: { brandId, platformId, facilityId: { in: facilityIds }, snapshotDate: { gte: new Date(Date.now() - 30 * 86_400_000) } },
      select: { facilityId: true, snapshotDate: true, city: true, keyword: true, productId: true, rank: true, organicRank: true, isAd: true },
    }),
    prisma.adCampaign.findMany({ where: { brandId, status: "ACTIVE" }, select: { cities: true, productIds: true } }),
    prisma.$queryRaw<{ itemId: string; city: string; sellable: number; sold7d: number }[]>`
      SELECT "itemId", city, SUM("totalSellable")::int AS sellable, SUM("sold7d")::int AS sold7d FROM "ChannelInventory"
      WHERE "brandId" = ${brandId} AND "snapshotDate" = (SELECT MAX("snapshotDate") FROM "ChannelInventory" WHERE "brandId" = ${brandId}) GROUP BY 1, 2`,
  ]);
  // area rank: each store's newest run; a product searched there but not found = null
  const newest = new Map<number, number>();
  for (const r of rankRows) newest.set(r.facilityId!, Math.max(newest.get(r.facilityId!) ?? 0, r.snapshotDate.getTime()));
  const areaRank = new Map<string, number | null>();
  const byStore = new Map<number, typeof rankRows>();
  for (const r of rankRows) if (r.snapshotDate.getTime() === newest.get(r.facilityId!)) (byStore.get(r.facilityId!) ?? byStore.set(r.facilityId!, []).get(r.facilityId!)!).push(r);
  for (const [f, rows] of byStore) for (const [pid, b] of bestRanks(rows)) areaRank.set(`${pid}|${f}`, b.adOnly ? null : b.rank);
  const adCoverage = new Set<string>();
  for (const c of campaigns) for (const pid of c.productIds) for (const city of c.cities) adCoverage.add(`${pid}|${regionKey(city)}`);
  const stockCover = new Map<string, number>();
  for (const i of inv) {
    const k = `${i.itemId}|${regionKey(i.city)}`;
    const cover = i.sold7d > 0 ? i.sellable / (i.sold7d / 7) : i.sellable > 0 ? Infinity : 0;
    stockCover.set(k, Math.min(stockCover.get(k) ?? Infinity, cover));
  }
  return { areaRank, searchedStores: new Set(byStore.keys()), adCoverage, hasAds: campaigns.length > 0, stockCover };
}

/** Builds (or rebuilds) the plan for the brand's latest snapshot. Idempotent per snapshot. */
export async function buildExpansionPlan(orgId: bigint, brandId: bigint, platformId: number, now = new Date()) {
  const latest = await prisma.sellerLocationProduct.findFirst({ where: { brandId, platformId }, orderBy: { snapshotDate: "desc" }, select: { snapshotDate: true } });
  if (!latest) return null;
  const snapshotDate = latest.snapshotDate;
  const run = await prisma.expansionRun.upsert({
    where: { brandId_platformId_snapshotDate: { brandId, platformId, snapshotDate } },
    create: { orgId, brandId, platformId, snapshotDate }, update: { status: "running", error: null, finishedAt: null },
  });
  try {
    const [products, stores, cities] = await Promise.all([
      prisma.sellerLocationProduct.findMany({ where: { brandId, platformId, snapshotDate } }),
      prisma.sellerLocationStore.findMany({ where: { brandId, platformId, snapshotDate }, select: { facilityId: true, name: true, cityId: true } }),
      prisma.sellerLocationCity.findMany({ where: { brandId, platformId, snapshotDate }, select: { cityId: true, cityName: true } }),
    ]);
    const storeName = new Map(stores.map((s) => [s.facilityId, s.name])), cityName = new Map(cities.map((c) => [c.cityId, c.cityName]));
    const rows: ProductRow[] = products.map((p) => ({
      facilityId: p.facilityId, cityName: cityName.get(p.cityId) ?? "", storeName: storeName.get(p.facilityId) ?? String(p.facilityId), productId: p.productId, itemId: p.itemId,
      productName: p.name, level: p.level, status: p.status, cpd: p.cpd, cpdTarget: p.cpdTarget, gmv: p.gmv, gmvTarget: p.gmvTarget, complaintPct: p.complaintPct,
      complaintTarget: p.complaintTarget, availabilityPct: p.availabilityPct, availabilityTarget: p.availabilityTarget, periodEnd: p.periodEnd, remarks: p.remarks,
    }));
    const lines = buildPlan(rows, await signals(brandId, platformId, stores.map((s) => s.facilityId)), now);
    const ai = await reviewPlan(lines, orgId);
    const sum = summarize(lines);
    // keep the seller's decisions when a snapshot is rebuilt
    const prior = new Map((await prisma.expansionAction.findMany({ where: { runId: run.id, status: { not: "open" } }, select: { productId: true, facilityId: true, status: true, decidedBy: true, decidedAt: true } }))
      .map((a) => [`${a.productId}|${a.facilityId}`, a]));
    await prisma.$transaction([
      prisma.expansionAction.deleteMany({ where: { runId: run.id } }),
      prisma.expansionAction.createMany({
        data: lines.map((l, i) => {
          const d = prior.get(`${l.row.productId}|${l.row.facilityId}`), v = ai.verdicts.get(i);
          return {
            runId: run.id, orgId, brandId, facilityId: l.row.facilityId, cityName: l.row.cityName, storeName: l.row.storeName, productId: l.row.productId,
            productName: l.row.productName, level: l.row.level, bucket: l.bucket, score: l.score, atStake: l.atStake, daysLeft: l.daysLeft,
            tags: l.tags, actions: l.actions as never, metrics: l.metrics as never, ai: v ? (v as never) : undefined,
            status: d?.status ?? "open", decidedBy: d?.decidedBy ?? null, decidedAt: d?.decidedAt ?? null,
          };
        }),
      }),
      prisma.expansionRun.update({ where: { id: run.id }, data: { status: "completed", counts: sum.counts, atStake: sum.atStake, aiMode: ai.mode, model: ai.model, finishedAt: new Date() } }),
    ]);
    await recordOutcomes(brandId, platformId, snapshotDate, rows);
    await ensureWeeklyPlanEmail(orgId, brandId).catch((e) => logger.warn("expansion.weekly_schedule_failed", { error: (e as Error).message }));
    logger.info("expansion.plan_built", { brandId, snapshot: snapshotDate.toISOString().slice(0, 10), ...sum.counts, aiMode: ai.mode });
    return prisma.expansionRun.findUnique({ where: { id: run.id } });
  } catch (e) {
    await prisma.expansionRun.update({ where: { id: run.id }, data: { status: "failed", error: (e as Error).message.slice(0, 300), finishedAt: new Date() } });
    throw e;
  }
}

/**
 * Learning loop: for lines of EARLIER runs that the seller accepted, look at this snapshot and record
 * whether the product met its target, is still live, or was delisted. Shown as the plan's track record.
 */
export async function recordOutcomes(brandId: bigint, platformId: number, snapshotDate: Date, rows: ProductRow[]) {
  const open = await prisma.expansionAction.findMany({
    where: { brandId, outcome: null, status: { in: ["accepted", "done"] }, bucket: { in: ["delist_risk", "recall"] }, run: { platformId, snapshotDate: { lt: snapshotDate } } },
    select: { id: true, productId: true, facilityId: true },
  });
  const now = new Map(rows.map((r) => [`${r.productId}|${r.facilityId}`, r]));
  for (const a of open) {
    const r = now.get(`${a.productId}|${a.facilityId}`);
    const live = r && ["ACTIVE", "TRIAL"].includes((r.status ?? "").toUpperCase());
    const met = r && ((r.cpd != null && r.cpdTarget != null && r.cpd >= r.cpdTarget) || (r.gmv != null && r.gmvTarget != null && r.gmv >= r.gmvTarget));
    await prisma.expansionAction.update({ where: { id: a.id }, data: { outcome: !live ? "delisted" : met ? "met_target" : "still_live", outcomeAt: new Date() } });
  }
  return open.length;
}

/** First plan for a brand: a weekly Monday 9 AM email of it to the org's default recipients (admins can edit or delete it). */
async function ensureWeeklyPlanEmail(orgId: bigint, brandId: bigint) {
  const has = await prisma.reportSchedule.findFirst({ where: { report: { orgId, brandId, type: "dark_store_action_plan" } }, select: { id: true } });
  if (has) return;
  const owner = await prisma.membership.findFirst({ where: { orgId, role: "OWNER" }, select: { userId: true } });
  if (!owner) return; // schedules and their audit entries belong to a person
  const { createSchedule } = await import("@/lib/reports/schedules");
  await createSchedule(orgId, owner.userId, { type: "dark_store_action_plan", brandId: brandId.toString(), scheduleType: "weekly", time: "09:00", format: "PDF", to: [], cc: [], bcc: [] });
}

export { LOW_COVER_DAYS };
