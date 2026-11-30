// Report types QCP can build, and the ones it cannot (with the reason). Admin only.
import { handler, ok } from "@/lib/http";
import { reportAdmin } from "@/lib/reports/api";
import { REPORTS, UNAVAILABLE_REPORTS } from "@/lib/reports/definitions";
import { DEFAULT_TZ } from "@/lib/reports/period";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  await reportAdmin(req);
  return ok({
    reports: REPORTS.map((r) => ({ type: r.type, title: r.title, description: r.description, category: r.category, columns: r.columns.map((c) => c.label) })),
    unavailable: UNAVAILABLE_REPORTS, formats: ["PDF", "XLSX", "CSV"], defaultTimezone: DEFAULT_TZ,
  });
});
