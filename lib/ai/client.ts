// One client for every LLM call (OpenAI-compatible chat/completions; default the DigitalOcean inference
// endpoint the Ads agents already use). JSON-only answers validated with zod, timeout + retry, and an
// AiCall row per call (model, prompt version, sizes, ok/error; never the prompt content).
// Callers always keep a deterministic fallback: aiJson throws AiUnavailable when there is no model.
import { createHash } from "node:crypto";
import type { ZodType } from "zod";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { TaskError, withRetry } from "@/lib/tasks/runner";

export class AiUnavailable extends TaskError {
  constructor(reason: string) { super("ai_unavailable", reason, false); }
}

export const aiConfigured = () => !!process.env.MODEL_ACCESS_KEY?.trim();
export const aiModel = () => process.env.AI_NORMALIZER_MODEL || "openai-gpt-oss-120b";
const baseUrl = () => (process.env.AI_INFERENCE_BASE_URL || "https://inference.do-ai.run/v1").replace(/\/$/, "");

export interface AiRequest<T> {
  purpose: string; promptVersion: string; system: string; input: unknown; schema: ZodType<T>;
  orgId?: bigint | null; maxTokens?: number; timeoutMs?: number; attempts?: number;
}

/** Pulls the JSON object out of a model answer (plain, or inside a ``` fence). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const raw = (fenced ?? text).trim();
  const start = raw.indexOf("{"), end = raw.lastIndexOf("}");
  return JSON.parse(start >= 0 && end > start ? raw.slice(start, end + 1) : raw);
}

const bigintSafe = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));

/** Calls the model and returns the validated JSON. Throws AiUnavailable (no key) or a TaskError. */
export async function aiJson<T>(r: AiRequest<T>): Promise<T> {
  const key = process.env.MODEL_ACCESS_KEY?.trim();
  if (!key) throw new AiUnavailable("AI model is not configured (MODEL_ACCESS_KEY)");
  const model = aiModel(), input = bigintSafe(r.input);
  const inputHash = createHash("sha256").update(`${r.promptVersion}\n${r.system}\n${input}`).digest("hex").slice(0, 32);
  const t0 = Date.now();
  let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
  try {
    const out = await withRetry(async () => {
      const controller = new AbortController(), timer = setTimeout(() => controller.abort(), r.timeoutMs ?? 60_000);
      try {
        const res = await fetch(`${baseUrl()}/chat/completions`, {
          method: "POST", signal: controller.signal,
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
          body: JSON.stringify({ model, temperature: 0, max_tokens: r.maxTokens ?? 2400, stream: false, response_format: { type: "json_object" },
            messages: [{ role: "system", content: r.system }, { role: "user", content: input }] }),
        });
        if (res.status === 401 || res.status === 403) throw new TaskError("ai_auth", "AI model rejected the key", false);
        if (res.status === 429 || res.status >= 500) throw new TaskError("ai_temporary", `AI model HTTP ${res.status}`, true);
        if (!res.ok) throw new TaskError("ai_bad_request", `AI model HTTP ${res.status}`, false);
        const body = await res.json() as { choices?: { message?: { content?: string } }[]; usage?: typeof usage };
        usage = body.usage;
        const parsed = r.schema.safeParse(extractJson(body.choices?.[0]?.message?.content ?? ""));
        if (!parsed.success) throw new TaskError("ai_bad_output", "AI answer did not match the expected format", true);
        return parsed.data;
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw new TaskError("ai_timeout", "AI model timed out", true);
        if (e instanceof SyntaxError) throw new TaskError("ai_bad_output", "AI answer was not JSON", true);
        throw e;
      } finally { clearTimeout(timer); }
    }, { maxAttempts: r.attempts ?? 2, baseDelayMs: 1500 });
    await logCall(r, model, inputHash, Date.now() - t0, true, usage);
    return out;
  } catch (e) {
    await logCall(r, model, inputHash, Date.now() - t0, false, usage, (e as { code?: string }).code ?? "error");
    throw e;
  }
}

async function logCall(r: AiRequest<unknown>, model: string, inputHash: string, ms: number, ok: boolean, usage?: { prompt_tokens?: number; completion_tokens?: number }, error?: string) {
  await prisma.aiCall.create({
    data: { orgId: r.orgId ?? null, purpose: r.purpose, model, promptVersion: r.promptVersion, inputHash, promptTokens: usage?.prompt_tokens ?? null, completionTokens: usage?.completion_tokens ?? null, ms, ok, error: error ?? null },
  }).catch((e) => logger.warn("ai.log_failed", { error: (e as Error).message }));
}
