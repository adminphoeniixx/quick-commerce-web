// Runs the enabled alert rules of an org against its latest data and stores NEW alerts. The same item
// never alerts twice within its rule's cooldown: dedupeKey = rule + entity + cooldown window.
// Called after syncs (only the affected types) and by the hourly sweep. Emails go out in the 9 AM digest.
import type { AlertRule, AlertType } from "@prisma/client";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { NOT_SOLD_STATUS } from "@/lib/channels/ingest";
import { addDays, DEFAULT_TZ, localDate } from "@/lib/reports/period";
import { adSpendAlerts, availabilityDrop, delistRisk, priceChanges, rankDrops, salesAnomaly, stockAlerts, type Finding, type PricePoint, type RankPoint } from "./detectors";
import { ensureDefaultRules, ruleConfig } from "./rules";

const day = (d: Date) => d.toISOString().slice(0, 10);

async function salesFindings(brandId: bigint, brand: string, cfg: Record<string, number>, now: Date) {
  const yesterday = addDays(localDate(now, DEFAULT_TZ), -1);
  const rows = await prisma.$queryRaw<{ d: string; gross: number }[]>`
    SELECT to_char("orderDate", 'YYYY-MM-DD') AS d, SUM("grossAmount")::float8 AS gross FROM "ChannelOrder"
    WHERE "brandId" = ${brandId} AND "orderDate" BETWEEN ${addDays(yesterday, -28)}::date AND ${yesterday}::date AND status !~* ${NOT_SOLD_STATUS} GROUP BY 1`;
  if (!rows.length) return [];
  return salesAnomaly(new Map(rows.map((r) => [r.d, r.gross])), yesterday, { dropPct: cfg.dropPct, minDailySales: cfg.minDailySales }, brand);
}

async function stockFindings(brandId: bigint, cfg: Record<string, number>) {
  const rows = await prisma.$queryRaw<{ itemId: string; itemName: string; warehouse: string; city: string; sellable: number; sold7d: number; sold30d: number }[]>`
    SELECT "itemId", MAX("itemName") AS "itemName", "warehouseName" AS warehouse, MAX(city) AS city, SUM("totalSellable")::int AS sellable, SUM("sold7d")::int AS sold7d, SUM("sold30d")::int AS sold30d
    FROM "ChannelInventory" WHERE "brandId" = ${brandId} AND "snapshotDate" = (SELECT MAX("snapshotDate") FROM "ChannelInventory" WHERE "brandId" = ${brandId}) GROUP BY "itemId", "warehouseName"`;
  return stockAlerts(rows, { coverDays: cfg.coverDays });
}

async function availabilityFindings(brandId: bigint, brand: string, cfg: Record<string, number>) {
  const dates = await prisma.sellerLocationProduct.findMany({ where: { brandId }, distinct: ["snapshotDate"], orderBy: { snapshotDate: "desc" }, take: 2, select: { snapshotDate: true } });
  if (!dates.length) return [];
  const below = (d: Date) => prisma.sellerLocationProduct.findMany({
    where: { brandId, snapshotDate: d, status: { in: ["ACTIVE", "TRIAL"] }, availabilityPct: { not: null }, availabilityTarget: { not: null } },
    select: { name: true, facilityId: true, availabilityPct: true, availabilityTarget: true },
  }).then((r) => r.filter((x) => x.availabilityPct! < x.availabilityTarget!));
  const [now, before] = await Promise.all([below(dates[0].snapshotDate), dates[1] ? below(dates[1].snapshotDate) : Promise.resolve(null)]);
  const worst = [...now].sort((a, b) => a.availabilityPct! - b.availabilityPct!).slice(0, 10).map((x) => ({ product: x.name, store: String(x.facilityId), pct: x.availabilityPct }));
  return availabilityDrop({ count: now.length, date: day(dates[0].snapshotDate), worst }, before && dates[1] ? { count: before.length, date: day(dates[1].snapshotDate) } : null, { minIncrease: cfg.minIncrease }, brand);
}

async function searchDates(brandId: bigint) {
  return (await prisma.searchListingObservation.findMany({ where: { brandId }, distinct: ["snapshotDate"], orderBy: { snapshotDate: "desc" }, take: 2, select: { snapshotDate: true } })).map((r) => r.snapshotDate);
}

async function rankFindings(brandId: bigint, cfg: Record<string, number>) {
  const dates = await searchDates(brandId);
  if (dates.length < 2) return [];
  const own = new Set((await prisma.sellerLocationProduct.findMany({ where: { brandId }, distinct: ["productId"], select: { productId: true } })).map((r) => r.productId));
  const load = async (d: Date) => {
    const rows = await prisma.searchListingObservation.findMany({ where: { brandId, snapshotDate: d }, select: { keyword: true, city: true, location: true, facilityId: true, productId: true, name: true, organicRank: true, isOwn: true } });
    const pairs = new Set(rows.map((r) => `${r.keyword}|${r.location ?? r.city}`));
    const best = new Map<string, RankPoint>();
    for (const r of rows) {
      if (!r.isOwn && !own.has(r.productId)) continue;
      const area = r.location ?? r.city, k = `${r.keyword}|${area}|${r.productId}`, cur = best.get(k);
      if (!cur || (r.organicRank != null && (cur.rank == null || r.organicRank < cur.rank))) best.set(k, { keyword: r.keyword, area, productId: r.productId, product: r.name, rank: r.organicRank });
    }
    return { pairs, points: [...best.values()] };
  };
  const [latest, previous] = await Promise.all([load(dates[0]), load(dates[1])]);
  // a product searched again in the same keyword + area but missing now = disappeared
  const present = new Set(latest.points.map((p) => `${p.keyword}|${p.area}|${p.productId}`));
  const gone = previous.points.filter((p) => latest.pairs.has(`${p.keyword}|${p.area}`) && !present.has(`${p.keyword}|${p.area}|${p.productId}`)).map((p) => ({ ...p, rank: null }));
  return rankDrops([...latest.points, ...gone], previous.points, { positions: cfg.positions });
}

async function priceFindings(brandId: bigint, cfg: Record<string, number>) {
  const dates = await searchDates(brandId);
  if (dates.length < 2) return [];
  const load = async (d: Date): Promise<PricePoint[]> => (await prisma.$queryRaw<{ productId: string; name: string; brand: string | null; own: boolean; price: number }[]>`
    SELECT "productId", MAX(name) AS name, MAX("brandName") AS brand, BOOL_OR("isOwn") AS own, MIN(price)::float8 AS price
    FROM "SearchListingObservation" WHERE "brandId" = ${brandId} AND "snapshotDate" = ${d} AND price IS NOT NULL GROUP BY "productId"`);
  const [a, b] = await Promise.all([load(dates[0]), load(dates[1])]);
  return priceChanges(a, b, { changePct: cfg.changePct });
}

async function adFindings(brandId: bigint, cfg: Record<string, number>) {
  const last = await prisma.adCampaignDaily.findFirst({ where: { brandId }, orderBy: { date: "desc" }, select: { date: true } });
  if (!last) return [];
  const rows = await prisma.$queryRaw<{ campaignId: string; name: string | null; date: string; spend: number; sales: number }[]>`
    SELECT d."campaignId", MAX(c.name) AS name, to_char(d.date, 'YYYY-MM-DD') AS date, SUM(d.spend)::float8 AS spend, SUM(d."totalSales")::float8 AS sales
    FROM "AdCampaignDaily" d LEFT JOIN "AdCampaign" c ON c."brandId" = d."brandId" AND c."platformId" = d."platformId" AND c."campaignId" = d."campaignId"
    WHERE d."brandId" = ${brandId} AND d.date BETWEEN ${day(new Date(last.date.getTime() - 7 * 86_400_000))}::date AND ${day(last.date)}::date GROUP BY 1, 3`;
  return adSpendAlerts(rows.map((r) => ({ ...r, name: r.name ?? r.campaignId })), { spikeMultiple: cfg.spikeMultiple, minSpend: cfg.minSpend, minRoas: cfg.minRoas });
}

async function delistFindings(brandId: bigint, brand: string, cfg: Record<string, number>) {
  const run = await prisma.expansionRun.findFirst({ where: { brandId, status: "completed" }, orderBy: { snapshotDate: "desc" } });
  if (!run) return [];
  const lines = await prisma.expansionAction.findMany({ where: { runId: run.id, bucket: "delist_risk", status: { not: "dismissed" } }, orderBy: { score: "desc" }, select: { productName: true, storeName: true, daysLeft: true, atStake: true } });
  return delistRisk(lines.map((l) => ({ product: l.productName, store: l.storeName, daysLeft: l.daysLeft, atStake: l.atStake })), { withinDays: cfg.withinDays }, brand, day(run.snapshotDate));
}

const DETECT: Record<AlertType, (brandId: bigint, brand: string, cfg: Record<string, number>, now: Date) => Promise<Finding[]>> = {
  SALES_ANOMALY: (b, n, c, now) => salesFindings(b, n, c, now),
  STOCKOUT: (b, _n, c) => stockFindings(b, c).then((f) => f.filter((x) => x.type === "STOCKOUT")),
  LOW_STOCK: (b, _n, c) => stockFindings(b, c).then((f) => f.filter((x) => x.type === "LOW_STOCK")),
  AVAILABILITY_DROP: (b, n, c) => availabilityFindings(b, n, c),
  RANK_DROP: (b, _n, c) => rankFindings(b, c),
  AD_SPEND_SPIKE: (b, _n, c) => adFindings(b, c),
  PRICE_CHANGE: (b, _n, c) => priceFindings(b, c),
  DELIST_RISK: (b, n, c) => delistFindings(b, n, c),
};

/** Sync type → alert types worth re-checking right after it. */
export const AFTER_SYNC: Record<string, AlertType[]> = {
  sales: ["SALES_ANOMALY"], inventory: ["STOCKOUT", "LOW_STOCK"], locations: ["AVAILABILITY_DROP", "DELIST_RISK"],
  search: ["RANK_DROP", "PRICE_CHANGE"], ads: ["AD_SPEND_SPIKE"],
};

export const dedupeKey = (rule: Pick<AlertRule, "id" | "cooldownMinutes">, entity: string, now: Date) =>
  `${rule.id}:${entity}:${Math.floor(now.getTime() / (Math.max(5, rule.cooldownMinutes) * 60_000))}`.slice(0, 400);

/** Evaluates the org's enabled rules (optionally only some types). Returns how many NEW alerts were stored. */
export async function evaluateAlerts(orgId: bigint, onlyTypes?: AlertType[], now = new Date()) {
  await ensureDefaultRules(orgId);
  const [rules, brands] = await Promise.all([
    prisma.alertRule.findMany({ where: { orgId, enabled: true, ...(onlyTypes ? { type: { in: onlyTypes } } : {}) } }),
    prisma.brand.findMany({ where: { orgId }, select: { id: true, name: true } }),
  ]);
  let created = 0;
  for (const rule of rules) {
    const cfg = ruleConfig(rule.type, rule.config);
    for (const b of brands.filter((x) => rule.brandId == null || x.id === rule.brandId)) {
      try {
        const findings = await DETECT[rule.type](b.id, b.name, cfg, now);
        if (!findings.length) continue;
        const r = await prisma.alert.createMany({
          data: findings.map((f) => ({ alertRuleId: rule.id, orgId, brandId: b.id, severity: f.severity, title: f.title.slice(0, 300), entity: f.entity.slice(0, 300),
            dedupeKey: dedupeKey(rule, f.entity, now), payload: JSON.parse(JSON.stringify(f.payload)) as Prisma.InputJsonValue })),
          skipDuplicates: true,
        });
        created += r.count;
      } catch (e) {
        logger.error("alerts.detector_failed", { orgId, type: rule.type, brandId: b.id, error: (e as Error).message });
      }
    }
    await prisma.alertRule.update({ where: { id: rule.id }, data: { lastEvaluatedAt: now } });
  }
  if (created) logger.info("alerts.created", { orgId, created });
  return created;
}

/** Hourly: every org that has brands. */
export async function evaluateAllOrgs(now = new Date()) {
  const orgs = await prisma.brand.findMany({ distinct: ["orgId"], select: { orgId: true } });
  let total = 0;
  for (const o of orgs) total += await evaluateAlerts(o.orgId, undefined, now).catch((e) => { logger.error("alerts.org_failed", { orgId: o.orgId, error: (e as Error).message }); return 0; });
  return { orgs: orgs.length, created: total };
}
