// Admin: email a completed report now (a new email each time; the scheduled one is never duplicated).
import { prisma } from "@/lib/db";
import { handler, ok, parseBody, NotFound } from "@/lib/http";
import { z } from "zod";
import { rateLimit } from "@/lib/ratelimit";
import { asBadRequest, asList, emailView, idParam, recipientsSchema, reportAdmin } from "@/lib/reports/api";
import { createEmailJob } from "@/lib/reports/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  const { orgId } = await reportAdmin(req, true);
  await rateLimit(`report-email:${orgId}`, 30, 3600);
  const { id } = await ctx.params;
  const b = await parseBody(req, z.object(recipientsSchema));
  const run = await prisma.reportRun.findFirst({ where: { id: idParam(id), orgId } });
  if (!run) throw NotFound("Report not found");
  const email = await createEmailJob(run, { to: asList(b.to), cc: asList(b.cc), bcc: asList(b.bcc) }, { force: true }).catch(asBadRequest);
  return ok({ email: emailView(email) }, { status: 202 });
});
