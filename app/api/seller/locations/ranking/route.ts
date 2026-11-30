// Per-product blinkit.com search rank for the products in the latest Location analytics snapshot,
// scoped to one city (?cityId) or one dark store (?facilityId). ?live=1 keeps only products that
// are ACTIVE or TRIAL at the scoped dark stores.
// Two kinds of rank: city rank (SEO page / agent runs, facilityId null) and area rank (Locations
// "Check rank" searched at a dark store's own area, tagged with its facilityId). Rows are matched to
// the store's products by Blinkit product ID, so no catalog sync is needed.
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest } from "@/lib/http";
import { sellerScope } from "@/lib/channels/queries";
import { bestRanks, rankProducts } from "@/lib/seller/locations";
import { cityKey } from "@/lib/seo/search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const AREA_DAYS = 30; // an area rank older than this is not shown
const id = (v: string | null, name: string) => {
  if (v == null || v === "" || v === "all") return null;
  if (!/^\d{1,9}$/.test(v)) throw BadRequest(`${name} must be a number`);
  return Number(v);
};
const day = (d: Date) => d.toISOString().slice(0, 10);
const obsSelect = { city: true, keyword: true, productId: true, rank: true, organicRank: true, isAd: true } as const;

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "inventory:read");
  const cityId = id(scope.url.searchParams.get("cityId"), "cityId"), facilityId = id(scope.url.searchParams.get("facilityId"), "facilityId");
  const liveOnly = scope.url.searchParams.get("live") === "1";
  const where = { brandId: scope.brandId, platformId: scope.platformId };
  const latest = await prisma.sellerLocationCity.findFirst({ where, orderBy: { snapshotDate: "desc" }, select: { snapshotDate: true } });
  if (!latest) return ok({ snapshotDate: null, searchDate: null, products: [] });
  const scoped = { ...where, snapshotDate: latest.snapshotDate, ...(cityId != null ? { cityId } : {}), ...(facilityId != null ? { facilityId } : {}) };
  const [cities, stores, allProducts, search] = await Promise.all([
    prisma.sellerLocationCity.findMany({ where: { ...where, snapshotDate: latest.snapshotDate }, select: { cityId: true, cityName: true } }),
    prisma.sellerLocationStore.findMany({ where: { ...where, snapshotDate: latest.snapshotDate, ...(cityId != null ? { cityId } : {}), ...(facilityId != null ? { facilityId } : {}) }, select: { facilityId: true, name: true } }),
    prisma.sellerLocationProduct.findMany({ where: scoped, select: { productId: true, name: true, imageUrl: true, status: true, cityId: true, facilityId: true } }),
    prisma.searchListingObservation.findFirst({ where: { orgId: scope.orgId, ...where, facilityId: null }, orderBy: { snapshotDate: "desc" }, select: { snapshotDate: true } }),
  ]);
  const products = liveOnly ? allProducts.filter((p) => { const s = p.status?.toUpperCase(); return s === "ACTIVE" || s === "TRIAL"; }) : allProducts;
  const ids = [...new Set(products.map((p) => p.productId))];
  const cityName = new Map(cities.map((c) => [c.cityId, c.cityName])), storeName = new Map(stores.map((s) => [s.facilityId, s.name]));

  const [cityObs, areaRows] = await Promise.all([
    search ? prisma.searchListingObservation.findMany({ where: { orgId: scope.orgId, ...where, snapshotDate: search.snapshotDate, facilityId: null, productId: { in: ids } }, select: obsSelect }) : [],
    prisma.searchListingObservation.findMany({
      where: { orgId: scope.orgId, ...where, facilityId: { in: stores.map((s) => s.facilityId) }, productId: { in: ids }, snapshotDate: { gte: new Date(latest.snapshotDate.getTime() - AREA_DAYS * 86_400_000) } },
      select: { ...obsSelect, facilityId: true, snapshotDate: true, location: true },
    }),
  ]);
  // Area rank per dark store: only that store's newest run counts.
  const newest = new Map<number, number>();
  for (const r of areaRows) newest.set(r.facilityId!, Math.max(newest.get(r.facilityId!) ?? 0, r.snapshotDate.getTime()));
  const byStore = new Map<number, typeof areaRows>();
  for (const r of areaRows) if (r.snapshotDate.getTime() === newest.get(r.facilityId!)) (byStore.get(r.facilityId!) ?? byStore.set(r.facilityId!, []).get(r.facilityId!)!).push(r);
  const areaBest = new Map([...byStore].map(([f, rows]) => [f, { best: bestRanks(rows), date: day(rows[0].snapshotDate), location: rows[0].location ?? rows[0].city }]));

  const listedAt = new Map<string, number[]>();
  for (const p of products) (listedAt.get(p.productId) ?? listedAt.set(p.productId, []).get(p.productId)!).push(p.facilityId);
  const ranked = rankProducts(products.map((p) => ({ ...p, cityName: cityName.get(p.cityId) ?? "" })), cityObs, cityKey).map((p) => ({
    ...p,
    areas: [...new Set(listedAt.get(p.productId) ?? [])].filter((f) => areaBest.has(f)).map((f) => {
      const a = areaBest.get(f)!, b = a.best.get(p.productId);
      return { facilityId: f, store: storeName.get(f) ?? String(f), location: a.location, date: a.date, rank: b?.rank ?? null, keyword: b?.keyword ?? null, adOnly: b?.adOnly ?? false, keywords: b?.keywords ?? 0 };
    }).sort((x, y) => (x.rank ?? Infinity) - (y.rank ?? Infinity)),
  }));
  return ok({
    snapshotDate: day(latest.snapshotDate), searchDate: search ? day(search.snapshotDate) : null,
    areaChecked: areaBest.size, products: ranked,
  });
});
