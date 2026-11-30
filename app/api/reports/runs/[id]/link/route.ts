// Admin: a short-lived signed download link for a completed report.
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest, NotFound } from "@/lib/http";
import { idParam, reportAdmin } from "@/lib/reports/api";
import { signDownload } from "@/lib/reports/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  const { orgId } = await reportAdmin(req, true);
  const { id } = await ctx.params;
  const run = await prisma.reportRun.findFirst({ where: { id: idParam(id), orgId }, select: { id: true, status: true, fileKey: true } });
  if (!run) throw NotFound("Report not found");
  if (run.status !== "completed" || !run.fileKey) throw BadRequest("This report has no file to download");
  const s = signDownload(run.id, 300);
  return ok({ url: `/api/reports/runs/${run.id}/download?exp=${s.exp}&sig=${s.sig}`, expiresAt: new Date(s.exp * 1000).toISOString() });
});
