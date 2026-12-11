// Seller catalog with full platform details, plus sales totals per product.
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { sellerScope, metricProducts } from "@/lib/channels/queries";
import { NOT_SOLD_STATUS } from "@/lib/channels/ingest";
import { Prisma } from "@prisma/client";
import { dateRange } from "@/lib/channels/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "product:read");
  const q = scope.url.searchParams.get("q")?.trim();
  const range = dateRange(scope.url);
  // No order lines on this platform (Instamart): sales per product come from its daily sales reports,
  // and catalog details (image, MRP, HSN, attributes) from its catalog sync when there is one.
  const where = { brandId: scope.brandId, platformId: scope.platformId };
  if (!(await prisma.channelOrder.findFirst({ where, select: { id: true } }))) {
    const [metric, catalog] = await Promise.all([metricProducts(scope, range), prisma.channelProduct.findMany({ where })]);
    const byItem = new Map(catalog.map((c) => [c.itemId, c]));
    const skuIds = catalog.map((c) => c.skuId).filter((id): id is bigint => id != null);
    const images = new Map((await prisma.sku.findMany({ where: { id: { in: skuIds } }, select: { id: true, imageUrl: true } })).map((k) => [k.id, k.imageUrl]));
    const seen = new Set(metric.map((m) => m.itemId));
    const merged = [
      ...metric.map((m) => {
        const c = byItem.get(m.itemId);
        return c ? { ...c, id: m.id, imageUrl: m.imageUrl, sellingPrice: m.sellingPrice, status: c.status ?? m.status, sales: m.sales } : m;
      }),
      ...catalog.filter((c) => !seen.has(c.itemId)).map((c) => ({ ...c, imageUrl: (c.skuId != null ? images.get(c.skuId) : null) ?? null, sales: null })),
    ];
    const term = q?.toLowerCase();
    return ok({ products: term ? merged.filter((p) => p.name.toLowerCase().includes(term) || p.itemId === q || p.productId === q) : merged });
  }
  const salesRange = range ? Prisma.sql`AND "orderDate" BETWEEN ${range.from} AND ${range.to}` : Prisma.empty;
  const [products, sales] = await Promise.all([
    prisma.channelProduct.findMany({
      where: {
        brandId: scope.brandId, platformId: scope.platformId,
        ...(q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { itemId: q }, { productId: q }, { upc: q }] } : {}),
      },
      orderBy: { name: "asc" },
    }),
    prisma.$queryRaw<{ itemId: string; units: unknown; gmv: unknown; last: Date }[]>`
      SELECT "itemId", SUM(quantity) AS units, SUM("grossAmount") AS gmv, MAX("orderDate") AS last
      FROM "ChannelOrder" WHERE "brandId" = ${scope.brandId} AND "platformId" = ${scope.platformId} AND status !~* ${NOT_SOLD_STATUS} ${salesRange}
      GROUP BY 1`,
  ]);
  const byItem = new Map(sales.map((s) => [s.itemId, { units: Number(s.units), gmv: Number(s.gmv), lastOrder: s.last.toISOString().slice(0, 10) }]));
  return ok({ products: products.map((p) => ({ ...p, sales: byItem.get(p.itemId) ?? null })) });
});
