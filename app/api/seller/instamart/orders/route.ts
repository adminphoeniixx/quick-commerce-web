// Instamart orders per day from the Brand Portal Sales Dashboard (orders, customers, sales, units):
// the portal exports no order lines, only these daily brand totals (last 30 days; a full sync 90).
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { sellerScope, dateRange } from "@/lib/channels/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const iso = (d: Date) => d.toISOString().slice(0, 10);

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "sales:read");
  const range = dateRange(scope.url);
  const rows = await prisma.salesInsightPeriod.findMany({
    where: { brandId: scope.brandId, platformId: scope.platformId, dimension: "total", ...(range ? { fromDate: { gte: range.from, lte: range.to } } : {}) },
    orderBy: { fromDate: "desc" },
    select: { fromDate: true, toDate: true, orders: true, customers: true, sales: true, units: true },
  });
  // One row per day (a later sync replaces the same day).
  const byDay = new Map<string, { date: string; orders: number; customers: number; sales: number; units: number }>();
  for (const r of rows) if (iso(r.fromDate) === iso(r.toDate) && !byDay.has(iso(r.fromDate)))
    byDay.set(iso(r.fromDate), { date: iso(r.fromDate), orders: r.orders, customers: r.customers, sales: Number(r.sales), units: r.units });
  const days = [...byDay.values()];
  const sum = (k: "orders" | "customers" | "sales" | "units") => days.reduce((a, d) => a + d[k], 0);
  const orders = sum("orders"), sales = sum("sales");
  return ok({
    from: days.at(-1)?.date ?? null, to: days[0]?.date ?? null,
    totals: days.length ? { days: days.length, orders, customers: sum("customers"), sales, units: sum("units"), aov: orders ? sales / orders : null, daysWithOrders: days.filter((d) => d.orders > 0).length } : null,
    days,
  });
});
