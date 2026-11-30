// Admin: cancel a task that has not started (or is waiting to retry). A running task is never killed
// mid-way: it finishes, so no half-written file or half-sent email is left behind.
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest, NotFound } from "@/lib/http";
import { writeAudit } from "@/lib/audit";
import { queuesEnabled } from "@/lib/queue/connection";
import { reportsQueue } from "@/lib/queue/queues";
import { idParam, reportAdmin } from "@/lib/reports/api";
import { cancelTask } from "@/lib/tasks/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  const { session, orgId } = await reportAdmin(req, true);
  const { id } = await ctx.params;
  const t = await prisma.taskJob.findFirst({ where: { id: idParam(id), orgId } });
  if (!t) throw NotFound("Task not found");
  if (!(await cancelTask(t.id))) throw BadRequest(`A ${t.status} task cannot be cancelled`);
  if (t.name === "report.generate") {
    const run = await prisma.reportRun.findFirst({ where: { taskJobId: t.id } });
    if (run) {
      await prisma.reportRun.updateMany({ where: { id: run.id, status: { in: ["queued", "failed"] } }, data: { status: "failed", errorCode: "cancelled", errorMessage: "Cancelled by an admin" } });
      if (queuesEnabled()) await reportsQueue().remove(`report-${run.id}`).catch(() => 0);
    }
  } else if (t.name === "email.send") {
    const email = await prisma.emailJob.findFirst({ where: { taskJobId: t.id } });
    if (email) {
      await prisma.emailJob.updateMany({ where: { id: email.id, status: { in: ["queued", "failed", "retrying"] } }, data: { status: "permanently_failed", errorCode: "cancelled", failureReason: "Cancelled by an admin" } });
      if (queuesEnabled()) await reportsQueue().remove(`email-${email.id}`).catch(() => 0);
    }
  }
  await writeAudit({ orgId, userId: session.userId, action: "task.cancelled", target: t.id.toString(), meta: { name: t.name } });
  return ok({ cancelled: true });
});
