// Push-import of customer-site search results read by the local agent MCP in the user's own Chrome:
// blinkit.com (blinkit_keyword_rank) and swiggy.com/instamart (instamart_keyword_rank, one payload per
// delivery area with the dark store that served it as facilityId).
import { z } from "zod";
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest, parseBody } from "@/lib/http";
import { requireSession, assertCsrf } from "@/lib/auth/session";
import { requirePermission, resolveOrgId } from "@/lib/rbac/authorize";
import { rateLimit } from "@/lib/ratelimit";
import { writeAudit } from "@/lib/audit";
import { ingestSearch } from "@/lib/seo/search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  brandId: z.string().regex(/^\d+$/),
  platform: z.enum(["blinkit", "instamart"]).default("blinkit"),
  payload: z.object({
    facilityId: z.number().int().positive().max(2_147_483_647).nullish(),
    city: z.string().min(1).max(80), location: z.string().max(300).optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    results: z.array(z.object({ keyword: z.string().min(1).max(120), products: z.array(z.record(z.string(), z.unknown())).max(100) })).min(1).max(20),
  }),
});

export const POST = handler(async (req) => {
  const session = await requireSession(req);
  assertCsrf(req);
  const orgId = resolveOrgId(session);
  await requirePermission(session, orgId, "integration:create");
  const body = await parseBody(req, schema);
  // An Instamart run imports once per delivery area (up to 40), so it gets its own, larger budget.
  await rateLimit(body.platform === "instamart" ? `search-import-im:${orgId}` : `search-import:${orgId}`, body.platform === "instamart" ? 120 : 20, 3600);
  const [brand, platform] = await Promise.all([
    prisma.brand.findFirst({ where: { id: BigInt(body.brandId), orgId }, select: { id: true } }),
    prisma.platform.findUnique({ where: { slug: body.platform }, select: { id: true } }),
  ]);
  if (!brand || !platform) throw BadRequest(`Invalid brand, or the ${body.platform} platform is missing`);
  const result = await ingestSearch({ orgId, brandId: brand.id, platformId: platform.id }, body.payload, body.payload.facilityId ?? null);
  await writeAudit({ userId: session.userId, orgId, action: "seo.search_imported", target: brand.id.toString(), meta: { ...result, platform: body.platform, facilityId: body.payload.facilityId ?? null } });
  return ok(result);
});
