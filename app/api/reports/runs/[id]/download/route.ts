// Streams a report file. Needs BOTH a valid, unexpired signature AND a signed-in admin of the report's
// org, so a forwarded link is useless to anyone else. Files are never under /public.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { Readable } from "node:stream";
import { prisma } from "@/lib/db";
import { handler, Forbidden, NotFound } from "@/lib/http";
import { requireSession } from "@/lib/auth/session";
import { requirePermission } from "@/lib/rbac/authorize";
import { writeAudit } from "@/lib/audit";
import { idParam } from "@/lib/reports/api";
import { MIME } from "@/lib/reports/render";
import { filePath, verifyDownload } from "@/lib/reports/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req, ctx: { params: Promise<{ id: string }> | { id: string } }) => {
  const session = await requireSession(req);
  const { id } = await ctx.params;
  const runId = idParam(id);
  const u = new URL(req.url);
  const check = verifyDownload(runId, Number(u.searchParams.get("exp")), u.searchParams.get("sig") ?? "");
  if (check !== "ok") throw Forbidden(check === "expired" ? "This download link has expired; open the report again for a new one" : "Invalid download link");
  const run = await prisma.reportRun.findUnique({ where: { id: runId } });
  if (!run) throw NotFound("Report not found");
  await requirePermission(session, run.orgId, "report:manage"); // 403 without revealing anything about the report
  if (run.status !== "completed" || !run.fileKey) throw NotFound("This report file has expired or was deleted");
  const p = filePath(run.fileKey);
  const info = await stat(p).catch(() => null);
  if (!info) throw NotFound("This report file has expired or was deleted");
  await writeAudit({ orgId: run.orgId, userId: session.userId, action: "report.downloaded", target: run.id.toString() });
  const name = run.fileName ?? `report-${run.id}`;
  return new Response(Readable.toWeb(createReadStream(p)) as ReadableStream, {
    headers: { "content-type": MIME[run.format], "content-length": String(info.size), "content-disposition": `attachment; filename="${name.replace(/[^\w.-]/g, "_")}"`, "cache-control": "private, no-store" },
  });
});
