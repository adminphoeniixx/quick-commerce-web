// Instamart orders. The Brand Portal exports no order lines (no order id, customer or basket), so this
// returns the closest it has:
//   days   daily orders / customers / sales / units from the Sales Dashboard (last 30 days; full sync 90)
//   lines  sales per day × dark store × product from the Sales Summary reports (StoreSalesDaily)
// GET ?from&to (default: the whole span), q (product, item code, area, city, store id), offset;
// format=csv returns every line in the range as a CSV file.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { sellerScope, dateRange } from "@/lib/channels/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PAGE = 200;
const CSV_MAX = 100_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);

interface LineRow { date: Date; storeId: string; area: string | null; city: string | null; itemId: string; name: string; units: number; sales: unknown }

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  // Quote, and stop spreadsheet formula injection from product or area names.
  return `"${(/^[=+\-@]/.test(s) ? `'${s}` : s).replaceAll('"', '""')}"`;
};

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "sales:read");
  const url = scope.url;
  const range = dateRange(url);
  const q = url.searchParams.get("q")?.trim().slice(0, 100) || null;
  const offset = Math.max(0, Math.min(1_000_000, Number(url.searchParams.get("offset")) || 0));
  const csv = url.searchParams.get("format") === "csv";

  const when = range ? Prisma.sql`AND s."metricDate" BETWEEN ${range.from} AND ${range.to}` : Prisma.empty;
  const like = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const match = like
    ? Prisma.sql`AND (k.name ILIKE ${like} OR k."skuCode" ILIKE ${like} OR s."areaName" ILIKE ${like} OR s.city ILIKE ${like} OR s."storeId" ILIKE ${like})`
    : Prisma.empty;
  const from = Prisma.sql`FROM "StoreSalesDaily" s JOIN "PlatformListing" l ON l.id = s."listingId" JOIN "Sku" k ON k.id = l."skuId"
    WHERE l."platformId" = ${scope.platformId} AND k."brandId" = ${scope.brandId} AND (s."unitsSold" > 0 OR s.gmv > 0) ${when} ${match}`;
  const select = Prisma.sql`SELECT s."metricDate" AS date, s."storeId", s."areaName" AS area, s.city, k."skuCode" AS "itemId", k.name, s."unitsSold" AS units, s.gmv AS sales`;
  const order = Prisma.sql`ORDER BY s."metricDate" DESC, s.gmv DESC, k.name`;

  if (csv) {
    const rows = await prisma.$queryRaw<LineRow[]>`${select} ${from} ${order} LIMIT ${CSV_MAX}`;
    const head = ["Date", "Dark store", "Area", "City", "Item code", "Product", "Units", "Sales (INR)", "Avg price (INR)"];
    const body = rows.map((r) => {
      const sales = Number(r.sales);
      return [iso(r.date), r.storeId, r.area, r.city, r.itemId, r.name, r.units, sales.toFixed(2), r.units ? (sales / r.units).toFixed(2) : ""].map(csvCell).join(",");
    });
    const name = `instamart-sales-lines-${range ? `${iso(range.from)}_${iso(range.to)}` : "all"}.csv`;
    return new Response([head.map(csvCell).join(","), ...body].join("\r\n"), {
      headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" },
    });
  }

  const insightWhere = { brandId: scope.brandId, platformId: scope.platformId, dimension: "total", ...(range ? { fromDate: { gte: range.from, lte: range.to } } : {}) };
  const [insights, lines, agg] = await Promise.all([
    prisma.salesInsightPeriod.findMany({
      where: insightWhere, orderBy: { fromDate: "desc" },
      select: { fromDate: true, toDate: true, orders: true, customers: true, sales: true, units: true },
    }),
    prisma.$queryRaw<LineRow[]>`${select} ${from} ${order} LIMIT ${PAGE} OFFSET ${offset}`,
    prisma.$queryRaw<{ n: bigint; units: bigint | null; sales: unknown; days: bigint; stores: bigint; products: bigint }[]>`
      SELECT COUNT(*) AS n, SUM(s."unitsSold") AS units, SUM(s.gmv) AS sales, COUNT(DISTINCT s."metricDate") AS days,
             COUNT(DISTINCT s."storeId") AS stores, COUNT(DISTINCT k.id) AS products ${from}`,
  ]);

  // One row per day (a later sync replaces the same day).
  const byDay = new Map<string, { date: string; orders: number; customers: number; sales: number; units: number }>();
  for (const r of insights) if (iso(r.fromDate) === iso(r.toDate) && !byDay.has(iso(r.fromDate)))
    byDay.set(iso(r.fromDate), { date: iso(r.fromDate), orders: r.orders, customers: r.customers, sales: Number(r.sales), units: r.units });
  const days = [...byDay.values()];
  const sum = (k: "orders" | "customers" | "sales" | "units") => days.reduce((a, d) => a + d[k], 0);
  const orders = sum("orders"), sales = sum("sales");
  const a = agg[0];

  return ok({
    from: days.at(-1)?.date ?? null, to: days[0]?.date ?? null,
    totals: days.length ? { days: days.length, orders, customers: sum("customers"), sales, units: sum("units"), aov: orders ? sales / orders : null, daysWithOrders: days.filter((d) => d.orders > 0).length } : null,
    days,
    lines: lines.map((r) => ({ date: iso(r.date), storeId: r.storeId, area: r.area, city: r.city, itemId: r.itemId, name: r.name, units: r.units, sales: Number(r.sales) })),
    linesTotal: Number(a?.n ?? 0), offset, pageSize: PAGE,
    linesSum: { units: Number(a?.units ?? 0), sales: Number(a?.sales ?? 0), days: Number(a?.days ?? 0), stores: Number(a?.stores ?? 0), products: Number(a?.products ?? 0) },
  });
});
