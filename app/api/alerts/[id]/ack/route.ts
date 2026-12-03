// Acknowledge one alert.
import { prisma } from "@/lib/db";
import { handler, ok, NotFound } from "@/lib/http";
import { alertScope } from "@/lib/alerts/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  const { session, orgId } = await alertScope(req, "alert:read", true);
  const { id } = await ctx.params;
  if (!/^\d{1,18}$/.test(id)) throw NotFound();
  const r = await prisma.alert.updateMany({ where: { id: BigInt(id), orgId }, data: { status: "ACKNOWLEDGED", acknowledgedAt: new Date(), acknowledgedBy: session.userId } });
  if (!r.count) throw NotFound("Alert not found");
  return ok({ acknowledged: true });
});
