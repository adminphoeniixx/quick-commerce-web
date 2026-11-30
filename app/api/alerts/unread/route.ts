// Count for the header bell: alerts not acknowledged yet.
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { alertScope } from "@/lib/alerts/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const { orgId } = await alertScope(req, "alert:read");
  const [open, critical] = await Promise.all([
    prisma.alert.count({ where: { orgId, status: { not: "ACKNOWLEDGED" } } }),
    prisma.alert.count({ where: { orgId, status: { not: "ACKNOWLEDGED" }, severity: "critical" } }),
  ]);
  return ok({ open, critical });
});
