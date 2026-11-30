// Dark store action plan, AI part: three specialists review the most important lines (by score) and
// say, in one seller-facing sentence each, whether the suggested actions are worth doing. They never
// change scores, money or targets. No model → every line keeps the deterministic actions ("review").
import { z } from "zod";
import { aiConfigured, aiJson, aiModel, AiUnavailable } from "@/lib/ai/client";
import { logger } from "@/lib/logger";
import type { PlanLine } from "./score";

export const AI_REVIEW_LIMIT = Number(process.env.EXPANSION_AI_LIMIT ?? 30);
export const PROMPT_VERSION = "expansion-v1";

const ROLES = [
  { role: "Operations specialist", focus: "Judge stock and supply: is availability or stock cover the real reason, and is sending stock worth it before the assessment ends?" },
  { role: "Growth specialist", focus: "Judge visibility and demand: would better search rank or a city-targeted ad realistically lift daily sales to the target in the days left?" },
  { role: "Risk specialist", focus: "Challenge weak evidence, tiny volumes and money at stake versus effort. Prefer 'review' or 'let_go' when the gap is too large for the days left." },
] as const;

const review = z.object({ id: z.string(), verdict: z.enum(["act", "review", "let_go"]), summary: z.string().max(400) });
const answer = z.object({ reviews: z.array(review) });

export interface AiVerdict { verdict: "act" | "review" | "let_go"; summary: string; reviews: { role: string; verdict: string; summary: string }[] }

const evidence = (l: PlanLine, id: string) => ({
  id, bucket: l.bucket, product: l.row.productName, store: l.row.storeName, city: l.row.cityName, level: l.row.level, daysLeft: l.daysLeft,
  rupeesAtStake: l.atStake, rootCauses: l.tags, suggested: l.actions.map((a) => a.label), metrics: l.metrics,
});

/** Reviews up to AI_REVIEW_LIMIT delist-risk / recall lines. Returns verdicts by line index. */
export async function reviewPlan(lines: PlanLine[], orgId: bigint): Promise<{ mode: "multi-agent" | "deterministic-fallback" | "not-needed"; model: string | null; verdicts: Map<number, AiVerdict> }> {
  const picked = lines.map((l, i) => ({ l, i })).filter((x) => x.l.bucket === "delist_risk" || x.l.bucket === "recall").slice(0, AI_REVIEW_LIMIT);
  if (!picked.length) return { mode: "not-needed", model: null, verdicts: new Map() };
  if (!aiConfigured()) return { mode: "deterministic-fallback", model: null, verdicts: new Map() };
  const input = { items: picked.map(({ l, i }) => evidence(l, String(i))) };
  try {
    const results = await Promise.all(ROLES.map((r) => aiJson({
      purpose: "expansion.review", promptVersion: PROMPT_VERSION, orgId, schema: answer, input, maxTokens: 3000,
      system: `You are the ${r.role} for a brand selling on Blinkit (quick commerce, India). ${r.focus} ` +
        "Blinkit keeps a product live at a dark store only if it meets its level's target by the end of the assessment period (average daily units OR value per store). " +
        'For each item return {"id","verdict":"act|review|let_go","summary":"one plain sentence for the seller"}. Return JSON only: {"reviews":[...]}. ' +
        "Use only the numbers given. Never invent numbers, never promise sales, never change targets or money at stake.",
    }).then((a) => ({ role: r.role, reviews: a.reviews }))));
    const verdicts = new Map<number, AiVerdict>();
    for (const { i } of picked) {
      const own = results.flatMap((r) => r.reviews.filter((x) => x.id === String(i)).map((x) => ({ role: r.role, verdict: x.verdict, summary: x.summary })));
      if (own.length < ROLES.length) continue;
      const verdict = own.every((x) => x.verdict === "act") ? "act" : own.filter((x) => x.verdict === "let_go").length >= 2 ? "let_go" : "review";
      verdicts.set(i, { verdict, summary: own.find((x) => x.role.startsWith("Risk"))?.summary ?? own[0].summary, reviews: own });
    }
    return { mode: "multi-agent", model: aiModel(), verdicts };
  } catch (e) {
    if (!(e instanceof AiUnavailable)) logger.warn("expansion.ai_failed", { code: (e as { code?: string }).code });
    return { mode: "deterministic-fallback", model: null, verdicts: new Map() };
  }
}
