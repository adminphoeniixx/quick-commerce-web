// Latest Location analytics snapshot: cities and dark stores with product counts, plus per-store
// problem counts (low availability, inactive, below sales target) from the product rows.
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { sellerScope } from "@/lib/channels/queries";
import { productFlags } from "@/lib/seller/locations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "inventory:read");
  const where = { brandId: scope.brandId, platformId: scope.platformId };
  const dates = await prisma.sellerLocationCity.findMany({ where, distinct: ["snapshotDate"], orderBy: { snapshotDate: "desc" }, take: 2, select: { snapshotDate: true } });
  if (!dates.length) return ok({ snapshotDate: null, previousDate: null, totals: null, cities: [], stores: [] });
  const [latest, previous] = [dates[0].snapshotDate, dates[1]?.snapshotDate ?? null];
  const [cities, prevCities, stores, products] = await Promise.all([
    prisma.sellerLocationCity.findMany({ where: { ...where, snapshotDate: latest }, orderBy: [{ active: "desc" }, { cityName: "asc" }] }),
    previous ? prisma.sellerLocationCity.findMany({ where: { ...where, snapshotDate: previous }, select: { cityId: true, active: true } }) : [],
    prisma.sellerLocationStore.findMany({ where: { ...where, snapshotDate: latest }, orderBy: [{ cityId: "asc" }, { name: "asc" }] }),
    prisma.sellerLocationProduct.findMany({ where: { ...where, snapshotDate: latest }, select: { facilityId: true, status: true, availabilityPct: true, availabilityTarget: true, gmv: true, gmvTarget: true, cpd: true, cpdTarget: true } }),
  ]);
  const prevActive = new Map(prevCities.map((c) => [c.cityId, c.active]));
  const issues = new Map<number, { lowAvailability: number; inactive: number; belowSales: number }>();
  for (const p of products) {
    const f = productFlags(p), e = issues.get(p.facilityId) ?? { lowAvailability: 0, inactive: 0, belowSales: 0 };
    if (f.lowAvailability) e.lowAvailability++; if (f.inactive) e.inactive++; if (f.belowSales) e.belowSales++;
    issues.set(p.facilityId, e);
  }
  const cityName = new Map(cities.map((c) => [c.cityId, c.cityName]));
  const sum = (k: "active" | "trial" | "inactive" | "eligible") => cities.reduce((n, c) => n + c[k], 0);
  const storeRows = stores.map((s) => ({
    facilityId: s.facilityId, cityId: s.cityId, city: cityName.get(s.cityId) ?? "", name: s.name, servingWarehouse: s.servingWarehouse,
    active: s.active, trial: s.trial, inactive: s.inactive, eligible: s.eligible, issues: issues.get(s.facilityId) ?? { lowAvailability: 0, inactive: 0, belowSales: 0 },
  }));
  return ok({
    snapshotDate: latest.toISOString().slice(0, 10), previousDate: previous?.toISOString().slice(0, 10) ?? null,
    totals: {
      cities: cities.length, darkstores: stores.length, liveStores: stores.filter((s) => s.active + s.trial > 0).length,
      active: sum("active"), trial: sum("trial"), inactive: sum("inactive"), eligible: sum("eligible"),
      lowAvailability: storeRows.reduce((n, s) => n + s.issues.lowAvailability, 0),
    },
    cities: cities.map((c) => ({ cityId: c.cityId, name: c.cityName, active: c.active, trial: c.trial, inactive: c.inactive, eligible: c.eligible, darkstores: c.darkstores, activeChange: prevActive.has(c.cityId) ? c.active - prevActive.get(c.cityId)! : null })),
    stores: storeRows,
  });
});
