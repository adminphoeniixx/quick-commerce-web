// Set a product's image by hand. Instamart exports no product images, so the seller pastes an
// image URL (https only) for each SKU; an empty URL clears it.
import { z } from "zod";
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest, parseBody } from "@/lib/http";
import { assertCsrf, requireSession } from "@/lib/auth/session";
import { requirePermission } from "@/lib/rbac/authorize";
import { sellerScope } from "@/lib/channels/queries";
import { writeAudit } from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const Body = z.object({
  skuCode: z.string().trim().min(1).max(120),
  imageUrl: z.union([z.literal(""), z.string().trim().url().max(1000).refine((u) => u.startsWith("https://"), "Use an https:// image link")]),
});

export const POST = handler(async (req) => {
  assertCsrf(req);
  const session = await requireSession(req);
  const scope = await sellerScope(req, "product:read");
  await requirePermission(session, scope.orgId, "product:update");
  const body = await parseBody(req, Body);
  const imageUrl = body.imageUrl || null;
  const { count } = await prisma.sku.updateMany({ where: { brandId: scope.brandId, skuCode: body.skuCode }, data: { imageUrl } });
  if (!count) throw BadRequest("Product not found");
  await writeAudit({ userId: session.userId, orgId: scope.orgId, action: "seller.product_image", target: body.skuCode, meta: { brandId: scope.brandId, cleared: !imageUrl } });
  return ok({ skuCode: body.skuCode, imageUrl });
});
