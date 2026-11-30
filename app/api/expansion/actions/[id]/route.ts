// Seller decision on one action-plan line: accepted (will act), done, dismissed, or back to open.
import { z } from "zod";
import { prisma } from "@/lib/db";
import { handler, ok, parseBody, NotFound } from "@/lib/http";
import { assertCsrf, requireSession } from "@/lib/auth/session";
import { sellerScope } from "@/lib/channels/queries";
import { writeAudit } from "@/lib/audit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const PATCH = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  assertCsrf(req);
  const session = await requireSession(req);
  const scope = await sellerScope(req, "inventory:update");
  const { id } = await ctx.params;
  if (!/^\d{1,18}$/.test(id)) throw NotFound();
  const b = await parseBody(req, z.object({ status: z.enum(["open", "accepted", "done", "dismissed"]) }));
  const r = await prisma.expansionAction.updateMany({ where: { id: BigInt(id), brandId: scope.brandId }, data: { status: b.status, decidedBy: session.userId, decidedAt: new Date() } });
  if (!r.count) throw NotFound("Action not found");
  await writeAudit({ orgId: scope.orgId, userId: session.userId, action: `expansion.action_${b.status}`, target: id });
  return ok({ id, status: b.status });
});
