// Admin: SMTP status (configured, host, port, sender, last check). Never the password.
import { handler, ok } from "@/lib/http";
import { smtpStatus } from "@/lib/mailer";
import { reportAdmin } from "@/lib/reports/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => { await reportAdmin(req); return ok(smtpStatus()); });
