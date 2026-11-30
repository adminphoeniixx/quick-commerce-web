// Admin: retry a failed task (its report or email).
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest, NotFound } from "@/lib/http";
import { asBadRequest, idParam, reportAdmin } from "@/lib/reports/api";
import { retryEmail, retryReport } from "@/lib/reports/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  const { session, orgId } = await reportAdmin(req, true);
  const { id } = await ctx.params;
  const t = await prisma.taskJob.findFirst({ where: { id: idParam(id), orgId } });
  if (!t) throw NotFound("Task not found");
  if (t.name === "report.generate") {
    const run = await prisma.reportRun.findFirst({ where: { taskJobId: t.id, orgId }, select: { id: true } });
    if (!run) throw NotFound("Report not found");
    await retryReport(run.id, session.userId, orgId).catch(asBadRequest);
  } else if (t.name === "email.send") {
    const email = await prisma.emailJob.findFirst({ where: { taskJobId: t.id, orgId }, select: { id: true } });
    if (!email) throw NotFound("Email not found");
    await retryEmail(email.id, session.userId, orgId).catch(asBadRequest);
  } else throw BadRequest("This task cannot be retried from here");
  return ok({ queued: true }, { status: 202 });
});
