// Provider-independent email over SMTP (nodemailer). One reusable transporter per process.
//
// sendMail(): account emails (verify, reset, invites, alerts). Unchanged behaviour: without SMTP_HOST
//   it logs a safe line in development so flows can be completed locally.
// sendReportMail(): report emails. Strict: missing/invalid SMTP config is an error (never a fake
//   success) unless REPORT_EMAIL_DRY_RUN=true. Errors carry a code and a retryable flag.
//
// "sent" here means the SMTP server ACCEPTED the message (it returns a messageId). That is not a
// delivery guarantee: the receiving server can still bounce or filter it later.
import nodemailer, { type Transporter } from "nodemailer";
import { logger } from "@/lib/logger";

const appUrl = process.env.APP_URL ?? "http://localhost:3000";
let transporter: Transporter | null = null;
let transporterKey = "";

export interface SmtpConfig {
  host: string; port: number; secure: boolean; requireTls: boolean; user: string; from: string; fromName: string; replyTo: string;
  connectionTimeout: number; greetingTimeout: number; socketTimeout: number;
}

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) ? Number(v) : d);

/** SMTP settings from the environment. SMTP_SECURE=true = TLS from the start (port 465); else STARTTLS (587). */
export function smtpConfig(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const host = env.SMTP_HOST?.trim();
  if (!host) return null;
  const port = num(env.SMTP_PORT, 587);
  return {
    host, port,
    secure: env.SMTP_SECURE != null && env.SMTP_SECURE !== "" ? env.SMTP_SECURE === "true" : port === 465,
    requireTls: env.SMTP_REQUIRE_TLS !== "false", // only a local test server should turn this off
    user: env.SMTP_USER?.trim() ?? "",
    from: (env.SMTP_FROM ?? env.MAIL_FROM ?? "").trim(),
    fromName: env.SMTP_FROM_NAME?.trim() ?? "",
    replyTo: env.SMTP_REPLY_TO?.trim() ?? "",
    connectionTimeout: num(env.SMTP_CONNECTION_TIMEOUT_MS, 10_000),
    greetingTimeout: num(env.SMTP_GREETING_TIMEOUT_MS, 10_000),
    socketTimeout: num(env.SMTP_SOCKET_TIMEOUT_MS, 30_000),
  };
}

/** nodemailer options for a config (exported for tests; the password is read from env only here). */
export function transportOptions(c: SmtpConfig, password = process.env.SMTP_PASSWORD) {
  return {
    host: c.host, port: c.port, secure: c.secure,
    requireTLS: !c.secure && c.requireTls, // port 587: insist on STARTTLS instead of silently sending in clear text
    auth: c.user ? { user: c.user, pass: password ?? "" } : undefined,
    connectionTimeout: c.connectionTimeout, greetingTimeout: c.greetingTimeout, socketTimeout: c.socketTimeout,
  };
}

function getTransport(): Transporter | null {
  const c = smtpConfig();
  if (!c) return null;
  const key = `${c.host}:${c.port}:${c.secure}:${c.user}`;
  if (!transporter || key !== transporterKey) {
    transporter = nodemailer.createTransport(transportOptions(c));
    transporterKey = key;
  }
  return transporter;
}

/** Test hook: use a custom transporter (e.g. nodemailer stream/JSON transport). */
export function setTransportForTests(t: Transporter | null) { transporter = t; transporterKey = t ? `${smtpConfig()?.host}:${smtpConfig()?.port}:${smtpConfig()?.secure}:${smtpConfig()?.user}` : ""; }

const fromHeader = (c: SmtpConfig) => (c.fromName ? { name: c.fromName, address: c.from } : c.from);

export async function sendMail(to: string, subject: string, body: string): Promise<void> {
  const t = getTransport();
  if (!t) {
    console.log(`[mail:dev] to=${to} subject="${subject}"\n${body}`);
    return;
  }
  const c = smtpConfig()!;
  await t.sendMail({ from: c.from ? fromHeader(c) : "no-reply@example.com", to, subject, text: body, ...(c.replyTo ? { replyTo: c.replyTo } : {}) });
}

export function verifyEmailLink(token: string): string {
  return `${appUrl}/verify-email?token=${encodeURIComponent(token)}`;
}
export function resetPasswordLink(token: string): string {
  return `${appUrl}/reset-password?token=${encodeURIComponent(token)}`;
}

// ── report email ─────────────────────────────────────────────────────────────────────────────

export class MailError extends Error {
  constructor(public code: string, message: string, public retryable: boolean, public smtpResponse?: string) { super(message); }
}

/** Sorts a nodemailer/SMTP failure into retryable (try again later) or permanent (fix config/recipient). */
export function classifySmtpError(e: unknown): MailError {
  if (e instanceof MailError) return e;
  const err = e as { code?: string; responseCode?: number; response?: string; command?: string; message?: string };
  const response = sanitizeSmtpResponse(err?.response ?? err?.message ?? "");
  const code = err?.code ?? "";
  const rc = Number(err?.responseCode ?? 0);
  if (code === "EAUTH" || rc === 535 || rc === 534 || rc === 530) return new MailError("smtp_auth_failed", "SMTP login failed: check SMTP_USER / SMTP_PASSWORD", false, response);
  if (code === "EENVELOPE" || (rc >= 550 && rc <= 553) || rc === 501) return new MailError("recipient_rejected", "The SMTP server rejected a recipient or sender address", false, response);
  if (code === "ENOTFOUND" && !/temporary|EAI_AGAIN/i.test(err?.message ?? "")) return new MailError("smtp_host_invalid", "SMTP host not found: check SMTP_HOST", false, response);
  if (code === "EDNS" || /EAI_AGAIN/.test(err?.message ?? "")) return new MailError("smtp_dns_temporary", "Temporary DNS failure reaching the SMTP server", true, response);
  if (code === "ETIMEDOUT" || code === "ECONNECTION" || code === "ECONNRESET" || code === "ESOCKET" || code === "ECONNREFUSED" || /timeout/i.test(err?.message ?? ""))
    return new MailError("smtp_network", "Could not reach the SMTP server (network/timeout)", true, response);
  if (rc === 421 || rc === 450 || rc === 451 || rc === 452 || (rc >= 400 && rc < 500)) return new MailError("smtp_temporary", "The SMTP server temporarily refused the message", true, response);
  if (rc >= 500) return new MailError("smtp_rejected", "The SMTP server permanently refused the message", false, response);
  if (code === "EMESSAGE") return new MailError("invalid_message", "The email or its attachment is invalid", false, response);
  return new MailError("smtp_unknown", "Sending failed", true, response);
}

/** Strips anything that looks like credentials or base64 blobs; keeps the first 300 chars. */
export function sanitizeSmtpResponse(s: string) {
  return String(s).replace(/(AUTH\s+\w+\s+)\S+/gi, "$1***").replace(/[A-Za-z0-9+/]{40,}={0,2}/g, "[…]").replace(/[\r\n]+/g, " ").slice(0, 300);
}

const EMAIL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** "Nitin Saini <a@b.com>" → { name: "Nitin Saini", address: "a@b.com" }; a bare address has no name. */
export function parseAddress(raw: string): { name: string; address: string } | null {
  const s = raw.trim();
  if (!s || s.length > 320 || /[\r\n]/.test(s)) return null;
  const m = /^(?:"?([^"<>]*?)"?\s*)?<([^<>\s]+)>$/.exec(s);
  const address = (m ? m[2] : s).trim(), name = (m?.[1] ?? "").replace(/[",;:\\]/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, 80);
  if (address.length > 254 || /["<>,;]/.test(address) || !EMAIL.test(address)) return null;
  return { name, address };
}

/** "Name <email>" when there is a name, else the bare address (what nodemailer and the UI show). */
export const formatAddress = (a: { name: string; address: string }) => (a.name ? `${a.name} <${a.address}>` : a.address);

/**
 * Validates and de-duplicates addresses (by address, case-insensitive). Accepts "a@b.com" and
 * "Name <a@b.com>"; anything with header-breaking characters is rejected, never passed on.
 */
export function cleanRecipients(list: unknown): { ok: string[]; invalid: string[] } {
  const raw = Array.isArray(list) ? list : typeof list === "string" ? splitAddresses(list) : [];
  const ok: string[] = [], invalid: string[] = [], seen = new Set<string>();
  for (const v of raw) {
    const s = String(v ?? "").trim();
    if (!s) continue;
    const a = parseAddress(s);
    if (!a) { invalid.push(s.replace(/[\r\n]/g, " ").slice(0, 80)); continue; }
    const k = a.address.toLowerCase();
    if (!seen.has(k)) { seen.add(k); ok.push(formatAddress(a)); }
  }
  return { ok, invalid };
}

/** Splits a typed list on commas, semicolons or new lines, but not inside "Name <…>" (a name has no commas we keep). */
export function splitAddresses(text: string) {
  return text.split(/[;\n]|,(?![^<]*>)/).map((x) => x.trim()).filter(Boolean);
}

/** Header-safe single line (subject, file names): no CR/LF, trimmed, bounded. */
export const headerSafe = (s: string, max = 200) => String(s).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);

export interface ReportMail {
  to: string[]; cc?: string[]; bcc?: string[]; subject: string; text: string; html: string;
  attachment?: { filename: string; content: Buffer; contentType: string };
}

export const reportDryRun = () => process.env.REPORT_EMAIL_DRY_RUN === "true";

/** Sends one report email. Returns the SMTP messageId (or a dry-run id). Throws MailError. */
export async function sendReportMail(m: ReportMail): Promise<{ messageId: string; response: string; dryRun: boolean }> {
  const to = cleanRecipients(m.to), cc = cleanRecipients(m.cc ?? []), bcc = cleanRecipients(m.bcc ?? []);
  const invalid = [...to.invalid, ...cc.invalid, ...bcc.invalid];
  if (invalid.length) throw new MailError("invalid_recipient", `Invalid email address: ${invalid.join(", ")}`, false);
  if (!to.ok.length) throw new MailError("no_recipient", "No recipient for this report email", false);
  const subject = headerSafe(m.subject);
  if (reportDryRun()) {
    logger.info("mail.report_dry_run", { to: to.ok.length, cc: cc.ok.length, bcc: bcc.ok.length, subject, attachment: m.attachment?.filename, bytes: m.attachment?.content.length });
    return { messageId: `dry-run-${Date.now()}`, response: "dry run: not sent", dryRun: true };
  }
  const c = smtpConfig();
  if (!c) throw new MailError("smtp_not_configured", "SMTP is not configured: set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and SMTP_FROM", false);
  if (!c.from || !EMAIL.test(c.from)) throw new MailError("smtp_from_invalid", "SMTP_FROM must be a valid sender email address", false);
  const t = getTransport()!;
  try {
    const info = await t.sendMail({
      from: fromHeader(c), to: to.ok, cc: cc.ok.length ? cc.ok : undefined, bcc: bcc.ok.length ? bcc.ok : undefined,
      ...(c.replyTo ? { replyTo: c.replyTo } : {}), subject, text: m.text, html: m.html,
      attachments: m.attachment ? [{ filename: headerSafe(m.attachment.filename, 120), content: m.attachment.content, contentType: m.attachment.contentType }] : undefined,
    });
    if (Array.isArray(info.rejected) && info.rejected.length && !(info.accepted as unknown[])?.length)
      throw new MailError("recipient_rejected", "The SMTP server rejected every recipient", false, sanitizeSmtpResponse(String(info.response ?? "")));
    return { messageId: String(info.messageId ?? ""), response: sanitizeSmtpResponse(String(info.response ?? "")), dryRun: false };
  } catch (e) {
    throw classifySmtpError(e);
  }
}

// ── health ───────────────────────────────────────────────────────────────────────────────────

const health: { lastOkAt: string | null; lastError: string | null; lastErrorAt: string | null; lastCheckedAt: string | null } = { lastOkAt: null, lastError: null, lastErrorAt: null, lastCheckedAt: null };

/** Connects and authenticates (no email sent). Records the result for the admin status panel. */
export async function verifySmtp(): Promise<{ ok: boolean; code?: string; message?: string }> {
  const t = getTransport();
  health.lastCheckedAt = new Date().toISOString();
  if (!t) { health.lastError = "SMTP is not configured"; health.lastErrorAt = health.lastCheckedAt; return { ok: false, code: "smtp_not_configured", message: health.lastError }; }
  try {
    await t.verify();
    health.lastOkAt = health.lastCheckedAt; health.lastError = null;
    return { ok: true };
  } catch (e) {
    const m = classifySmtpError(e);
    health.lastError = `${m.code}: ${m.message}`; health.lastErrorAt = health.lastCheckedAt;
    return { ok: false, code: m.code, message: m.message };
  }
}

/** Safe status for the admin panel: never includes the password. */
export function smtpStatus() {
  const c = smtpConfig();
  return {
    configured: !!c, host: c?.host ?? null, port: c?.port ?? null, secure: c?.secure ?? null, mode: c ? (c.secure ? "TLS (465)" : "STARTTLS") : null,
    user: c?.user ? c.user.replace(/^(.).*(@.*)?$/, (_m, a, b) => `${a}***${b ?? ""}`) : null,
    from: c?.from || null, fromName: c?.fromName || null, dryRun: reportDryRun(), ...health,
  };
}
