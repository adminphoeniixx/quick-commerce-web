// TaskJob persistence: one row per background task, keyed by an idempotency key so the same job
// arriving twice (double click, retried HTTP call, scheduler restart) reuses the first row.
import { Prisma, type TaskJob, type TaskStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { isRetryable, TaskError } from "./runner";

export const TASK_MAX_ATTEMPTS = Number(process.env.TASK_MAX_ATTEMPTS ?? process.env.JOB_MAX_ATTEMPTS ?? 3);
/** A task "running" longer than this is treated as abandoned by a crashed worker. */
export const TASK_STUCK_MS = Number(process.env.TASK_STUCK_MS ?? 30 * 60_000);

const jsonOf = (v: unknown) => (v == null ? Prisma.JsonNull : (JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x))) as Prisma.InputJsonValue));

/** Creates the task, or returns the existing one for the same key (created = false). */
export async function createTask(input: { name: string; idempotencyKey: string; orgId?: bigint | null; userId?: bigint | null; input?: unknown; maxAttempts?: number; dependsOnId?: bigint | null; status?: TaskStatus }): Promise<{ task: TaskJob; created: boolean }> {
  try {
    const task = await prisma.taskJob.create({
      data: {
        name: input.name, idempotencyKey: input.idempotencyKey.slice(0, 250), orgId: input.orgId ?? null, userId: input.userId ?? null,
        input: jsonOf(input.input), maxAttempts: input.maxAttempts ?? TASK_MAX_ATTEMPTS, dependsOnId: input.dependsOnId ?? null, status: input.status ?? "queued",
      },
    });
    return { task, created: true };
  } catch (e) {
    if ((e as { code?: string }).code !== "P2002") throw e;
    return { task: await prisma.taskJob.findUniqueOrThrow({ where: { idempotencyKey: input.idempotencyKey.slice(0, 250) } }), created: false };
  }
}

/** Claims a task for running. Returns null when it is already running/finished/cancelled (duplicate delivery). */
export async function startTask(id: bigint): Promise<TaskJob | null> {
  const r = await prisma.taskJob.updateMany({
    where: { id, status: { in: ["pending", "queued", "retrying", "failed"] } },
    data: { status: "running", startedAt: new Date(), attempts: { increment: 1 }, errorCode: null, errorMessage: null, nextRetryAt: null },
  });
  return r.count ? prisma.taskJob.findUnique({ where: { id } }) : null;
}

export async function completeTask(t: TaskJob, result?: unknown) {
  const finishedAt = new Date();
  return prisma.taskJob.update({
    where: { id: t.id },
    data: { status: "completed", finishedAt, durationMs: t.startedAt ? finishedAt.getTime() - t.startedAt.getTime() : null, result: jsonOf(result), retryable: null },
  });
}

/** Records a failure. Retryable and attempts left → "retrying" (caller re-queues); else "permanently_failed". */
export async function failTask(t: TaskJob, e: unknown, nextDelayMs?: number): Promise<{ willRetry: boolean }> {
  const retryable = isRetryable(e);
  const willRetry = retryable && t.attempts < t.maxAttempts;
  const finishedAt = new Date();
  const code = e instanceof TaskError ? e.code : ((e as { code?: string })?.code ?? "error");
  const message = (e instanceof TaskError ? e.userMessage : (e as Error)?.message ?? String(e)).slice(0, 500);
  await prisma.taskJob.update({
    where: { id: t.id },
    data: {
      status: willRetry ? "retrying" : "permanently_failed", finishedAt, durationMs: t.startedAt ? finishedAt.getTime() - t.startedAt.getTime() : null,
      errorCode: String(code).slice(0, 60), errorMessage: message, retryable, nextRetryAt: willRetry && nextDelayMs != null ? new Date(Date.now() + nextDelayMs) : null,
    },
  });
  return { willRetry };
}

export async function cancelTask(id: bigint) {
  const r = await prisma.taskJob.updateMany({ where: { id, status: { in: ["pending", "queued", "retrying", "failed"] } }, data: { status: "cancelled", finishedAt: new Date() } });
  return r.count > 0;
}

/** Admin "retry": a failed/permanently failed task gets a fresh attempt budget. */
export async function resetForManualRetry(id: bigint) {
  const r = await prisma.taskJob.updateMany({ where: { id, status: { in: ["failed", "permanently_failed", "cancelled"] } }, data: { status: "queued", attempts: 0, errorCode: null, errorMessage: null, nextRetryAt: null, finishedAt: null } });
  return r.count > 0;
}

/** Tasks left "running" by a crashed worker go back to "retrying" (or fail when out of attempts). */
export async function recoverStuckTasks(now = new Date()) {
  const cutoff = new Date(now.getTime() - TASK_STUCK_MS);
  const stuck = await prisma.taskJob.findMany({ where: { status: "running", startedAt: { lt: cutoff } }, take: 200 });
  for (const t of stuck) {
    const out = t.attempts >= t.maxAttempts;
    await prisma.taskJob.updateMany({
      where: { id: t.id, status: "running" },
      data: { status: out ? "permanently_failed" : "retrying", finishedAt: now, errorCode: "worker_lost", errorMessage: "The worker stopped while this task was running", retryable: !out },
    });
  }
  return stuck;
}
