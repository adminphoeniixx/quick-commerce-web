// Report history (GET) and "generate now" (POST): the file is built by the worker, never in this request.
import { prisma } from "@/lib/db";
import { handler, ok, parseBody } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { writeAudit } from "@/lib/audit";
import { asBadRequest, asList, reportAdmin, runRequestSchema, runView } from "@/lib/reports/api";
import { requestReport } from "@/lib/reports/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const { orgId } = await reportAdmin(req);
  const status = new URL(req.url).searchParams.get("status");
  const runs = await prisma.reportRun.findMany({
    where: { orgId, ...(status ? { status: status as never } : {}) }, orderBy: { createdAt: "desc" }, take: 100,
  });
  return ok({ runs: runs.map(runView) });
});

export const POST = handler(async (req) => {
  const { session, orgId } = await reportAdmin(req, true);
  await rateLimit(`report-generate:${orgId}`, 30, 3600);
  const b = await parseBody(req, runRequestSchema);
  const brandId = b.brandId ? BigInt(b.brandId) : null;
  if (brandId && !(await prisma.brand.findFirst({ where: { id: brandId, orgId }, select: { id: true } }))) return asBadRequest(new RangeError("Brand not found"));
  const recipients = b.email ? { to: asList(b.email.to), cc: asList(b.email.cc), bcc: asList(b.email.bcc) } : null;
  const { run, created } = await requestReport({ orgId, brandId, type: b.type, from: b.from, to: b.to, timezone: b.timezone, format: b.format, createdBy: session.userId, recipients, emailDefaults: b.emailDefaults }).catch(asBadRequest);
  await writeAudit({ orgId, userId: session.userId, action: "report.requested", target: run.id.toString(), meta: { type: b.type, format: b.format, emailed: !!recipients || !!b.emailDefaults } });
  return ok({ run: runView(run), created }, { status: 202 });
});
