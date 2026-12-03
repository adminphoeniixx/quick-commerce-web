// Acknowledge every open alert of the org.
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { alertScope } from "@/lib/alerts/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req) => {
  const { session, orgId } = await alertScope(req, "alert:read", true);
  const r = await prisma.alert.updateMany({ where: { orgId, status: { not: "ACKNOWLEDGED" } }, data: { status: "ACKNOWLEDGED", acknowledgedAt: new Date(), acknowledgedBy: session.userId } });
  return ok({ acknowledged: r.count });
});
