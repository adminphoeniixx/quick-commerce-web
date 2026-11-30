// Admin: report email history.
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { emailView, reportAdmin } from "@/lib/reports/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const { orgId } = await reportAdmin(req);
  const emails = await prisma.emailJob.findMany({ where: { orgId }, orderBy: { createdAt: "desc" }, take: 100, include: { reportRun: { select: { title: true } } } });
  return ok({ emails: emails.map(emailView) });
});
