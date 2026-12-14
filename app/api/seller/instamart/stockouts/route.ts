// Instamart possible stock-outs, estimated from sales. Instamart shares no stock on hand with brands, so:
// a product that sold regularly at a dark store, then stopped selling there for much longer than its
// usual gap between sales, is flagged as "possibly out of stock". An estimate, not a stock count.
// Measured against the latest day the brand's Instamart sales data covers (not today: reports lag).
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { sellerScope } from "@/lib/channels/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const WINDOWS = [42, 90, 180, 365]; // how far back regular selling is measured: widened until enough history
const MIN_JUDGED = 10; // product × store pairs with enough history before a window is used
const MIN_SELLING_DAYS = 3; // fewer selling days than this is too little history to judge
const MIN_GAP_DAYS = 4; // never flag a gap shorter than this
const GAP_FACTOR = 2.5; // flag when the silence is this many times the usual gap between sales
const iso = (d: Date) => d.toISOString().slice(0, 10);

interface Row { storeId: string; area: string | null; city: string | null; itemId: string; name: string; imageUrl: string | null; sellingDays: number; units: number; sales: unknown; lastSold: Date }

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "inventory:read");
  const latest = await prisma.$queryRaw<{ d: Date | null }[]>`
    SELECT MAX(s."metricDate") AS d FROM "StoreSalesDaily" s JOIN "PlatformListing" l ON l.id = s."listingId" JOIN "Sku" k ON k.id = l."skuId"
    WHERE l."platformId" = ${scope.platformId} AND k."brandId" = ${scope.brandId}`;
  const ref = latest[0]?.d;
  if (!ref) return ok({ asOf: null, windowDays: WINDOWS[0], totals: null, flagged: [], stores: [] });
  const read = (days: number) => {
    const start = new Date(ref.getTime() - (days - 1) * 86400_000);
    return prisma.$queryRaw<Row[]>`
      SELECT s."storeId", MAX(s."areaName") AS area, MAX(s.city) AS city, k."skuCode" AS "itemId", k.name, k."imageUrl",
             COUNT(*) FILTER (WHERE s."unitsSold" > 0)::int AS "sellingDays", SUM(s."unitsSold")::int AS units, SUM(s.gmv) AS sales,
             MAX(s."metricDate") FILTER (WHERE s."unitsSold" > 0) AS "lastSold"
      FROM "StoreSalesDaily" s JOIN "PlatformListing" l ON l.id = s."listingId" JOIN "Sku" k ON k.id = l."skuId"
      WHERE l."platformId" = ${scope.platformId} AND k."brandId" = ${scope.brandId} AND s."metricDate" BETWEEN ${start} AND ${ref}
      GROUP BY s."storeId", k.id HAVING COUNT(*) FILTER (WHERE s."unitsSold" > 0) > 0`;
  };
  let WINDOW_DAYS = WINDOWS[0];
  let rows: Row[] = [];
  for (const days of WINDOWS) {
    WINDOW_DAYS = days;
    rows = await read(days);
    if (rows.filter((r) => r.sellingDays >= MIN_SELLING_DAYS).length >= MIN_JUDGED) break;
  }
  const start = new Date(ref.getTime() - (WINDOW_DAYS - 1) * 86400_000);

  const all = rows.map((r) => {
    const silentDays = Math.round((ref.getTime() - r.lastSold.getTime()) / 86400_000);
    const usualGap = WINDOW_DAYS / r.sellingDays;
    const threshold = Math.max(MIN_GAP_DAYS, Math.ceil(usualGap * GAP_FACTOR));
    const judged = r.sellingDays >= MIN_SELLING_DAYS;
    const flagged = judged && silentDays >= threshold;
    const perDay = r.units / WINDOW_DAYS;
    return {
      storeId: r.storeId, area: r.area, city: r.city, itemId: r.itemId, name: r.name, imageUrl: r.imageUrl,
      sellingDays: r.sellingDays, units: r.units, sales: Number(r.sales), lastSold: iso(r.lastSold), silentDays,
      usualGapDays: Math.round(usualGap * 10) / 10, flagged, judged,
      // Units likely missed since the last sale, at the usual selling rate (rough).
      lostUnits: flagged ? Math.round(perDay * silentDays) : 0,
      lostSales: flagged && r.units ? Math.round((Number(r.sales) / r.units) * perDay * silentDays) : 0,
    };
  });
  const flagged = all.filter((x) => x.flagged).sort((a, b) => b.lostSales - a.lostSales || b.silentDays - a.silentDays);

  const stores = new Map<string, { storeId: string; area: string | null; city: string | null; products: number; flagged: number; sales: number }>();
  for (const x of all) {
    const s = stores.get(x.storeId) ?? { storeId: x.storeId, area: x.area, city: x.city, products: 0, flagged: 0, sales: 0 };
    s.products += 1; s.sales += x.sales; if (x.flagged) s.flagged += 1;
    stores.set(x.storeId, s);
  }

  return ok({
    asOf: iso(ref), from: iso(start), windowDays: WINDOW_DAYS,
    totals: {
      pairs: all.length, judged: all.filter((x) => x.judged).length, flagged: flagged.length,
      stores: stores.size, storesWithFlags: [...stores.values()].filter((s) => s.flagged).length,
      lostUnits: flagged.reduce((a, x) => a + x.lostUnits, 0), lostSales: flagged.reduce((a, x) => a + x.lostSales, 0),
    },
    flagged,
    stores: [...stores.values()].sort((a, b) => b.flagged - a.flagged || b.sales - a.sales),
  });
});
