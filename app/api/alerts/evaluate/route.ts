// Check all alert rules now (otherwise hourly and after each sync).
import { handler, ok } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { alertScope } from "@/lib/alerts/api";
import { evaluateAlerts } from "@/lib/alerts/evaluate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req) => {
  const { orgId } = await alertScope(req, "alert:update", true);
  await rateLimit(`alerts-evaluate:${orgId}`, 10, 3600);
  return ok({ created: await evaluateAlerts(orgId) });
});
