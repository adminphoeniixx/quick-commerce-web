// Pure orchestration helpers (no DB): run a set of tasks with dependencies, in parallel where they are
// independent, with a concurrency cap; retry one call with exponential backoff and a timeout.
//
// runTaskGraph: a task starts when all its dependencies completed. A failed task never stops tasks
// that do not depend on it; tasks that depend on it (directly or not) end "skipped". Results are
// settled like Promise.allSettled, one per task.

export class TaskError extends Error {
  constructor(
    public code: string,
    /** Safe to show to users. */
    public userMessage: string,
    public retryable: boolean,
    /** Internal detail for logs/admin; never secrets. */
    public internal?: string,
  ) { super(userMessage); }
}

/** Retryable unless it is known to be permanent (validation, auth, bad recipient, business rule). */
export function isRetryable(e: unknown): boolean {
  if (e && typeof e === "object" && "retryable" in e && typeof (e as { retryable: unknown }).retryable === "boolean") return (e as { retryable: boolean }).retryable;
  const code = (e as { code?: string })?.code ?? "";
  // Prisma: P1001 can't reach DB, P1002 timeout, P1008 op timeout, P1017 closed, P2024 pool timeout, P2034 write conflict
  if (/^P(1001|1002|1008|1017|2024|2034)$/.test(code)) return true;
  if (/^P2/.test(code)) return false; // other request errors: constraint/validation
  if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EPIPE/.test(code)) return true;
  if (e instanceof TypeError || e instanceof RangeError || e instanceof SyntaxError) return false;
  return true;
}

export const backoffMs = (attempt: number, baseMs: number, maxMs = 5 * 60_000) =>
  Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));

export class TimeoutError extends TaskError {
  constructor(ms: number) { super("timeout", `Timed out after ${Math.round(ms / 1000)}s`, true); }
}

export async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (!ms || ms <= 0) return p;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new TimeoutError(ms)), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}

export interface RetryOpts { maxAttempts: number; baseDelayMs: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void>; onRetry?: (attempt: number, error: unknown, delayMs: number) => void }

/** Calls fn until it succeeds, a non-retryable error happens, or maxAttempts is reached. */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, o: RetryOpts): Promise<T> {
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTimeout(fn(attempt), o.timeoutMs ?? 0);
    } catch (e) {
      if (attempt >= o.maxAttempts || !isRetryable(e)) throw e;
      const delay = backoffMs(attempt, o.baseDelayMs);
      o.onRetry?.(attempt, e, delay);
      await sleep(delay);
    }
  }
}

export interface GraphTask<T = unknown> { id: string; dependsOn?: string[]; run: () => Promise<T> }
export type GraphResult<T = unknown> =
  | { id: string; status: "fulfilled"; value: T; ms: number }
  | { id: string; status: "rejected"; reason: unknown; ms: number }
  | { id: string; status: "skipped"; reason: string };

/** Runs tasks respecting dependencies, at most `concurrency` at once. Throws only on a bad graph. */
export async function runTaskGraph<T>(tasks: GraphTask<T>[], concurrency: number): Promise<GraphResult<T>[]> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  if (byId.size !== tasks.length) throw new Error("Duplicate task id");
  for (const t of tasks) for (const d of t.dependsOn ?? []) if (!byId.has(d)) throw new Error(`Task ${t.id} depends on unknown task ${d}`);
  // cycle check (DFS)
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): void => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) throw new Error(`Dependency cycle at ${id}`);
    state.set(id, 1);
    for (const d of byId.get(id)!.dependsOn ?? []) visit(d);
    state.set(id, 2);
  };
  tasks.forEach((t) => visit(t.id));

  const results = new Map<string, GraphResult<T>>();
  const limit = Math.max(1, concurrency);
  const started = new Set<string>();
  let running = 0;
  return new Promise((resolve) => {
    const pump = () => {
      for (const t of tasks) {
        if (results.has(t.id) || started.has(t.id)) continue;
        const deps = t.dependsOn ?? [];
        const failedDep = deps.find((d) => results.has(d) && results.get(d)!.status !== "fulfilled");
        if (failedDep) { results.set(t.id, { id: t.id, status: "skipped", reason: `dependency ${failedDep} did not complete` }); continue; }
        if (!deps.every((d) => results.get(d)?.status === "fulfilled")) continue;
        if (running >= limit) continue;
        started.add(t.id);
        running++;
        const t0 = Date.now();
        Promise.resolve().then(t.run).then(
          (value) => results.set(t.id, { id: t.id, status: "fulfilled", value, ms: Date.now() - t0 }),
          (reason) => results.set(t.id, { id: t.id, status: "rejected", reason, ms: Date.now() - t0 }),
        ).finally(() => { running--; pump(); });
      }
      // skipped tasks can unlock more skips; loop until stable
      if (results.size === tasks.length) { resolve(tasks.map((t) => results.get(t.id)!)); return; }
      if (running === 0 && tasks.some((t) => !results.has(t.id) && !started.has(t.id))) pump();
    };
    pump();
  });
}
