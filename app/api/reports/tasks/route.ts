// Admin: background tasks (report generation, report emails) with status, attempts and errors.
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { reportAdmin, taskView } from "@/lib/reports/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const { orgId } = await reportAdmin(req);
  const where = { orgId };
  const [tasks, counts] = await Promise.all([
    prisma.taskJob.findMany({ where, orderBy: { createdAt: "desc" }, take: 100 }),
    prisma.taskJob.groupBy({ by: ["status"], where, _count: true }),
  ]);
  return ok({ tasks: tasks.map(taskView), counts: Object.fromEntries(counts.map((c) => [c.status, c._count])) });
});
