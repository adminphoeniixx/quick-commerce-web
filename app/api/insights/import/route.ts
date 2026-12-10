// Push-import for the Instamart Sales Dashboard payload (SOV, market share, CTR, CVR per day,
// city and product) collected by the local agent MCP's instamart_sync (insights=True).
import { z } from "zod";
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest, parseBody } from "@/lib/http";
import { requireSession, assertCsrf } from "@/lib/auth/session";
import { requirePermission, resolveOrgId } from "@/lib/rbac/authorize";
import { rateLimit } from "@/lib/ratelimit";
import { writeAudit } from "@/lib/audit";
import { importReports } from "@/lib/connections/sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  brandId: z.string().regex(/^\d+$/),
  payload: z.object({
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    rows: z.array(z.record(z.string(), z.unknown())).max(20000),
  }).passthrough(),
});

export const POST = handler(async (req) => {
  const session = await requireSession(req);
  assertCsrf(req);
  const orgId = resolveOrgId(session);
  await requirePermission(session, orgId, "integration:create");
  await rateLimit(`insights-import:${orgId}`, 20, 3600);
  const body = await parseBody(req, schema);
  const [brand, platform] = await Promise.all([
    prisma.brand.findFirst({ where: { id: BigInt(body.brandId), orgId }, select: { id: true } }),
    prisma.platform.findUnique({ where: { slug: "instamart" }, select: { id: true } }),
  ]);
  if (!brand || !platform) throw BadRequest("Invalid brand, or the Instamart platform is missing");
  const results = await importReports({ orgId, brandId: brand.id, platformId: platform.id },
    [{ type: "sales_insights", range: `${body.payload.from}..${body.payload.to}`, status: "ok", fileName: "sales_insights.json", data: Buffer.from(JSON.stringify(body.payload)).toString("base64") }],
    "manual");
  await writeAudit({ userId: session.userId, orgId, action: "insights.imported", target: brand.id.toString(), meta: { from: body.payload.from, to: body.payload.to, rows: body.payload.rows.length } });
  return ok({ results });
});
