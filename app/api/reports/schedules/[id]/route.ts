// Admin: edit (PUT), enable/disable (PATCH {enabled}) or delete a report schedule.
import { z } from "zod";
import { handler, ok, parseBody, Conflict } from "@/lib/http";
import { asBadRequest, asList, idParam, reportAdmin, scheduleSchema, scheduleView } from "@/lib/reports/api";
import { deleteSchedule, setScheduleEnabled, updateSchedule } from "@/lib/reports/schedules";
import { TaskError } from "@/lib/tasks/runner";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> | { id: string } };
const dup = (e: unknown) => { if (e instanceof TaskError && e.code === "duplicate_schedule") throw Conflict(e.userMessage); return asBadRequest(e); };

export const PUT = handler(async (req, ctx: Ctx) => {
  const { session, orgId } = await reportAdmin(req, true);
  const { id } = await ctx.params;
  const b = await parseBody(req, scheduleSchema);
  const s = await updateSchedule(orgId, session.userId, idParam(id), { ...b, to: asList(b.to), cc: asList(b.cc), bcc: asList(b.bcc) }).catch(dup);
  return ok({ schedule: scheduleView(s) });
});

export const PATCH = handler(async (req, ctx: Ctx) => {
  const { session, orgId } = await reportAdmin(req, true);
  const { id } = await ctx.params;
  const b = await parseBody(req, z.object({ enabled: z.boolean() }));
  const s = await setScheduleEnabled(orgId, session.userId, idParam(id), b.enabled).catch(asBadRequest);
  return ok({ schedule: scheduleView(s) });
});

export const DELETE = handler(async (req, ctx: Ctx) => {
  const { session, orgId } = await reportAdmin(req, true);
  const { id } = await ctx.params;
  await deleteSchedule(orgId, session.userId, idParam(id)).catch(asBadRequest);
  return ok({ deleted: true });
});
