// Admin: org-wide default report recipients (added to every report email).
import { z } from "zod";
import { handler, ok, parseBody } from "@/lib/http";
import { asBadRequest, asList, recipientsSchema, reportAdmin } from "@/lib/reports/api";
import { getReportSettings, updateReportSettings } from "@/lib/reports/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const { orgId } = await reportAdmin(req);
  return ok(await getReportSettings(orgId));
});

export const PUT = handler(async (req) => {
  const { session, orgId } = await reportAdmin(req, true);
  const b = await parseBody(req, z.object(recipientsSchema));
  return ok(await updateReportSettings(orgId, session.userId, { to: asList(b.to), cc: asList(b.cc), bcc: asList(b.bcc) }).catch(asBadRequest));
});
