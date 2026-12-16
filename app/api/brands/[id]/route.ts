// Rename a brand (Owner / Org Admin). Data stays linked by brand id, so nothing else changes.
import { z } from "zod";
import { prisma } from "@/lib/db";
import { handler, ok, parseBody, NotFound } from "@/lib/http";
import { requireSession, assertCsrf } from "@/lib/auth/session";
import { requirePermission, resolveOrgId } from "@/lib/rbac/authorize";
import { writeAudit } from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({ name: z.string().trim().min(2).max(120) });

export const PATCH = handler(async (req, ctx: { params: { id: string } }) => {
  const session = await requireSession(req);
  assertCsrf(req);
  const orgId = resolveOrgId(session);
  await requirePermission(session, orgId, "brand:update");
  if (!/^\d{1,18}$/.test(ctx.params.id)) throw NotFound("Brand not found");
  const { name } = await parseBody(req, schema);
  const brand = await prisma.brand.findFirst({ where: { id: BigInt(ctx.params.id), orgId }, select: { id: true, name: true } });
  if (!brand) throw NotFound("Brand not found");
  await prisma.brand.update({ where: { id: brand.id }, data: { name } });
  await writeAudit({ userId: session.userId, orgId, action: "brand.renamed", target: `${brand.name} -> ${name}` });
  return ok({ id: brand.id, name });
});
