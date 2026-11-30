// One dark store's products in the latest Location analytics snapshot (the drawer on the page).
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest } from "@/lib/http";
import { sellerScope } from "@/lib/channels/queries";
import { productFlags } from "@/lib/seller/locations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "inventory:read");
  const raw = scope.url.searchParams.get("facilityId") ?? "";
  if (!/^\d{1,9}$/.test(raw)) throw BadRequest("facilityId is required");
  const facilityId = Number(raw), where = { brandId: scope.brandId, platformId: scope.platformId };
  const latest = await prisma.sellerLocationStore.findFirst({ where: { ...where, facilityId }, orderBy: { snapshotDate: "desc" } });
  if (!latest) return ok({ store: null, products: [] });
  const products = await prisma.sellerLocationProduct.findMany({ where: { ...where, facilityId, snapshotDate: latest.snapshotDate }, orderBy: [{ status: "asc" }, { name: "asc" }] });
  return ok({
    store: { facilityId, name: latest.name, servingWarehouse: latest.servingWarehouse, snapshotDate: latest.snapshotDate.toISOString().slice(0, 10), active: latest.active, trial: latest.trial, inactive: latest.inactive, eligible: latest.eligible },
    products: products.map((p) => ({
      productId: p.productId, itemId: p.itemId, name: p.name, upc: p.upc, unit: p.unit, imageUrl: p.imageUrl, level: p.level, status: p.status,
      cpd: p.cpd, cpdTarget: p.cpdTarget, gmv: p.gmv, gmvTarget: p.gmvTarget, complaintPct: p.complaintPct, complaintTarget: p.complaintTarget,
      availabilityPct: p.availabilityPct, availabilityTarget: p.availabilityTarget,
      periodStart: p.periodStart?.toISOString().slice(0, 10) ?? null, periodEnd: p.periodEnd?.toISOString().slice(0, 10) ?? null,
      remarks: p.remarks, flags: productFlags(p),
    })),
  });
});
