import { afterEach, beforeEach, describe, expect, it } from "vitest";
import nodemailer from "nodemailer";
import { classifySmtpError, cleanRecipients, headerSafe, sanitizeSmtpResponse, sendReportMail, setTransportForTests, smtpConfig, smtpStatus, transportOptions } from "./mailer";

const KEYS = ["SMTP_HOST", "SMTP_PORT", "SMTP_SECURE", "SMTP_USER", "SMTP_PASSWORD", "SMTP_FROM", "SMTP_FROM_NAME", "SMTP_REQUIRE_TLS", "REPORT_EMAIL_DRY_RUN", "MAIL_FROM"];
let saved: Record<string, string | undefined>;
beforeEach(() => { saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]])); KEYS.forEach((k) => delete process.env[k]); setTransportForTests(null); });
afterEach(() => { KEYS.forEach((k) => (saved[k] == null ? delete process.env[k] : (process.env[k] = saved[k]))); setTransportForTests(null); });

describe("SMTP config", () => {
  it("is null without SMTP_HOST", () => { expect(smtpConfig({})).toBeNull(); });
  it("587 uses STARTTLS (secure=false, requireTLS) and reads every env var", () => {
    const c = smtpConfig({ SMTP_HOST: "smtp.x.com", SMTP_PORT: "587", SMTP_USER: "u@x.com", SMTP_FROM: "r@x.com", SMTP_FROM_NAME: "QCP", SMTP_SOCKET_TIMEOUT_MS: "1234" })!;
    expect(c).toMatchObject({ host: "smtp.x.com", port: 587, secure: false, user: "u@x.com", from: "r@x.com", fromName: "QCP", socketTimeout: 1234 });
    const o = transportOptions(c, "pw");
    expect(o).toMatchObject({ host: "smtp.x.com", port: 587, secure: false, requireTLS: true, auth: { user: "u@x.com", pass: "pw" }, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 1234 });
  });
  it("465 / SMTP_SECURE=true is TLS from the start", () => {
    expect(smtpConfig({ SMTP_HOST: "h", SMTP_PORT: "465" })!.secure).toBe(true);
    const c = smtpConfig({ SMTP_HOST: "h", SMTP_PORT: "2465", SMTP_SECURE: "true" })!;
    expect(transportOptions(c)).toMatchObject({ secure: true, requireTLS: false });
  });
  it("status never exposes the password", () => {
    process.env.SMTP_HOST = "smtp.x.com"; process.env.SMTP_USER = "reports@x.com"; process.env.SMTP_PASSWORD = "Sup3r-Secret!"; process.env.SMTP_FROM = "r@x.com";
    const s = JSON.stringify(smtpStatus());
    expect(s).not.toContain("Sup3r-Secret!");
    expect(s).not.toContain("reports@x.com");
    expect(s).toContain("smtp.x.com");
  });
});

describe("recipients and headers", () => {
  it("dedupes, validates and blocks header injection", () => {
    const r = cleanRecipients(["A@x.com", "a@X.com", "b@y.in", "bad", "c@z.com\r\nBcc: evil@e.com", "d@e.com>"]);
    expect(r.ok).toEqual(["A@x.com", "b@y.in"]);
    expect(r.invalid).toHaveLength(3);
    expect(cleanRecipients("x@a.com; y@b.com,").ok).toEqual(["x@a.com", "y@b.com"]);
    expect(headerSafe("Daily\r\nBcc: evil@x.com")).toBe("Daily Bcc: evil@x.com");
  });
});

describe("error classification", () => {
  it("auth, bad recipient, bad host are permanent; network, 4xx are retryable", () => {
    expect(classifySmtpError({ code: "EAUTH", responseCode: 535 })).toMatchObject({ code: "smtp_auth_failed", retryable: false });
    expect(classifySmtpError({ code: "EENVELOPE", responseCode: 550 })).toMatchObject({ code: "recipient_rejected", retryable: false });
    expect(classifySmtpError({ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND smtp.bad" })).toMatchObject({ code: "smtp_host_invalid", retryable: false });
    expect(classifySmtpError({ code: "ETIMEDOUT" })).toMatchObject({ retryable: true });
    expect(classifySmtpError({ code: "ECONNECTION", message: "Connection timeout" })).toMatchObject({ code: "smtp_network", retryable: true });
    expect(classifySmtpError({ responseCode: 421, response: "421 try later" })).toMatchObject({ code: "smtp_temporary", retryable: true });
    expect(classifySmtpError({ responseCode: 452 })).toMatchObject({ retryable: true });
    expect(classifySmtpError({ code: "EDNS", message: "queryA EAI_AGAIN" })).toMatchObject({ code: "smtp_dns_temporary", retryable: true });
  });
  it("sanitizes SMTP responses", () => {
    expect(sanitizeSmtpResponse("AUTH PLAIN dXNlcjpwYXNzd29yZGxvbmdsb25nbG9uZ2xvbmc=\r\n535 bad")).toBe("AUTH PLAIN *** 535 bad");
  });
});

describe("sendReportMail", () => {
  it("refuses to fake success when SMTP is not configured", async () => {
    await expect(sendReportMail({ to: ["a@x.com"], subject: "s", text: "t", html: "<p>t</p>" })).rejects.toMatchObject({ code: "smtp_not_configured", retryable: false });
  });
  it("dry-run sends nothing", async () => {
    process.env.REPORT_EMAIL_DRY_RUN = "true";
    let used = false;
    setTransportForTests({ sendMail: async () => { used = true; return {}; } } as never);
    const r = await sendReportMail({ to: ["a@x.com"], subject: "s", text: "t", html: "<p>t</p>" });
    expect(r.dryRun).toBe(true);
    expect(used).toBe(false);
  });
  it("rejects invalid recipients before talking to SMTP", async () => {
    process.env.SMTP_HOST = "h"; process.env.SMTP_FROM = "r@x.com";
    await expect(sendReportMail({ to: ["nope"], subject: "s", text: "t", html: "t" })).rejects.toMatchObject({ code: "invalid_recipient", retryable: false });
  });
  it("sends to deduped to/cc/bcc and returns the messageId", async () => {
    process.env.SMTP_HOST = "h"; process.env.SMTP_FROM = "reports@x.com"; process.env.SMTP_FROM_NAME = "QCP";
    let envelope: { from: string; to: string[] } | null = null;
    const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
    const orig = t.sendMail.bind(t);
    setTransportForTests({ sendMail: async (m: never) => { const info = await orig(m); envelope = info.envelope as never; return info; } } as never);
    const r = await sendReportMail({ to: ["a@x.com", "A@x.com"], cc: ["c@x.com"], bcc: ["b@x.com"], subject: "Daily Sales Report - 27 Nov 2026", text: "plain", html: "<p>html</p>" });
    expect(r.messageId).toMatch(/@/);
    expect(envelope!.from).toBe("reports@x.com");
    expect(envelope!.to.sort()).toEqual(["a@x.com", "b@x.com", "c@x.com"]);
  });
  it("a raw message has both bodies and the attachment", async () => {
    process.env.SMTP_HOST = "h"; process.env.SMTP_FROM = "reports@x.com";
    let message = "";
    const t = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "unix" });
    const orig = t.sendMail.bind(t);
    setTransportForTests({ sendMail: async (m: never) => { const info = await orig(m); message = (info.message as Buffer).toString(); return info; } } as never);
    await sendReportMail({ to: ["a@x.com"], subject: "S", text: "plain body", html: "<p>html body</p>", attachment: { filename: "r.csv", content: Buffer.from("a,b"), contentType: "text/csv" } });
    expect(message).toContain("plain body");
    expect(message).toContain("<p>html body</p>");
    expect(message).toMatch(/filename=r\.csv/);
    expect(message).toMatch(/^From: reports@x\.com$/m);
    expect(message).not.toMatch(/^Bcc:/m);
  });
});

describe("named addresses", () => {
  it("accepts Name <email>, dedupes by address, blocks injection", async () => {
    const { cleanRecipients, parseAddress, splitAddresses } = await import("./mailer");
    expect(parseAddress("Nitinn Saini <techno.roller@gmail.com>")).toEqual({ name: "Nitinn Saini", address: "techno.roller@gmail.com" });
    expect(parseAddress('"Saini, Nitin" <n@x.com>')).toEqual({ name: "Saini Nitin", address: "n@x.com" });
    expect(parseAddress("Evil <a@x.com>\r\nBcc: b@y.com")).toBeNull();
    expect(parseAddress("Evil <a@x.com, b@y.com>")).toBeNull();
    const r = cleanRecipients(splitAddresses("Nitinn Saini <techno.roller@gmail.com>,\nNitinn Saini <nitin@phoeniixx.com>\nRahul Thakur developer2212@gmail.com; TECHNO.roller@gmail.com"));
    expect(r.ok).toEqual(["Nitinn Saini <techno.roller@gmail.com>", "Nitinn Saini <nitin@phoeniixx.com>"]);
    expect(r.invalid).toEqual(["Rahul Thakur developer2212@gmail.com"]); // a name needs <…>
  });
});
