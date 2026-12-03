// Alerts list (newest first) with counts by status and severity.
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { alertScope, alertView } from "@/lib/alerts/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const { orgId } = await alertScope(req, "alert:read");
  const u = new URL(req.url).searchParams;
  const status = u.get("status"), severity = u.get("severity"), type = u.get("type");
  const where = { orgId, ...(status ? { status: status as never } : {}), ...(severity ? { severity: severity as never } : {}), ...(type ? { rule: { type: type as never } } : {}) };
  const [alerts, byStatus, bySeverity] = await Promise.all([
    prisma.alert.findMany({ where, include: { rule: { select: { type: true, name: true } } }, orderBy: { triggeredAt: "desc" }, take: 200 }),
    prisma.alert.groupBy({ by: ["status"], where: { orgId }, _count: true }),
    prisma.alert.groupBy({ by: ["severity"], where: { orgId, status: { not: "ACKNOWLEDGED" } }, _count: true }),
  ]);
  return ok({ alerts: alerts.map(alertView), byStatus: Object.fromEntries(byStatus.map((x) => [x.status, x._count])), openBySeverity: Object.fromEntries(bySeverity.map((x) => [x.severity, x._count])) });
});
