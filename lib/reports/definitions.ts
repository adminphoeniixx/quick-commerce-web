// Report catalogue: what each report reads, its columns and summary. Rows stream in keyset chunks
// (CHUNK rows per query) so a large org never loads everything into memory.
//
// Data QCP has: Blinkit order lines (ChannelOrder), stock (ChannelInventory), ads (AdCampaignDaily).
// Data QCP does NOT have, so these reports are not offered: profit/margin (no cost price), vendor,
// payment, refund amounts, customer identity (only customer city/state).
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { NOT_SOLD_STATUS } from "@/lib/channels/ingest";
import { addDays, toUtcDate } from "./period";

export const CHUNK = Number(process.env.REPORT_CHUNK_ROWS ?? 5000);
export const LOW_STOCK_DAYS = Number(process.env.REPORT_LOW_STOCK_DAYS ?? 7);
const CANCELLED = "cancel|return|rto";
const FAILED = "fail|undeliver";

export interface ReportCtx { orgId: bigint; brandId: bigint | null; from: string; to: string; timezone: string }
export type ColType = "text" | "number" | "money" | "date" | "percent";
export interface Column { key: string; label: string; type: ColType }
export type Row = Record<string, string | number | null>;
export interface Metric { label: string; value: number | string | null; type?: ColType }
export interface ReportDef {
  type: string; title: string; description: string; category: "sales" | "orders" | "inventory" | "ads" | "summary";
  columns: Column[];
  summary(ctx: ReportCtx): Promise<{ metrics: Metric[]; warnings?: string[] }>;
  rows(ctx: ReportCtx): AsyncGenerator<Row[]>;
}

const brand = (c: ReportCtx, alias = "") => (c.brandId != null ? Prisma.sql`${Prisma.raw(alias)}"brandId" = ${c.brandId}` : Prisma.sql`${Prisma.raw(alias)}"orgId" = ${c.orgId}`);
// Dates go in as 'YYYY-MM-DD'::date: a JS Date would be a timestamptz and shift by the DB session timezone.
const range = (c: ReportCtx, col: string) => Prisma.sql`${Prisma.raw(col)} BETWEEN ${c.from}::date AND ${c.to}::date`;
const day = (d: unknown) => (d instanceof Date ? d.toISOString().slice(0, 10) : d == null ? null : String(d));
const n = (v: unknown) => (v == null ? null : Number(v));

/** Keyset pagination over a query that returns `k` (a sortable, unique key) first. */
async function* keyset<T extends { k: string }>(q: (after: string | null) => Promise<T[]>, map: (r: T) => Row): AsyncGenerator<Row[]> {
  let after: string | null = null;
  for (;;) {
    const batch = await q(after);
    if (!batch.length) return;
    yield batch.map(map);
    if (batch.length < CHUNK) return;
    after = batch[batch.length - 1].k;
  }
}

/** One aggregate query → one chunk (grouped reports are small: days × products, campaigns, cities). */
async function* once(rows: Row[]): AsyncGenerator<Row[]> { if (rows.length) yield rows; }

async function orderTotals(c: ReportCtx, statusRe: string | null, negate = false) {
  const st = statusRe == null ? Prisma.empty : negate ? Prisma.sql`AND status !~* ${statusRe}` : Prisma.sql`AND status ~* ${statusRe}`;
  const [r] = await prisma.$queryRaw<{ orders: number; lines: number; units: number; gross: number; tax: number }[]>`
    SELECT COUNT(DISTINCT "orderId")::int AS orders, COUNT(*)::int AS lines, COALESCE(SUM(quantity),0)::int AS units,
           COALESCE(SUM("grossAmount"),0)::float8 AS gross, COALESCE(SUM("totalTax"),0)::float8 AS tax
    FROM "ChannelOrder" WHERE ${brand(c)} AND ${range(c, `"orderDate"`)} ${st}`;
  return r;
}

const orderLineColumns: Column[] = [
  { key: "date", label: "Date", type: "date" }, { key: "orderId", label: "Order ID", type: "text" }, { key: "product", label: "Product", type: "text" },
  { key: "city", label: "Customer city", type: "text" }, { key: "status", label: "Status", type: "text" }, { key: "qty", label: "Qty", type: "number" },
  { key: "price", label: "Selling price", type: "money" }, { key: "gross", label: "Gross amount", type: "money" },
];

function orderLines(c: ReportCtx, statusRe: string | null) {
  const st = statusRe ? Prisma.sql`AND status ~* ${statusRe}` : Prisma.empty;
  return keyset(
    (after) => prisma.$queryRaw<{ k: string; d: Date; orderId: string; productName: string; customerCity: string | null; status: string; quantity: number; sp: number | null; gross: number }[]>`
      SELECT lpad(id::text, 20, '0') AS k, "orderDate" AS d, "orderId", "productName", "customerCity", status, quantity, "sellingPrice"::float8 AS sp, "grossAmount"::float8 AS gross
      FROM "ChannelOrder" WHERE ${brand(c)} AND ${range(c, `"orderDate"`)} ${st} ${after ? Prisma.sql`AND lpad(id::text, 20, '0') > ${after}` : Prisma.empty}
      ORDER BY id LIMIT ${CHUNK}`,
    (r) => ({ date: day(r.d), orderId: r.orderId, product: r.productName, city: r.customerCity, status: r.status, qty: r.quantity, price: n(r.sp), gross: n(r.gross) }),
  );
}

async function latestStockDate(c: ReportCtx) {
  const [r] = await prisma.$queryRaw<{ d: string | null }[]>`SELECT to_char(MAX("snapshotDate"), 'YYYY-MM-DD') AS d FROM "ChannelInventory" WHERE ${brand(c)} AND "snapshotDate" <= ${c.to}::date`;
  return r?.d ?? null;
}

const stockColumns: Column[] = [
  { key: "item", label: "Item", type: "text" }, { key: "itemId", label: "Item ID", type: "text" }, { key: "warehouse", label: "Warehouse", type: "text" },
  { key: "city", label: "City", type: "text" }, { key: "sellable", label: "Sellable units", type: "number" }, { key: "darkstore", label: "At dark stores", type: "number" },
  { key: "sold7d", label: "Sold 7d", type: "number" }, { key: "sold30d", label: "Sold 30d", type: "number" }, { key: "cover", label: "Days of cover", type: "number" },
];

function stockRows(c: ReportCtx, d: string | null, lowOnly: boolean) {
  if (!d) return once([]);
  const low = lowOnly ? Prisma.sql`AND ("totalSellable" = 0 OR ("sold7d" > 0 AND "totalSellable" / ("sold7d" / 7.0) < ${LOW_STOCK_DAYS}))` : Prisma.empty;
  return keyset(
    (after) => prisma.$queryRaw<{ k: string; itemName: string; itemId: string; warehouseName: string; city: string; totalSellable: number; darkstoreUnits: number; sold7d: number; sold30d: number }[]>`
      SELECT lpad(id::text, 20, '0') AS k, "itemName", "itemId", "warehouseName", city, "totalSellable", "darkstoreUnits", "sold7d", "sold30d"
      FROM "ChannelInventory" WHERE ${brand(c)} AND "snapshotDate" = ${d}::date ${low} ${after ? Prisma.sql`AND lpad(id::text, 20, '0') > ${after}` : Prisma.empty}
      ORDER BY id LIMIT ${CHUNK}`,
    (r) => ({ item: r.itemName, itemId: r.itemId, warehouse: r.warehouseName, city: r.city, sellable: r.totalSellable, darkstore: r.darkstoreUnits, sold7d: r.sold7d, sold30d: r.sold30d,
      cover: r.sold7d > 0 ? Math.round((r.totalSellable / (r.sold7d / 7)) * 10) / 10 : null }),
  );
}

async function stockSummary(c: ReportCtx, d: string | null) {
  if (!d) return { metrics: [{ label: "Stock snapshot", value: "No stock data in this period" }], warnings: ["No stock snapshot on or before the end date: sync Blinkit inventory first."] };
  const [r] = await prisma.$queryRaw<{ items: number; sellable: number; oos: number; low: number }[]>`
    SELECT COUNT(DISTINCT "itemId")::int AS items, COALESCE(SUM("totalSellable"),0)::int AS sellable,
           COUNT(*) FILTER (WHERE "totalSellable" = 0)::int AS oos,
           COUNT(*) FILTER (WHERE "totalSellable" > 0 AND "sold7d" > 0 AND "totalSellable" / ("sold7d" / 7.0) < ${LOW_STOCK_DAYS})::int AS low
    FROM "ChannelInventory" WHERE ${brand(c)} AND "snapshotDate" = ${d}::date`;
  const asOf = d;
  return {
    metrics: [{ label: "Stock as of", value: asOf, type: "date" as const }, { label: "Items", value: r.items }, { label: "Sellable units", value: r.sellable },
      { label: "Out of stock (item × warehouse)", value: r.oos }, { label: `Below ${LOW_STOCK_DAYS} days of cover`, value: r.low }],
    warnings: asOf < c.to ? [`PARTIAL: latest stock snapshot is from ${asOf}, before the end of the period.`] : [],
  };
}

async function adsTotals(c: ReportCtx) {
  const [r] = await prisma.$queryRaw<{ spend: number; sales: number; impressions: number; qty: number }[]>`
    SELECT COALESCE(SUM(spend),0)::float8 AS spend, COALESCE(SUM("totalSales"),0)::float8 AS sales, COALESCE(SUM(impressions),0)::float8 AS impressions, COALESCE(SUM("totalQty"),0)::int AS qty
    FROM "AdCampaignDaily" WHERE ${brand(c)} AND ${range(c, `"date"`)}`;
  return r;
}

const prevPeriod = (c: ReportCtx): ReportCtx => {
  const days = (toUtcDate(c.to).getTime() - toUtcDate(c.from).getTime()) / 86_400_000 + 1;
  return { ...c, from: addDays(c.from, -days), to: addDays(c.from, -1) };
};
const pct = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 1000) / 10 : null);

/** Management summary: sales, cancellations, stock and ads, with the previous period alongside. */
function summaryReport(type: string, title: string, description: string): ReportDef {
  const metricsFor = async (c: ReportCtx) => {
    const [sold, cancelled, failed, ads, stockD] = await Promise.all([orderTotals(c, NOT_SOLD_STATUS, true), orderTotals(c, CANCELLED), orderTotals(c, FAILED), adsTotals(c), latestStockDate(c)]);
    const stock = await stockSummary(c, stockD);
    return { sold, cancelled, failed, ads, stock };
  };
  return {
    type, title, description, category: "summary",
    columns: [{ key: "metric", label: "Metric", type: "text" }, { key: "current", label: "This period", type: "number" }, { key: "previous", label: "Previous period", type: "number" }, { key: "change", label: "Change %", type: "percent" }],
    async summary(c) {
      const m = await metricsFor(c);
      const warnings = [...(m.stock.warnings ?? [])];
      if (!m.sold.lines && !m.cancelled.lines) warnings.push("No orders in this period: sync Blinkit sales first.");
      return { metrics: [
        { label: "Gross sales", value: m.sold.gross, type: "money" }, { label: "Orders", value: m.sold.orders }, { label: "Units sold", value: m.sold.units },
        { label: "Cancelled / returned lines", value: m.cancelled.lines }, { label: "Failed / undelivered lines", value: m.failed.lines },
        { label: "Ad spend", value: m.ads.spend, type: "money" }, { label: "Ad sales", value: m.ads.sales, type: "money" }, { label: "ROAS", value: m.ads.spend ? Math.round((m.ads.sales / m.ads.spend) * 100) / 100 : null },
        ...m.stock.metrics.filter((x) => /Out of stock|days of cover/.test(x.label)),
      ], warnings };
    },
    async *rows(c) {
      const [cur, prev] = await Promise.all([metricsFor(c), metricsFor(prevPeriod(c))]);
      const line = (metric: string, a: number, b: number): Row => ({ metric, current: Math.round(a * 100) / 100, previous: Math.round(b * 100) / 100, change: pct(a, b) });
      yield [
        line("Gross sales (₹)", cur.sold.gross, prev.sold.gross), line("Orders", cur.sold.orders, prev.sold.orders), line("Units sold", cur.sold.units, prev.sold.units),
        line("Tax (₹)", cur.sold.tax, prev.sold.tax), line("Cancelled / returned lines", cur.cancelled.lines, prev.cancelled.lines), line("Failed / undelivered lines", cur.failed.lines, prev.failed.lines),
        line("Ad spend (₹)", cur.ads.spend, prev.ads.spend), line("Ad sales (₹)", cur.ads.sales, prev.ads.sales), line("Ad impressions", cur.ads.impressions, prev.ads.impressions),
      ];
    },
  };
}

/** Newest completed action plan on or before the report's end date. */
async function latestPlan(c: ReportCtx) {
  return prisma.expansionRun.findFirst({
    where: { status: "completed", snapshotDate: { lte: new Date(`${c.to}T00:00:00Z`) }, ...(c.brandId != null ? { brandId: c.brandId } : { orgId: c.orgId }) },
    orderBy: { snapshotDate: "desc" },
  });
}

export const REPORTS: ReportDef[] = [
  {
    type: "daily_sales", title: "Daily Sales Report", description: "Units and gross sales per day and product (sold orders only).", category: "sales",
    columns: [{ key: "date", label: "Date", type: "date" }, { key: "product", label: "Product", type: "text" }, { key: "orders", label: "Orders", type: "number" }, { key: "units", label: "Units", type: "number" }, { key: "gross", label: "Gross sales", type: "money" }],
    async summary(c) { const t = await orderTotals(c, NOT_SOLD_STATUS, true); return { metrics: [{ label: "Gross sales", value: t.gross, type: "money" }, { label: "Orders", value: t.orders }, { label: "Units", value: t.units }] }; },
    rows: (c) => keyset(
      (after) => prisma.$queryRaw<{ k: string; d: Date; product: string; orders: number; units: number; gross: number }[]>`
        SELECT * FROM (SELECT to_char("orderDate", 'YYYY-MM-DD') || '|' || "productName" AS k, "orderDate" AS d, "productName" AS product,
               COUNT(DISTINCT "orderId")::int AS orders, SUM(quantity)::int AS units, SUM("grossAmount")::float8 AS gross
          FROM "ChannelOrder" WHERE ${brand(c)} AND ${range(c, `"orderDate"`)} AND status !~* ${NOT_SOLD_STATUS}
          GROUP BY "orderDate", "productName") g ${after ? Prisma.sql`WHERE k > ${after}` : Prisma.empty} ORDER BY k LIMIT ${CHUNK}`,
      (r) => ({ date: day(r.d), product: r.product, orders: r.orders, units: r.units, gross: n(r.gross) })),
  },
  {
    type: "orders", title: "Orders Report", description: "Every order line in the period with its status.", category: "orders", columns: orderLineColumns,
    async summary(c) { const t = await orderTotals(c, null); return { metrics: [{ label: "Order lines", value: t.lines }, { label: "Orders", value: t.orders }, { label: "Units", value: t.units }, { label: "Gross amount", value: t.gross, type: "money" }] }; },
    rows: (c) => orderLines(c, null),
  },
  {
    type: "revenue", title: "Revenue Report", description: "Gross sales, tax and net of tax per day (sold orders only).", category: "sales",
    columns: [{ key: "date", label: "Date", type: "date" }, { key: "orders", label: "Orders", type: "number" }, { key: "units", label: "Units", type: "number" }, { key: "gross", label: "Gross", type: "money" }, { key: "tax", label: "Tax", type: "money" }, { key: "net", label: "Net of tax", type: "money" }],
    async summary(c) { const t = await orderTotals(c, NOT_SOLD_STATUS, true); return { metrics: [{ label: "Gross", value: t.gross, type: "money" }, { label: "Tax", value: t.tax, type: "money" }, { label: "Net of tax", value: Math.round((t.gross - t.tax) * 100) / 100, type: "money" }] }; },
    async *rows(c) {
      const r = await prisma.$queryRaw<{ d: Date; orders: number; units: number; gross: number; tax: number }[]>`
        SELECT "orderDate" AS d, COUNT(DISTINCT "orderId")::int AS orders, SUM(quantity)::int AS units, SUM("grossAmount")::float8 AS gross, COALESCE(SUM("totalTax"),0)::float8 AS tax
        FROM "ChannelOrder" WHERE ${brand(c)} AND ${range(c, `"orderDate"`)} AND status !~* ${NOT_SOLD_STATUS} GROUP BY "orderDate" ORDER BY "orderDate"`;
      yield* once(r.map((x) => ({ date: day(x.d), orders: x.orders, units: x.units, gross: n(x.gross), tax: n(x.tax), net: Math.round((x.gross - x.tax) * 100) / 100 })));
    },
  },
  {
    type: "cancelled_orders", title: "Cancelled & Returned Orders Report", description: "Order lines cancelled, returned or RTO.", category: "orders", columns: orderLineColumns,
    async summary(c) { const [t, all] = await Promise.all([orderTotals(c, CANCELLED), orderTotals(c, null)]); return { metrics: [{ label: "Cancelled / returned lines", value: t.lines }, { label: "Share of all lines", value: all.lines ? Math.round((t.lines / all.lines) * 1000) / 10 : null, type: "percent" }, { label: "Gross amount", value: t.gross, type: "money" }] }; },
    rows: (c) => orderLines(c, CANCELLED),
  },
  {
    type: "failed_orders", title: "Failed Orders Report", description: "Order lines that failed or were not delivered.", category: "orders", columns: orderLineColumns,
    async summary(c) { const t = await orderTotals(c, FAILED); return { metrics: [{ label: "Failed / undelivered lines", value: t.lines }, { label: "Gross amount", value: t.gross, type: "money" }] }; },
    rows: (c) => orderLines(c, FAILED),
  },
  {
    type: "inventory", title: "Inventory Report", description: "Stock per item and warehouse on the latest snapshot in the period.", category: "inventory", columns: stockColumns,
    async summary(c) { return stockSummary(c, await latestStockDate(c)); },
    async *rows(c) { yield* stockRows(c, await latestStockDate(c), false); },
  },
  {
    type: "low_stock", title: "Low Stock Alert", description: `Items out of stock or with less than ${LOW_STOCK_DAYS} days of cover at last week's sales rate.`, category: "inventory", columns: stockColumns,
    async summary(c) { return stockSummary(c, await latestStockDate(c)); },
    async *rows(c) { yield* stockRows(c, await latestStockDate(c), true); },
  },
  {
    type: "customer_geography", title: "Customer Geography Report", description: "Orders, units and sales by customer state and city (QCP has no customer identities).", category: "sales",
    columns: [{ key: "state", label: "State", type: "text" }, { key: "city", label: "City", type: "text" }, { key: "orders", label: "Orders", type: "number" }, { key: "units", label: "Units", type: "number" }, { key: "gross", label: "Gross sales", type: "money" }],
    async summary(c) { const [r] = await prisma.$queryRaw<{ cities: number; states: number }[]>`SELECT COUNT(DISTINCT "customerCity")::int AS cities, COUNT(DISTINCT "customerState")::int AS states FROM "ChannelOrder" WHERE ${brand(c)} AND ${range(c, `"orderDate"`)} AND status !~* ${NOT_SOLD_STATUS}`; return { metrics: [{ label: "Cities", value: r.cities }, { label: "States", value: r.states }] }; },
    async *rows(c) {
      const r = await prisma.$queryRaw<{ state: string | null; city: string | null; orders: number; units: number; gross: number }[]>`
        SELECT "customerState" AS state, "customerCity" AS city, COUNT(DISTINCT "orderId")::int AS orders, SUM(quantity)::int AS units, SUM("grossAmount")::float8 AS gross
        FROM "ChannelOrder" WHERE ${brand(c)} AND ${range(c, `"orderDate"`)} AND status !~* ${NOT_SOLD_STATUS} GROUP BY 1, 2 ORDER BY gross DESC`;
      yield* once(r.map((x) => ({ state: x.state, city: x.city, orders: x.orders, units: x.units, gross: n(x.gross) })));
    },
  },
  {
    type: "ads_performance", title: "Ads Performance Report", description: "Blinkit Ads spend, sales and ROAS per campaign.", category: "ads",
    columns: [{ key: "campaign", label: "Campaign", type: "text" }, { key: "spend", label: "Spend", type: "money" }, { key: "impressions", label: "Impressions", type: "number" }, { key: "qty", label: "Units", type: "number" }, { key: "sales", label: "Ad sales", type: "money" }, { key: "roas", label: "ROAS", type: "number" }],
    async summary(c) { const t = await adsTotals(c); return { metrics: [{ label: "Ad spend", value: t.spend, type: "money" }, { label: "Ad sales", value: t.sales, type: "money" }, { label: "ROAS", value: t.spend ? Math.round((t.sales / t.spend) * 100) / 100 : null }] }; },
    async *rows(c) {
      const r = await prisma.$queryRaw<{ name: string; spend: number; impressions: number; qty: number; sales: number }[]>`
        SELECT COALESCE(MAX(ac.name), d."campaignId") AS name, SUM(d.spend)::float8 AS spend, SUM(d.impressions)::float8 AS impressions, SUM(d."totalQty")::int AS qty, SUM(d."totalSales")::float8 AS sales
        FROM "AdCampaignDaily" d LEFT JOIN "AdCampaign" ac ON ac."brandId" = d."brandId" AND ac."platformId" = d."platformId" AND ac."campaignId" = d."campaignId"
        WHERE ${brand(c, "d.")} AND ${range(c, `d."date"`)} GROUP BY d."campaignId" ORDER BY spend DESC`;
      yield* once(r.map((x) => ({ campaign: x.name, spend: n(x.spend), impressions: n(x.impressions), qty: x.qty, sales: n(x.sales), roas: x.spend ? Math.round((x.sales / x.spend) * 100) / 100 : null })));
    },
  },
  {
    type: "dark_store_action_plan", title: "Dark Store Action Plan", description: "Products that may be delisted from dark stores, Blinkit recalls and launch opportunities, with causes and suggested actions (latest location snapshot).", category: "inventory",
    columns: [{ key: "bucket", label: "Group", type: "text" }, { key: "product", label: "Product", type: "text" }, { key: "store", label: "Dark store", type: "text" }, { key: "city", label: "City", type: "text" },
      { key: "level", label: "Level", type: "text" }, { key: "daysLeft", label: "Days left", type: "number" }, { key: "atStake", label: "Sales at stake", type: "money" },
      { key: "causes", label: "Causes", type: "text" }, { key: "action", label: "Suggested action", type: "text" }, { key: "ai", label: "AI verdict", type: "text" }],
    async summary(c) {
      const run = await latestPlan(c);
      if (!run) return { metrics: [{ label: "Action plan", value: "No location data yet" }], warnings: ["No dark store action plan yet: refresh location data first."] };
      const n = (run.counts ?? {}) as Record<string, number>;
      return { metrics: [{ label: "Snapshot", value: run.snapshotDate.toISOString().slice(0, 10), type: "date" as const }, { label: "May be delisted", value: n.delist_risk ?? 0 }, { label: "Sales at stake", value: run.atStake ?? 0, type: "money" as const },
        { label: "Blinkit recalls", value: n.recall ?? 0 }, { label: "Launch opportunities", value: n.launch ?? 0 }, { label: "Beating target", value: n.leader ?? 0 }] };
    },
    async *rows(c) {
      const run = await latestPlan(c);
      if (!run) return;
      const LABEL: Record<string, string> = { delist_risk: "May be delisted", recall: "Blinkit recall", launch: "Launch opportunity" };
      let after = 0n;
      for (;;) {
        const lines = await prisma.expansionAction.findMany({ where: { runId: run.id, bucket: { in: ["delist_risk", "recall", "launch"] }, status: { not: "dismissed" }, id: { gt: after } }, orderBy: { id: "asc" }, take: CHUNK });
        if (!lines.length) return;
        yield lines.map((l) => ({ bucket: LABEL[l.bucket] ?? l.bucket, product: l.productName, store: l.storeName, city: l.cityName, level: l.level, daysLeft: l.daysLeft, atStake: l.atStake,
          causes: ((l.tags as string[]) ?? []).join(", "), action: ((l.actions as { label: string }[]) ?? [])[0]?.label ?? null, ai: (l.ai as { verdict?: string } | null)?.verdict ?? null }));
        after = lines[lines.length - 1].id;
        if (lines.length < CHUNK) return;
      }
    },
  },
  summaryReport("daily_operations_summary", "Daily Operations Summary", "Sales, cancellations, stock and ads for one day, against the day before."),
  summaryReport("weekly_business_summary", "Weekly Business Summary", "The week's sales, cancellations, stock and ads, against the previous week."),
  summaryReport("monthly_management_summary", "Monthly Management Summary", "The month's sales, cancellations, stock and ads, against the previous month."),
];

export const reportDef = (type: string) => REPORTS.find((r) => r.type === type) ?? null;

/** Reports asked for that QCP cannot build, with the reason (shown in the admin catalogue). */
export const UNAVAILABLE_REPORTS = [
  { type: "profit_margin", title: "Profit / Margin", reason: "QCP has no cost price per product." },
  { type: "vendor", title: "Vendor", reason: "QCP has no vendor or supplier records." },
  { type: "payment", title: "Payment", reason: "Blinkit order exports have no payment records." },
  { type: "refund", title: "Refund", reason: "No refund amounts; returns are in the Cancelled & Returned Orders report." },
  { type: "customer", title: "Customer (named)", reason: "Blinkit shares only customer city and state; see Customer Geography." },
];
