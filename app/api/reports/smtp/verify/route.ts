// Admin: connect + authenticate to the SMTP server now (no email sent).
import { handler, ok } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { smtpStatus, verifySmtp } from "@/lib/mailer";
import { reportAdmin } from "@/lib/reports/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req) => {
  const { orgId } = await reportAdmin(req, true);
  await rateLimit(`smtp-verify:${orgId}`, 10, 600);
  const r = await verifySmtp();
  return ok({ ...r, status: smtpStatus() });
});
