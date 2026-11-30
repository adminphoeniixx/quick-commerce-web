// Shared bits for /api/alerts/*: org scope + permission, and the JSON view of an alert / rule.
import type { Alert, AlertRule } from "@prisma/client";
import { assertCsrf, requireSession, type Session } from "@/lib/auth/session";
import { requirePermission, resolveOrgId } from "@/lib/rbac/authorize";
import type { Permission } from "@/lib/rbac/permissions";
import { RULES, ruleConfig } from "./rules";

export async function alertScope(req: Request, permission: Permission, write = false): Promise<{ session: Session; orgId: bigint }> {
  if (write) assertCsrf(req);
  const session = await requireSession(req);
  const orgId = resolveOrgId(session, new URL(req.url).searchParams.get("orgId"));
  await requirePermission(session, orgId, permission);
  return { session, orgId };
}

export const alertView = (a: Alert & { rule?: Pick<AlertRule, "type" | "name"> }) => ({
  id: a.id.toString(), type: a.rule?.type ?? null, rule: a.rule ? a.rule.name || RULES[a.rule.type].name : null, severity: a.severity, title: a.title, status: a.status,
  brandId: a.brandId?.toString() ?? null, payload: a.payload, triggeredAt: a.triggeredAt.toISOString(), acknowledgedAt: a.acknowledgedAt?.toISOString() ?? null, emailed: !!a.emailJobId,
});

export const ruleView = (r: AlertRule) => ({
  id: r.id.toString(), type: r.type, name: r.name || RULES[r.type].name, description: RULES[r.type].description, enabled: r.enabled, config: ruleConfig(r.type, r.config),
  defaults: RULES[r.type].defaults, cooldownMinutes: r.cooldownMinutes, recipients: r.recipients, lastEvaluatedAt: r.lastEvaluatedAt?.toISOString() ?? null,
});
