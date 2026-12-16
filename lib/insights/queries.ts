// Read models for the Instamart insights view (Ads → Account & insights with Instamart Ads chosen):
// ad breakdowns per period (AdBreakdownPeriod) and Sales Dashboard metrics (SalesInsightPeriod).
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { AdsScope, Range } from "@/lib/ads/queries";

const n = (v: unknown) => (v == null ? 0 : Number(v));
const optN = (v: unknown) => (v == null ? null : Number(v));
const iso = (d: Date) => d.toISOString().slice(0, 10);
const ratio = (a: number, b: number) => (b ? a / b : null);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
export const BREAKDOWN_DIMENSIONS = ["keyword", "product", "city"] as const;
export type BreakdownDimension = (typeof BREAKDOWN_DIMENSIONS)[number];

/** "from..to" from the query string, if it names a valid period. */
export function periodParam(url: URL, name = "period"): { from: string; to: string } | null {
  const [from, to] = (url.searchParams.get(name) ?? "").split("..");
  return from && to && ISO_DAY.test(from) && ISO_DAY.test(to) && from <= to ? { from, to } : null;
}

/** Ad breakdown for one synced period, summed over the brand's campaigns or for one of them.
 *  Default period: the newest one that overlaps `near`, else the newest. */
export async function adBreakdown(s: AdsScope, dimension: BreakdownDimension, period: { from: string; to: string } | null, opts: { campaignId?: string; near?: Range } = {}) {
  const one = opts.campaignId ? Prisma.sql`AND b."campaignId" = ${opts.campaignId}` : Prisma.empty;
  const periods = await prisma.$queryRaw<{ fromDate: Date; toDate: Date }[]>`
    SELECT DISTINCT "fromDate", "toDate" FROM "AdBreakdownPeriod" b
    WHERE "brandId" = ${s.brandId} AND "platformId" = ${s.platformId} AND dimension = ${dimension} ${one}
    ORDER BY "toDate" DESC, "fromDate" DESC LIMIT 24`;
  const list = periods.map((p) => ({ from: iso(p.fromDate), to: iso(p.toDate) }));
  const chosen = period && list.some((p) => p.from === period.from && p.to === period.to) ? period
    : list.find((p) => opts.near && p.from <= iso(opts.near.to) && p.to >= iso(opts.near.from)) ?? list[0];
  if (!chosen) return { periods: list, period: null, rows: [] };
  const rows = await prisma.$queryRaw<{ dimKey: string; label: string; matchType: string | null; adProperty: string | null; impressions: unknown; clicks: unknown; spend: unknown; atc: unknown; sales: unknown; conversions: unknown; adRank: unknown; campaigns: string[] }[]>`
    SELECT b."dimKey", MAX(b.label) AS label, MAX(b."matchType") AS "matchType", MAX(b."adProperty") AS "adProperty",
           SUM(b.impressions) AS impressions, SUM(b.clicks) AS clicks, SUM(b.spend) AS spend, SUM(b.atc) AS atc,
           SUM(b.sales) AS sales, SUM(b.conversions) AS conversions, AVG(b."adRank") AS "adRank",
           ARRAY_AGG(DISTINCT COALESCE(c.name, b."campaignId")) AS campaigns
    FROM "AdBreakdownPeriod" b
    LEFT JOIN "AdCampaign" c ON c."brandId" = b."brandId" AND c."platformId" = b."platformId" AND c."campaignId" = b."campaignId"
    WHERE b."brandId" = ${s.brandId} AND b."platformId" = ${s.platformId} AND b.dimension = ${dimension} ${one}
      AND b."fromDate" = ${chosen.from}::date AND b."toDate" = ${chosen.to}::date
    GROUP BY b."dimKey" ORDER BY spend DESC LIMIT 500`;
  return {
    periods: list, period: chosen,
    rows: rows.map((r) => {
      const spend = n(r.spend), sales = n(r.sales), impressions = n(r.impressions), clicks = n(r.clicks);
      return { key: r.dimKey, label: r.label, matchType: r.matchType, adProperty: r.adProperty, impressions, clicks, spend, atc: n(r.atc), sales,
        conversions: n(r.conversions), roas: ratio(sales, spend), ctr: ratio(clicks * 100, impressions), cpm: ratio(spend * 1000, impressions),
        adRank: optN(r.adRank), campaigns: (r.campaigns ?? []).filter(Boolean) };
    }),
  };
}

/** Instamart Sales Dashboard: daily brand trend in the range, plus city / product rows for one 7-day window. */
/** range null = the last 30 synced days. */
export async function salesInsights(orgId: bigint, brandId: bigint, range: Range | null, window: { from: string; to: string } | null) {
  const platform = await prisma.platform.findUnique({ where: { slug: "instamart" }, select: { id: true } });
  if (!platform) return { range: null, trend: [], windows: [], window: null, cities: [], products: [] };
  const base = Prisma.sql`"orgId" = ${orgId} AND "brandId" = ${brandId} AND "platformId" = ${platform.id}`;
  let r = range;
  if (!r) {
    const [last] = await prisma.$queryRaw<{ max: Date | null }[]>`SELECT MAX("toDate") AS max FROM "SalesInsightPeriod" WHERE ${base}`;
    const to = last?.max ?? new Date(`${iso(new Date())}T00:00:00.000Z`);
    r = { from: new Date(to.getTime() - 29 * 86400_000), to };
  }
  const [trend, windows] = await Promise.all([
    prisma.$queryRaw<{ fromDate: Date; sales: unknown; units: number; orders: number; customers: number; sov: number | null; marketShare: number | null; ctr: number | null; cvr: number | null; ctrBenchmark: number | null; cvrBenchmark: number | null }[]>`
      SELECT "fromDate", sales, units, orders, customers, sov, "marketShare", ctr, cvr, "ctrBenchmark", "cvrBenchmark"
      FROM "SalesInsightPeriod" WHERE ${base} AND dimension = 'total' AND "fromDate" BETWEEN ${r.from} AND ${r.to} ORDER BY "fromDate"`,
    prisma.$queryRaw<{ fromDate: Date; toDate: Date }[]>`
      SELECT DISTINCT "fromDate", "toDate" FROM "SalesInsightPeriod" WHERE ${base} AND dimension IN ('city', 'product')
      ORDER BY "toDate" DESC LIMIT 60`,
  ]);
  const list = windows.map((w) => ({ from: iso(w.fromDate), to: iso(w.toDate) }));
  const chosen = window && list.some((w) => w.from === window.from && w.to === window.to) ? window : list[0] ?? null;
  const rowsFor = async (dimension: "city" | "product") => !chosen ? [] : (await prisma.salesInsightPeriod.findMany({
    where: { orgId, brandId, platformId: platform.id, dimension, fromDate: new Date(`${chosen.from}T00:00:00.000Z`), toDate: new Date(`${chosen.to}T00:00:00.000Z`) },
    orderBy: { sales: "desc" }, take: 300,
  })).map((x) => ({ key: x.dimKey, label: x.label, sales: n(x.sales), units: x.units, orders: x.orders, customers: x.customers,
    sov: x.sov, marketShare: x.marketShare, ctr: x.ctr, cvr: x.cvr, ctrBenchmark: x.ctrBenchmark, cvrBenchmark: x.cvrBenchmark }));
  const [cities, products] = await Promise.all([rowsFor("city"), rowsFor("product")]);
  return {
    range: { from: iso(r.from), to: iso(r.to) },
    trend: trend.map((t) => ({ date: iso(t.fromDate), sales: n(t.sales), units: t.units, orders: t.orders, customers: t.customers,
      sov: t.sov, marketShare: t.marketShare, ctr: t.ctr, cvr: t.cvr, ctrBenchmark: t.ctrBenchmark, cvrBenchmark: t.cvrBenchmark })),
    windows: list, window: chosen, cities, products,
  };
}
