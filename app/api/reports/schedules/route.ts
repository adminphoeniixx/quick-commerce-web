// Admin: list and create report schedules.
import { prisma } from "@/lib/db";
import { handler, ok, parseBody } from "@/lib/http";
import { asBadRequest, asList, reportAdmin, scheduleSchema, scheduleView } from "@/lib/reports/api";
import { createSchedule } from "@/lib/reports/schedules";
import { TaskError } from "@/lib/tasks/runner";
import { Conflict } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const { orgId } = await reportAdmin(req);
  const s = await prisma.reportSchedule.findMany({ where: { report: { orgId } }, include: { report: true }, orderBy: { id: "desc" } });
  return ok({ schedules: s.map(scheduleView) });
});

export const POST = handler(async (req) => {
  const { session, orgId } = await reportAdmin(req, true);
  const b = await parseBody(req, scheduleSchema);
  const s = await createSchedule(orgId, session.userId, { ...b, to: asList(b.to), cc: asList(b.cc), bcc: asList(b.bcc) }).catch((e) => {
    if (e instanceof TaskError && e.code === "duplicate_schedule") throw Conflict(e.userMessage);
    return asBadRequest(e);
  });
  return ok({ schedule: scheduleView(s) }, { status: 201 });
});
