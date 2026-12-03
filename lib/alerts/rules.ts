// Alert rule catalogue: per type, a name, what it watches and its default thresholds. Every org gets one
// enabled rule per type on first use; admins tune thresholds, recipients and cooldown on the Alerts page.
import { z } from "zod";
import type { AlertType } from "@prisma/client";
import { prisma } from "@/lib/db";

export const RULES: Record<AlertType, { name: string; description: string; config: z.ZodType<Record<string, number>>; defaults: Record<string, number> }> = {
  SALES_ANOMALY: { name: "Sales drop", description: "Yesterday's sales far below a normal day of the same weekday.", config: z.object({ dropPct: z.number().min(5).max(95), minDailySales: z.number().min(0) }), defaults: { dropPct: 30, minDailySales: 500 } },
  STOCKOUT: { name: "Out of stock", description: "An item that was selling has no sellable stock at a warehouse.", config: z.object({}), defaults: {} },
  LOW_STOCK: { name: "Low stock", description: "Stock left for fewer days than this at last week's sales rate.", config: z.object({ coverDays: z.number().min(1).max(60) }), defaults: { coverDays: 7 } },
  AVAILABILITY_DROP: { name: "Availability drop", description: "More products below their dark-store availability target than in the previous snapshot.", config: z.object({ minIncrease: z.number().int().min(1).max(10_000) }), defaults: { minIncrease: 10 } },
  RANK_DROP: { name: "Search rank drop", description: "Organic blinkit.com rank fell by this many positions, or the product disappeared.", config: z.object({ positions: z.number().int().min(1).max(50) }), defaults: { positions: 5 } },
  AD_SPEND_SPIKE: { name: "Ad spend spike / low ROAS", description: "A campaign spent far above its 7-day average, or its ROAS fell below the minimum.", config: z.object({ spikeMultiple: z.number().min(1.2).max(20), minSpend: z.number().min(0), minRoas: z.number().min(0).max(50) }), defaults: { spikeMultiple: 2, minSpend: 200, minRoas: 1 } },
  PRICE_CHANGE: { name: "Price change", description: "Your or a competitor's price moved by this % between searches.", config: z.object({ changePct: z.number().min(1).max(90) }), defaults: { changePct: 10 } },
  DELIST_RISK: { name: "Delist risk", description: "Products Blinkit may remove from dark stores within this many days (dark store action plan).", config: z.object({ withinDays: z.number().int().min(1).max(30) }), defaults: { withinDays: 7 } },
};

export const ALERT_TYPES = Object.keys(RULES) as AlertType[];

/** Creates the missing default rules for an org (idempotent). */
export async function ensureDefaultRules(orgId: bigint) {
  const have = new Set((await prisma.alertRule.findMany({ where: { orgId }, select: { type: true } })).map((r) => r.type));
  const missing = ALERT_TYPES.filter((t) => !have.has(t));
  if (missing.length) await prisma.alertRule.createMany({ data: missing.map((type) => ({ orgId, type, name: RULES[type].name, config: RULES[type].defaults, channels: ["email"], enabled: true })) });
  return missing.length;
}

/** Rule config merged over the defaults (an old or partial config still works). */
export const ruleConfig = (type: AlertType, config: unknown) => ({ ...RULES[type].defaults, ...((config ?? {}) as Record<string, number>) });
