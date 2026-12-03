// Update one alert rule: on/off, thresholds, cooldown, extra recipients.
import { z } from "zod";
import { prisma } from "@/lib/db";
import { handler, ok, parseBody, BadRequest, NotFound } from "@/lib/http";
import { writeAudit } from "@/lib/audit";
import { cleanRecipients, splitAddresses } from "@/lib/mailer";
import { alertScope, ruleView } from "@/lib/alerts/api";
import { RULES, ruleConfig } from "@/lib/alerts/rules";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const body = z.object({
  enabled: z.boolean().optional(), config: z.record(z.string(), z.number()).optional(), cooldownMinutes: z.number().int().min(5).max(7 * 24 * 60).optional(),
  recipients: z.union([z.array(z.string().max(320)).max(50), z.string().max(5000)]).optional(),
});

export const PUT = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  const { session, orgId } = await alertScope(req, "alert:update", true);
  const { id } = await ctx.params;
  if (!/^\d{1,18}$/.test(id)) throw NotFound();
  const rule = await prisma.alertRule.findFirst({ where: { id: BigInt(id), orgId } });
  if (!rule) throw NotFound("Rule not found");
  const b = await parseBody(req, body);
  let config: Record<string, number> | undefined;
  if (b.config) {
    const parsed = RULES[rule.type].config.safeParse({ ...ruleConfig(rule.type, rule.config), ...b.config });
    if (!parsed.success) throw BadRequest(`Invalid threshold: ${parsed.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ")}`);
    config = parsed.data;
  }
  let recipients: string[] | undefined;
  if (b.recipients !== undefined) {
    const r = cleanRecipients(Array.isArray(b.recipients) ? b.recipients : splitAddresses(b.recipients));
    if (r.invalid.length) throw BadRequest(`Invalid email address: ${r.invalid.join(", ")}`);
    recipients = r.ok;
  }
  const updated = await prisma.alertRule.update({ where: { id: rule.id }, data: { ...(b.enabled != null ? { enabled: b.enabled } : {}), ...(config ? { config } : {}), ...(b.cooldownMinutes ? { cooldownMinutes: b.cooldownMinutes } : {}), ...(recipients ? { recipients } : {}) } });
  await writeAudit({ orgId, userId: session.userId, action: "alert.rule_updated", target: id, meta: { type: rule.type, enabled: updated.enabled } });
  return ok({ rule: ruleView(updated) });
});
