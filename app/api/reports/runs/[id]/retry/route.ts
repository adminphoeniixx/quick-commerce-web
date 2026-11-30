// Admin: queue a failed report generation again.
import { handler, ok } from "@/lib/http";
import { asBadRequest, idParam, reportAdmin } from "@/lib/reports/api";
import { retryReport } from "@/lib/reports/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  const { session, orgId } = await reportAdmin(req, true);
  const { id } = await ctx.params;
  await retryReport(idParam(id), session.userId, orgId).catch(asBadRequest);
  return ok({ queued: true }, { status: 202 });
});
