// Admin: send a short test email over SMTP (respects REPORT_EMAIL_DRY_RUN). Without "to" it goes to
// the org's default report recipients (Reports › Settings).
import { z } from "zod";
import { handler, ok, parseBody, BadRequest } from "@/lib/http";
import { rateLimit } from "@/lib/ratelimit";
import { writeAudit } from "@/lib/audit";
import { MailError, sendReportMail, smtpStatus } from "@/lib/mailer";
import { asList, reportAdmin } from "@/lib/reports/api";
import { getReportSettings } from "@/lib/reports/settings";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req) => {
  const { session, orgId } = await reportAdmin(req, true);
  await rateLimit(`smtp-test:${orgId}`, 5, 600);
  const b = await parseBody(req, z.object({ to: z.string().max(2000).optional() }));
  const rec = b.to?.trim() ? { to: asList(b.to), cc: [], bcc: [] } : await getReportSettings(orgId);
  if (!rec.to.length && !rec.cc.length && !rec.bcc.length) throw BadRequest("Enter an address or set default recipients in Reports › Settings");
  const at = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
  try {
    const r = await sendReportMail({ to: rec.to.length ? rec.to : rec.cc, cc: rec.to.length ? rec.cc : [], bcc: rec.bcc, subject: "Quick Commerce Pulse - SMTP test", text: `SMTP works. Sent ${at}.`, html: `<p>SMTP works. Sent ${at}.</p>` });
    await writeAudit({ orgId, userId: session.userId, action: "report.smtp_test_sent", meta: { dryRun: r.dryRun, recipients: rec.to.length + rec.cc.length + rec.bcc.length } });
    return ok({ sent: !r.dryRun, dryRun: r.dryRun, messageId: r.messageId, response: r.response, status: smtpStatus() });
  } catch (e) {
    if (e instanceof MailError) throw BadRequest(`${e.code}: ${e.message}`, { retryable: e.retryable, smtpResponse: e.smtpResponse ?? null });
    throw e;
  }
});
