import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { aiJson, AiUnavailable, extractJson } from "./client";

afterEach(() => { vi.unstubAllGlobals(); delete process.env.MODEL_ACCESS_KEY; });
const schema = z.object({ ok: z.boolean() });

describe("ai client", () => {
  it("extracts JSON from plain or fenced answers", () => {
    expect(extractJson('{"ok":true}')).toEqual({ ok: true });
    expect(extractJson('Sure:\n```json\n{"ok":false}\n```')).toEqual({ ok: false });
  });
  it("without a key it says unavailable (callers fall back)", async () => {
    await expect(aiJson({ purpose: "t", promptVersion: "v", system: "s", input: {}, schema })).rejects.toBeInstanceOf(AiUnavailable);
  });
  it("validates the answer and retries a malformed one", async () => {
    process.env.MODEL_ACCESS_KEY = "k";
    const answers = ['{"nope":1}', '{"ok":true}'];
    const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: answers.shift() } }], usage: { prompt_tokens: 10, completion_tokens: 2 } }), { status: 200 }));
    vi.stubGlobal("fetch", fetch);
    expect(await aiJson({ purpose: "t", promptVersion: "v", system: "s", input: { a: 1n }, schema })).toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("a rejected key is permanent (no retry)", async () => {
    process.env.MODEL_ACCESS_KEY = "k";
    const fetch = vi.fn(async () => new Response("no", { status: 401 }));
    vi.stubGlobal("fetch", fetch);
    await expect(aiJson({ purpose: "t", promptVersion: "v", system: "s", input: {}, schema })).rejects.toMatchObject({ code: "ai_auth" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
