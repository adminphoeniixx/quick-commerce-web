// Alert rules of the org (default ones are created on first look).
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { alertScope, ruleView } from "@/lib/alerts/api";
import { ensureDefaultRules } from "@/lib/alerts/rules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const { orgId } = await alertScope(req, "alert:read");
  await ensureDefaultRules(orgId);
  const rules = await prisma.alertRule.findMany({ where: { orgId }, orderBy: { id: "asc" } });
  return ok({ rules: rules.map(ruleView) });
});
