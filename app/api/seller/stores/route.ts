// Per-dark-store sales from store-level sales exports (StoreSalesDaily; today the Instamart Sales
// Summary). ?store=<id> returns that store's products. Range: from/to, default the last 30 days with data.
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { sellerScope, dateRange } from "@/lib/channels/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const n = (v: unknown) => (v == null ? 0 : Number(v));
const iso = (d: Date) => d.toISOString().slice(0, 10);

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "inventory:read");
  const listings = Prisma.sql`l."platformId" = ${scope.platformId} AND k."brandId" = ${scope.brandId}`;
  let range = dateRange(scope.url);
  if (!range) {
    const [last] = await prisma.$queryRaw<{ max: Date | null }[]>`
      SELECT MAX(s."metricDate") AS max FROM "StoreSalesDaily" s
      JOIN "PlatformListing" l ON l.id = s."listingId" JOIN "Sku" k ON k.id = l."skuId" WHERE ${listings}`;
    if (!last?.max) return ok({ range: null, totals: null, stores: [], products: [], checkedOnly: [], storeCheck: null });
    range = { from: new Date(last.max.getTime() - 29 * 86400_000), to: last.max };
  }
  const base = Prisma.sql`${listings} AND s."metricDate" BETWEEN ${range.from} AND ${range.to}`;
  const store = scope.url.searchParams.get("store");

  const stores = await prisma.$queryRaw<{ storeId: string; areaName: string | null; city: string | null; gmv: unknown; units: unknown; products: unknown; days: unknown; lastSale: Date }[]>`
    SELECT s."storeId", MAX(s."areaName") AS "areaName", MAX(s.city) AS city, SUM(s.gmv) AS gmv, SUM(s."unitsSold") AS units,
           COUNT(DISTINCT s."listingId") AS products, COUNT(DISTINCT s."metricDate") AS days, MAX(s."metricDate") AS "lastSale"
    FROM "StoreSalesDaily" s JOIN "PlatformListing" l ON l.id = s."listingId" JOIN "Sku" k ON k.id = l."skuId"
    WHERE ${base} GROUP BY s."storeId" ORDER BY gmv DESC LIMIT 1000`;

  const products = store ? await prisma.$queryRaw<{ skuCode: string; name: string; gmv: unknown; units: unknown; days: unknown; lastSale: Date }[]>`
    SELECT k."skuCode", k.name, SUM(s.gmv) AS gmv, SUM(s."unitsSold") AS units, COUNT(DISTINCT s."metricDate") AS days, MAX(s."metricDate") AS "lastSale"
    FROM "StoreSalesDaily" s JOIN "PlatformListing" l ON l.id = s."listingId" JOIN "Sku" k ON k.id = l."skuId"
    WHERE ${base} AND s."storeId" = ${store} GROUP BY k."skuCode", k.name ORDER BY gmv DESC` : [];

  // Customer-site checks (instamart_keyword_rank): the latest check per dark store, the brand's own cards only.
  const checked = await prisma.$queryRaw<{ facilityId: number; snapshotDate: Date; location: string | null; city: string; keyword: string; productId: string; name: string; soldOut: boolean; rank: number; isAd: boolean }[]>`
    WITH latest AS (
      SELECT "facilityId", MAX("snapshotDate") AS d FROM "SearchListingObservation"
      WHERE "brandId" = ${scope.brandId} AND "platformId" = ${scope.platformId} AND "facilityId" IS NOT NULL GROUP BY "facilityId")
    SELECT o."facilityId", o."snapshotDate", o.location, o.city, o.keyword, o."productId", o.name, o."soldOut", o.rank, o."isAd"
    FROM "SearchListingObservation" o JOIN latest l ON l."facilityId" = o."facilityId" AND l.d = o."snapshotDate"
    WHERE o."brandId" = ${scope.brandId} AND o."platformId" = ${scope.platformId} AND o."isOwn"
    ORDER BY o."facilityId", o.rank`;
  const checks = new Map<string, { storeId: string; date: string; location: string | null; city: string; products: Map<string, { productId: string; name: string; soldOut: boolean; rank: number; keyword: string; isAd: boolean }> }>();
  for (const c of checked) {
    const id = String(c.facilityId);
    const e = checks.get(id) ?? { storeId: id, date: iso(c.snapshotDate), location: c.location, city: c.city, products: new Map() };
    const p = e.products.get(c.productId);
    if (!p || c.rank < p.rank) e.products.set(c.productId, { productId: c.productId, name: c.name, soldOut: c.soldOut, rank: c.rank, keyword: c.keyword, isAd: c.isAd });
    checks.set(id, e);
  }
  const check = (id: string) => {
    const e = checks.get(id);
    if (!e) return null;
    const ps = [...e.products.values()];
    return { date: e.date, location: e.location, listed: ps.length, inStock: ps.filter((p) => !p.soldOut).length, products: ps };
  };

  const rows = stores.map((s) => ({ storeId: s.storeId, area: s.areaName, city: s.city, gmv: n(s.gmv), units: n(s.units), products: n(s.products), days: n(s.days), lastSale: iso(s.lastSale), check: check(s.storeId) }));
  const withSales = new Set(rows.map((r) => r.storeId));
  // Stores the site served on a check but with no sale in the range.
  const checkedOnly = [...checks.keys()].filter((id) => !withSales.has(id)).map((id) => ({ storeId: id, city: checks.get(id)!.city, check: check(id)! }));
  return ok({
    checkedOnly,
    storeCheck: store ? check(store) : null,
    range: { from: iso(range.from), to: iso(range.to) },
    totals: { stores: rows.length, cities: new Set(rows.map((r) => r.city)).size, gmv: rows.reduce((a, r) => a + r.gmv, 0), units: rows.reduce((a, r) => a + r.units, 0) },
    stores: rows,
    products: products.map((p) => ({ skuCode: p.skuCode, name: p.name, gmv: n(p.gmv), units: n(p.units), days: n(p.days), lastSale: iso(p.lastSale) })),
  });
});
