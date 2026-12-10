// Loads the Instamart Sales Dashboard payload (services/browser/instamart.py, instamart_sync
// insights=True) into SalesInsightPeriod. The portal cannot split by day and city/product at once:
// "total" rows are per day (fromDate = toDate), "city" / "product" rows are totals per window.
// Every period in the payload replaces what was stored for it, so re-syncs pick up the portal's
// late reconciliation and never double count.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import type { ChannelCtx } from "@/lib/channels/ingest";

type J = Record<string, unknown>;
export const INSIGHT_DIMENSIONS = ["total", "city", "product"] as const;
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const optNum = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const day = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00.000Z`);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export async function ingestSalesInsights(ctx: ChannelCtx, p: J): Promise<{ rows: number; from: string; to: string }> {
  const from = String(p.from), to = String(p.to);
  if (!ISO_DAY.test(from) || !ISO_DAY.test(to) || from > to) throw new Error("sales_insights needs from/to as YYYY-MM-DD");
  const seen = new Set<string>();
  const periods = new Map<string, { fromDate: string; toDate: string; dimension: string }>();
  const rows: Prisma.SalesInsightPeriodCreateManyInput[] = [];
  for (const r of (p.rows as J[]) ?? []) {
    const fromDate = String(r.fromDate ?? ""), toDate = String(r.toDate ?? "");
    const dimension = String(r.dimension ?? "");
    if (!ISO_DAY.test(fromDate) || !ISO_DAY.test(toDate) || fromDate > toDate || fromDate < from || toDate > to) continue;
    if (!(INSIGHT_DIMENSIONS as readonly string[]).includes(dimension)) continue;
    const dimKey = String(r.dimKey ?? (dimension === "total" ? "all" : ""));
    const key = `${fromDate}|${toDate}|${dimension}|${dimKey}`;
    if (!dimKey || seen.has(key)) continue;
    seen.add(key);
    periods.set(`${fromDate}|${toDate}|${dimension}`, { fromDate, toDate, dimension });
    rows.push({
      ...ctx, fromDate: day(fromDate), toDate: day(toDate), dimension, dimKey, label: String(r.label ?? dimKey),
      sales: new Prisma.Decimal(num(r.sales).toFixed(2)), units: Math.round(num(r.units)), orders: Math.round(num(r.orders)),
      customers: Math.round(num(r.customers)), sov: optNum(r.sov), marketShare: optNum(r.marketShare),
      ctr: optNum(r.ctr), cvr: optNum(r.cvr), ctrBenchmark: optNum(r.ctrBenchmark), cvrBenchmark: optNum(r.cvrBenchmark),
    });
  }
  // Only the periods this payload covers are replaced (a product with no sales that window drops out).
  await prisma.$transaction([
    ...[...periods.values()].map((x) => prisma.salesInsightPeriod.deleteMany({
      where: { brandId: ctx.brandId, platformId: ctx.platformId, fromDate: day(x.fromDate), toDate: day(x.toDate), dimension: x.dimension },
    })),
    prisma.salesInsightPeriod.createMany({ data: rows, skipDuplicates: true }),
  ]);
  return { rows: rows.length, from, to };
}
