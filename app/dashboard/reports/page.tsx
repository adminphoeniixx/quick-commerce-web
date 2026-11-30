"use client";
// Reports & exports. The quick exports and the import link are unchanged; below them, admin-only
// (report:manage) report generation, schedules, email history, background tasks and SMTP status.
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Download, FileSpreadsheet, Loader2, RefreshCw, UploadCloud } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { apiDelete, apiGet, apiPatch, apiPost, apiPut, ApiError } from "@/lib/client/api";

type Tab = "reports" | "schedules" | "emails" | "tasks" | "smtp" | "settings";
interface Defaults { to: string[]; cc: string[]; bcc: string[] }
interface Catalog { reports: { type: string; title: string; description: string; category: string }[]; unavailable: { type: string; title: string; reason: string }[]; defaultTimezone: string }
interface Run { id: string; type: string; title: string; from: string; to: string; timezone: string; format: string; status: string; fileName: string | null; fileSize: number | null; rowCount: number | null; partial: boolean; errorMessage: string | null; createdAt: string; completedAt: string | null; expiresAt: string | null; scheduleId: string | null }
interface Email { id: string; report: string | null; to: string[]; cc: string[]; bcc: string[]; subject: string; status: string; attempts: number; maxAttempts: number; messageId: string | null; smtpResponse: string | null; failureReason: string | null; sentAt: string | null; createdAt: string; attachmentSize: number | null }
interface Task { id: string; name: string; status: string; attempts: number; maxAttempts: number; errorCode: string | null; errorMessage: string | null; durationMs: number | null; createdAt: string; startedAt: string | null; finishedAt: string | null }
interface Schedule { id: string; type: string; name: string; scheduleType: string; cron: string; timezone: string; format: string; enabled: boolean; to: string[]; cc: string[]; bcc: string[]; nextRunAt: string | null; lastRunAt: string | null; lastStatus: string | null; startAt: string | null; endAt: string | null }
interface Smtp { configured: boolean; host: string | null; port: number | null; mode: string | null; user: string | null; from: string | null; fromName: string | null; dryRun: boolean; lastOkAt: string | null; lastError: string | null; lastErrorAt: string | null; lastCheckedAt: string | null }

const card = { borderColor: "var(--border)", background: "var(--surface)" };
const field = "rounded-[9px] border px-3 py-2 text-[13px]";
const fs = { borderColor: "var(--border)", background: "var(--surface)" };
const when = (s: string | null) => (s ? new Date(s).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—");
const kb = (n: number | null) => (n == null ? "—" : n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
const yesterday = () => { const d = new Date(Date.now() + 5.5 * 3600e3 - 86400e3); return d.toISOString().slice(0, 10); };
const TONE: Record<string, string> = { completed: "var(--good-ink)", sent: "var(--good-ink)", failed: "var(--crit)", permanently_failed: "var(--crit)", retrying: "var(--warn)", running: "var(--accent)", generating: "var(--accent)", sending: "var(--accent)", cancelled: "var(--muted)", expired: "var(--muted)" };
const Badge = ({ s }: { s: string }) => <span className="rounded-md border px-2 py-0.5 text-[11px] font-semibold" style={{ borderColor: "var(--border)", color: TONE[s] ?? undefined }}>{s.replace("_", " ")}</span>;

function Table({ head, children }: { head: string[]; children: React.ReactNode }) {
  return (
    <div className="overflow-x-auto rounded-card border" style={card}>
      <table className="w-full min-w-[820px] text-[13px]">
        <thead><tr style={{ color: "var(--muted)" }}>{head.map((h) => <th key={h} className="whitespace-nowrap px-3 py-2.5 text-left text-[12px] font-medium">{h}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
const Td = ({ children, muted }: { children: React.ReactNode; muted?: boolean }) => <td className="border-t px-3 py-2.5 align-top" style={{ borderColor: "var(--border)", color: muted ? "var(--muted)" : undefined }}>{children}</td>;
const Btn = ({ onClick, children, disabled }: { onClick: () => void; children: React.ReactNode; disabled?: boolean }) => <button disabled={disabled} onClick={onClick} className="rounded-md border px-2 py-1 text-[12px] font-semibold disabled:opacity-50" style={{ borderColor: "var(--border)" }}>{children}</button>;

function useLoad<T>(path: string, version: number) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { apiGet<T>(path).then((d) => { setData(d); setError(""); }).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load")); }, [path, version]);
  return { data, error };
}

function ReportsTab({ catalog, version, bump, note }: { catalog: Catalog; version: number; bump: () => void; note: (ok: boolean, t: string) => void }) {
  const [type, setType] = useState(catalog.reports[0]?.type ?? "");
  const [from, setFrom] = useState(yesterday()), [to, setTo] = useState(yesterday());
  const [format, setFormat] = useState("PDF"), [emailTo, setEmailTo] = useState("");
  const [busy, setBusy] = useState(false);
  const { data: defaults } = useLoad<Defaults>(`/api/reports/settings?_t=${version}`, version); // follows edits in the Settings tab
  const defaultCount = defaults ? defaults.to.length + defaults.cc.length + defaults.bcc.length : 0;
  const [useDefaults, setUseDefaults] = useState(true);
  const { data, error } = useLoad<{ runs: Run[] }>(`/api/reports/runs?_t=${version}`, version);
  async function generate() {
    setBusy(true);
    try {
      await apiPost("/api/reports/runs", { type, from, to, format, timezone: catalog.defaultTimezone, ...(emailTo.trim() ? { email: { to: emailTo } } : {}), emailDefaults: useDefaults && defaultCount > 0 });
      note(true, "Report queued. It is built in the background; this list refreshes on its own.");
      bump();
    } catch (e) { note(false, e instanceof ApiError ? e.message : "Could not queue the report"); } finally { setBusy(false); }
  }
  async function download(r: Run) {
    try { const l = await apiPost<{ url: string }>(`/api/reports/runs/${r.id}/link`); window.location.assign(l.url); } catch (e) { note(false, e instanceof ApiError ? e.message : "Could not create the download link"); }
  }
  async function act(path: string, ok: string, body?: unknown) {
    try { await apiPost(path, body); note(true, ok); bump(); } catch (e) { note(false, e instanceof ApiError ? e.message : "Failed"); }
  }
  const def = catalog.reports.find((r) => r.type === type);
  return (
    <div className="space-y-4">
      <div className="rounded-card border p-4" style={card}>
        <p className="mb-3 text-[14px] font-semibold">Generate a report</p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-[12px]">Report<br /><select className={field} style={fs} value={type} onChange={(e) => setType(e.target.value)}>{catalog.reports.map((r) => <option key={r.type} value={r.type}>{r.title}</option>)}</select></label>
          <label className="text-[12px]">From<br /><input type="date" aria-label="Report from" className={field} style={fs} value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></label>
          <label className="text-[12px]">To<br /><input type="date" aria-label="Report to" className={field} style={fs} value={to} min={from} onChange={(e) => setTo(e.target.value)} /></label>
          <label className="text-[12px]">Format<br /><select className={field} style={fs} value={format} onChange={(e) => setFormat(e.target.value)}>{["PDF", "XLSX", "CSV"].map((f) => <option key={f}>{f}</option>)}</select></label>
          <label className="min-w-[240px] flex-1 text-[12px]">Email to (optional, comma separated)<br /><input className={field + " w-full"} style={fs} value={emailTo} onChange={(e) => setEmailTo(e.target.value)} placeholder="ops@example.com" /></label>
          <button disabled={busy || !type} onClick={generate} className="inline-flex items-center gap-1.5 rounded-[9px] px-4 py-2 text-[13px] font-semibold disabled:opacity-50" style={{ background: "var(--accent)", color: "var(--plane)" }}>{busy && <Loader2 size={14} className="animate-spin" />}Generate</button>
        </div>
        <label className="mt-2 flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={useDefaults && defaultCount > 0} disabled={!defaultCount} onChange={(e) => setUseDefaults(e.target.checked)} />
          {defaultCount ? `Email it to the ${defaultCount} default recipients (Settings tab)` : "No default recipients yet: add them in the Settings tab"}</label>
        {def && <p className="mt-2 text-[12px]" style={{ color: "var(--muted)" }}>{def.description} Timezone: {catalog.defaultTimezone}.</p>}
        {!!catalog.unavailable.length && <p className="mt-1 text-[11px]" style={{ color: "var(--muted)" }}>Not available (no data in QCP): {catalog.unavailable.map((u) => `${u.title} – ${u.reason}`).join(" · ")}</p>}
      </div>
      {error && <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>}
      {data && (data.runs.length ? (
        <Table head={["Report", "Period", "Format", "Status", "Rows / size", "Created", "Expires", ""]}>
          {data.runs.map((r) => (
            <tr key={r.id}>
              <Td><div className="font-medium">{r.title}</div>{r.scheduleId && <div className="text-[11px]" style={{ color: "var(--muted)" }}>scheduled</div>}{r.partial && <div className="text-[11px]" style={{ color: "var(--warn)" }}>partial data</div>}</Td>
              <Td>{r.from === r.to ? r.from : `${r.from} → ${r.to}`}</Td>
              <Td>{r.format}</Td>
              <Td><Badge s={r.status} />{r.errorMessage && <div className="mt-1 max-w-[260px] text-[11px]" style={{ color: "var(--crit)" }}>{r.errorMessage}</div>}</Td>
              <Td muted>{r.rowCount ?? "—"} · {kb(r.fileSize)}</Td>
              <Td muted>{when(r.createdAt)}</Td>
              <Td muted>{when(r.expiresAt)}</Td>
              <Td><div className="flex gap-1.5">
                {r.status === "completed" && <Btn onClick={() => download(r)}>Download</Btn>}
                {r.status === "completed" && <Btn onClick={() => { const to = prompt("Email this report to (comma separated):"); if (to) act(`/api/reports/runs/${r.id}/email`, "Email queued.", { to }); }}>Email</Btn>}
                {r.status === "failed" && <Btn onClick={() => act(`/api/reports/runs/${r.id}/retry`, "Report queued again.")}>Retry</Btn>}
              </div></Td>
            </tr>))}
        </Table>
      ) : <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>No reports yet.</p>)}
    </div>
  );
}

const EMPTY_SCHEDULE = { type: "", scheduleType: "daily", time: "08:00", cron: "", timezone: "", format: "PDF", to: "", cc: "", bcc: "", enabled: true, endAt: "" };

function SchedulesTab({ catalog, version, bump, note }: { catalog: Catalog; version: number; bump: () => void; note: (ok: boolean, t: string) => void }) {
  const { data, error } = useLoad<{ schedules: Schedule[] }>(`/api/reports/schedules?_t=${version}`, version);
  const [form, setForm] = useState({ ...EMPTY_SCHEDULE, type: catalog.reports[0]?.type ?? "", timezone: catalog.defaultTimezone });
  const [editing, setEditing] = useState<string | null>(null);
  const set = (k: keyof typeof form, v: string | boolean) => setForm((f) => ({ ...f, [k]: v }));
  async function save() {
    const body = { type: form.type, scheduleType: form.scheduleType, time: form.time, cron: form.scheduleType === "custom" ? form.cron : null, timezone: form.timezone, format: form.format, enabled: form.enabled, to: form.to, cc: form.cc, bcc: form.bcc, endAt: form.endAt ? new Date(`${form.endAt}T23:59:59`).toISOString() : null };
    try {
      if (editing) await apiPut(`/api/reports/schedules/${editing}`, body); else await apiPost("/api/reports/schedules", body);
      note(true, editing ? "Schedule updated." : "Schedule created."); setEditing(null); setForm({ ...EMPTY_SCHEDULE, type: catalog.reports[0]?.type ?? "", timezone: catalog.defaultTimezone }); bump();
    } catch (e) { note(false, e instanceof ApiError ? e.message : "Could not save the schedule"); }
  }
  function edit(s: Schedule) {
    const [mi, h] = s.cron.split(" ");
    setEditing(s.id);
    setForm({ type: s.type, scheduleType: s.scheduleType, time: s.scheduleType === "custom" ? "08:00" : `${h.padStart(2, "0")}:${mi.padStart(2, "0")}`, cron: s.scheduleType === "custom" ? s.cron : "", timezone: s.timezone, format: s.format, to: s.to.join(", "), cc: s.cc.join(", "), bcc: s.bcc.join(", "), enabled: s.enabled, endAt: s.endAt ? s.endAt.slice(0, 10) : "" });
  }
  async function toggle(s: Schedule) { try { await apiPatch(`/api/reports/schedules/${s.id}`, { enabled: !s.enabled }); bump(); } catch (e) { note(false, e instanceof ApiError ? e.message : "Failed"); } }
  async function remove(s: Schedule) { if (!confirm(`Delete the "${s.name}" schedule? Past reports stay in history.`)) return; try { await apiDelete(`/api/reports/schedules/${s.id}`); note(true, "Schedule deleted."); bump(); } catch (e) { note(false, e instanceof ApiError ? e.message : "Failed"); } }
  return (
    <div className="space-y-4">
      <div className="rounded-card border p-4" style={card}>
        <p className="mb-3 text-[14px] font-semibold">{editing ? "Edit schedule" : "New schedule"}</p>
        <div className="grid gap-2 md:grid-cols-4">
          <label className="text-[12px]">Report<br /><select className={field + " w-full"} style={fs} value={form.type} onChange={(e) => set("type", e.target.value)}>{catalog.reports.map((r) => <option key={r.type} value={r.type}>{r.title}</option>)}</select></label>
          <label className="text-[12px]">Repeats<br /><select className={field + " w-full"} style={fs} value={form.scheduleType} onChange={(e) => set("scheduleType", e.target.value)}><option value="daily">Daily (reports yesterday)</option><option value="weekly">Weekly, Monday (last week)</option><option value="monthly">Monthly, 1st (last month)</option><option value="custom">Custom cron</option></select></label>
          {form.scheduleType === "custom"
            ? <label className="text-[12px]">Cron (min hour day month weekday)<br /><input className={field + " w-full"} style={fs} value={form.cron} onChange={(e) => set("cron", e.target.value)} placeholder="0 9 * * 1-5" /></label>
            : <label className="text-[12px]">Time<br /><input type="time" className={field + " w-full"} style={fs} value={form.time} onChange={(e) => set("time", e.target.value)} /></label>}
          <label className="text-[12px]">Timezone<br /><input className={field + " w-full"} style={fs} value={form.timezone} onChange={(e) => set("timezone", e.target.value)} /></label>
          <label className="text-[12px]">To<br /><input className={field + " w-full"} style={fs} value={form.to} onChange={(e) => set("to", e.target.value)} placeholder="a@x.com, b@x.com" /></label>
          <label className="text-[12px]">CC<br /><input className={field + " w-full"} style={fs} value={form.cc} onChange={(e) => set("cc", e.target.value)} /></label>
          <label className="text-[12px]">BCC<br /><input className={field + " w-full"} style={fs} value={form.bcc} onChange={(e) => set("bcc", e.target.value)} /></label>
          <div className="flex gap-2">
            <label className="text-[12px]">Format<br /><select className={field} style={fs} value={form.format} onChange={(e) => set("format", e.target.value)}>{["PDF", "XLSX", "CSV"].map((f) => <option key={f}>{f}</option>)}</select></label>
            <label className="text-[12px]">Ends (optional)<br /><input type="date" className={field} style={fs} value={form.endAt} onChange={(e) => set("endAt", e.target.value)} /></label>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3">
          <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} /> Enabled</label>
          <button onClick={save} className="rounded-[9px] px-4 py-2 text-[13px] font-semibold" style={{ background: "var(--accent)", color: "var(--plane)" }}>{editing ? "Save changes" : "Create schedule"}</button>
          {editing && <Btn onClick={() => { setEditing(null); setForm({ ...EMPTY_SCHEDULE, type: catalog.reports[0]?.type ?? "", timezone: catalog.defaultTimezone }); }}>Cancel</Btn>}
        </div>
        <p className="mt-2 text-[11px]" style={{ color: "var(--muted)" }}>Default recipients from the Settings tab always get it too; To can stay empty. Each run reports the last full period and emails the file. A period is never reported twice; if the worker was down, the next check runs the latest missed period once.</p>
      </div>
      {error && <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>}
      {data && (data.schedules.length ? (
        <Table head={["Report", "Timing", "Recipients", "Format", "Next run", "Last run", "Status", ""]}>
          {data.schedules.map((s) => (
            <tr key={s.id}>
              <Td><div className="font-medium">{s.name}</div></Td>
              <Td><div>{s.scheduleType}</div><div className="text-[11px]" style={{ color: "var(--muted)" }}>{s.cron} · {s.timezone}</div></Td>
              <Td muted>{s.to.join(", ")}{s.cc.length ? ` · cc ${s.cc.length}` : ""}{s.bcc.length ? ` · bcc ${s.bcc.length}` : ""}</Td>
              <Td>{s.format}</Td>
              <Td muted>{s.enabled ? when(s.nextRunAt) : "disabled"}</Td>
              <Td muted>{when(s.lastRunAt)}{s.lastStatus && <div className="text-[11px]">{s.lastStatus}</div>}</Td>
              <Td><Badge s={s.enabled ? "enabled" : "disabled"} /></Td>
              <Td><div className="flex gap-1.5"><Btn onClick={() => edit(s)}>Edit</Btn><Btn onClick={() => toggle(s)}>{s.enabled ? "Disable" : "Enable"}</Btn><Btn onClick={() => remove(s)}>Delete</Btn></div></Td>
            </tr>))}
        </Table>
      ) : <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>No schedules yet.</p>)}
    </div>
  );
}

function EmailsTab({ version, bump, note }: { version: number; bump: () => void; note: (ok: boolean, t: string) => void }) {
  const { data, error } = useLoad<{ emails: Email[] }>(`/api/reports/emails?_t=${version}`, version);
  async function retry(e: Email) { try { await apiPost(`/api/reports/emails/${e.id}/retry`); note(true, "Email queued again."); bump(); } catch (x) { note(false, x instanceof ApiError ? x.message : "Failed"); } }
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  return data.emails.length ? (
    <>
      <Table head={["Subject", "Recipients", "Status", "Attempts", "SMTP", "Sent / failed", ""]}>
        {data.emails.map((e) => (
          <tr key={e.id}>
            <Td><div className="font-medium">{e.subject}</div><div className="text-[11px]" style={{ color: "var(--muted)" }}>{e.report ?? ""} · {kb(e.attachmentSize)}</div></Td>
            <Td muted>{e.to.join(", ")}{e.cc.length ? ` · cc ${e.cc.join(", ")}` : ""}{e.bcc.length ? ` · bcc ${e.bcc.length}` : ""}</Td>
            <Td><Badge s={e.status} />{e.failureReason && <div className="mt-1 max-w-[240px] text-[11px]" style={{ color: "var(--crit)" }}>{e.failureReason}</div>}</Td>
            <Td muted>{e.attempts}/{e.maxAttempts}</Td>
            <Td muted><div className="max-w-[220px] break-all text-[11px]">{e.messageId ?? ""}{e.smtpResponse ? ` · ${e.smtpResponse}` : ""}</div></Td>
            <Td muted>{when(e.sentAt ?? null)}</Td>
            <Td>{["failed", "permanently_failed", "retrying"].includes(e.status) && <Btn onClick={() => retry(e)}>Retry</Btn>}</Td>
          </tr>))}
      </Table>
      <p className="text-[11px]" style={{ color: "var(--muted)" }}>&ldquo;sent&rdquo; means the SMTP server accepted the email (message ID). It does not prove it reached the inbox.</p>
    </>
  ) : <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>No report emails yet.</p>;
}

function TasksTab({ version, bump, note }: { version: number; bump: () => void; note: (ok: boolean, t: string) => void }) {
  const { data, error } = useLoad<{ tasks: Task[]; counts: Record<string, number> }>(`/api/reports/tasks?_t=${version}`, version);
  async function act(t: Task, what: "retry" | "cancel") { try { await apiPost(`/api/reports/tasks/${t.id}/${what}`); note(true, what === "retry" ? "Task queued again." : "Task cancelled."); bump(); } catch (x) { note(false, x instanceof ApiError ? x.message : "Failed"); } }
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">{["running", "queued", "retrying", "completed", "permanently_failed", "cancelled"].map((s) => <span key={s} className="rounded-full border px-3 py-1 text-[12px]" style={{ borderColor: "var(--border)" }}>{s.replace("_", " ")}: <b>{data.counts[s] ?? 0}</b></span>)}</div>
      {data.tasks.length ? (
        <Table head={["Task", "Status", "Attempts", "Duration", "Error", "Created", ""]}>
          {data.tasks.map((t) => (
            <tr key={t.id}>
              <Td><span className="font-medium">{t.name}</span> <span className="text-[11px]" style={{ color: "var(--muted)" }}>#{t.id}</span></Td>
              <Td><Badge s={t.status} /></Td>
              <Td muted>{t.attempts}/{t.maxAttempts}</Td>
              <Td muted>{t.durationMs == null ? "—" : `${(t.durationMs / 1000).toFixed(1)}s`}</Td>
              <Td><div className="max-w-[280px] text-[11px]" style={{ color: "var(--crit)" }}>{t.errorCode ? `${t.errorCode}: ${t.errorMessage ?? ""}` : ""}</div></Td>
              <Td muted>{when(t.createdAt)}</Td>
              <Td><div className="flex gap-1.5">
                {["permanently_failed", "failed", "cancelled"].includes(t.status) && <Btn onClick={() => act(t, "retry")}>Retry</Btn>}
                {["queued", "retrying", "pending"].includes(t.status) && <Btn onClick={() => act(t, "cancel")}>Cancel</Btn>}
              </div></Td>
            </tr>))}
        </Table>
      ) : <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>No background tasks yet.</p>}
    </div>
  );
}

function SmtpTab({ version, bump, note }: { version: number; bump: () => void; note: (ok: boolean, t: string) => void }) {
  const { data, error } = useLoad<Smtp>(`/api/reports/smtp?_t=${version}`, version);
  const [to, setTo] = useState(""), [busy, setBusy] = useState(false);
  async function verify() { setBusy(true); try { const r = await apiPost<{ ok: boolean; message?: string }>("/api/reports/smtp/verify"); note(r.ok, r.ok ? "SMTP connection and login OK." : `SMTP check failed: ${r.message}`); bump(); } catch (e) { note(false, e instanceof ApiError ? e.message : "Failed"); } finally { setBusy(false); } }
  async function test() { setBusy(true); try { const r = await apiPost<{ sent: boolean; dryRun: boolean; messageId: string }>("/api/reports/smtp/test", to.trim() ? { to } : {}); note(true, r.dryRun ? "Dry-run: nothing was sent (REPORT_EMAIL_DRY_RUN=true)." : `Test email accepted by the SMTP server (message ID ${r.messageId}).`); bump(); } catch (e) { note(false, e instanceof ApiError ? e.message : "Failed"); } finally { setBusy(false); } }
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  const rows: [string, React.ReactNode][] = [
    ["Configured", data.configured ? "Yes" : <span style={{ color: "var(--crit)" }}>No: set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD, SMTP_FROM</span>],
    ["Host", data.host ?? "—"], ["Port", data.port ?? "—"], ["Encryption", data.mode ?? "—"], ["User", data.user ?? "—"],
    ["Sender", data.from ? `${data.fromName ? `${data.fromName} ` : ""}<${data.from}>` : "—"], ["Dry-run mode", data.dryRun ? "On (no email is sent)" : "Off"],
    ["Last successful check", when(data.lastOkAt)], ["Last error", data.lastError ? <span style={{ color: "var(--crit)" }}>{data.lastError} ({when(data.lastErrorAt)})</span> : "—"],
  ];
  return (
    <div className="max-w-2xl space-y-3">
      <div className="rounded-card border" style={card}>{rows.map(([k, v]) => <div key={k} className="flex gap-4 border-b px-4 py-2.5 text-[13px] last:border-b-0" style={{ borderColor: "var(--border)" }}><span className="w-44 shrink-0" style={{ color: "var(--muted)" }}>{k}</span><span>{v}</span></div>)}</div>
      <div className="flex flex-wrap items-center gap-2">
        <button disabled={busy} onClick={verify} className="inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-2 text-[13px] font-semibold disabled:opacity-50" style={fs}>{busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}Check connection</button>
        <input className={field + " min-w-[280px]"} style={fs} value={to} onChange={(e) => setTo(e.target.value)} placeholder="Blank = default recipients" aria-label="Test email address" />
        <button disabled={busy} onClick={test} className="rounded-[9px] px-3 py-2 text-[13px] font-semibold disabled:opacity-50" style={{ background: "var(--accent)", color: "var(--plane)" }}>Send test email</button>
      </div>
      <p className="text-[11px]" style={{ color: "var(--muted)" }}>The SMTP password is set on the server (environment) and is never shown here.</p>
    </div>
  );
}

function SettingsTab({ version, bump, note }: { version: number; bump: () => void; note: (ok: boolean, t: string) => void }) {
  const { data, error } = useLoad<Defaults>(`/api/reports/settings?_t=${version}`, version);
  const [form, setForm] = useState<{ to: string; cc: string; bcc: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const f = form ?? (data ? { to: data.to.join("\n"), cc: data.cc.join("\n"), bcc: data.bcc.join("\n") } : null);
  async function save() {
    if (!f) return;
    setBusy(true);
    try { await apiPut("/api/reports/settings", f); note(true, "Default recipients saved. Every report email now goes to them too."); setForm(null); bump(); }
    catch (e) { note(false, e instanceof ApiError ? e.message : "Could not save"); } finally { setBusy(false); }
  }
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!f) return <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  const box = (k: "to" | "cc" | "bcc", label: string) => (
    <label className="text-[12px]">{label}<br />
      <textarea rows={4} aria-label={`Default ${label} recipients`} className={field + " w-full font-mono text-[12px]"} style={fs} value={f[k]} onChange={(e) => setForm({ ...f, [k]: e.target.value })} placeholder={"Name <name@example.com>\nother@example.com"} />
    </label>
  );
  return (
    <div className="max-w-3xl space-y-3">
      <div className="rounded-card border p-4" style={card}>
        <p className="mb-1 text-[14px] font-semibold">Default report recipients</p>
        <p className="mb-3 text-[12px]" style={{ color: "var(--muted)" }}>Every report email (scheduled, &ldquo;Generate&rdquo; with email, &ldquo;Email&rdquo; button) also goes to these people. One address per line, or comma separated. &ldquo;Name &lt;email&gt;&rdquo; works. Each person gets one copy.</p>
        <div className="grid gap-3 md:grid-cols-3">{box("to", "To")}{box("cc", "CC")}{box("bcc", "BCC")}</div>
        <div className="mt-3 flex gap-2">
          <button disabled={busy} onClick={save} className="inline-flex items-center gap-1.5 rounded-[9px] px-4 py-2 text-[13px] font-semibold disabled:opacity-50" style={{ background: "var(--accent)", color: "var(--plane)" }}>{busy && <Loader2 size={14} className="animate-spin" />}Save</button>
          {form && <Btn onClick={() => setForm(null)}>Discard changes</Btn>}
        </div>
      </div>
    </div>
  );
}

function ReportAdmin() {
  const [tab, setTab] = useState<Tab>("reports");
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const note = useCallback((ok: boolean, text: string) => setMsg({ ok, text }), []);
  const { data: catalog, error } = useLoad<Catalog>("/api/reports/catalog", 0);
  // Background work: refresh the open tab every 10s so statuses move on their own.
  useEffect(() => { const t = setInterval(bump, 10_000); return () => clearInterval(t); }, [bump]);
  const tabs = useMemo(() => [["reports", "Reports"], ["schedules", "Schedules"], ["emails", "Emails"], ["tasks", "Tasks"], ["smtp", "SMTP"], ["settings", "Settings"]] as [Tab, string][], []);
  if (error) return <p className="mt-6 text-[13px]" style={{ color: "var(--muted)" }}>{/permission/i.test(error) ? "Report scheduling and email are available to organization owners and admins." : error}</p>;
  if (!catalog) return <p className="py-8 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  return (
    <div className="mt-8 space-y-4">
      <div className="flex flex-wrap gap-1 border-b" style={{ borderColor: "var(--border)" }}>
        {tabs.map(([k, l]) => <button key={k} onClick={() => { setTab(k); setMsg(null); }} className="-mb-px border-b-2 px-3 py-2 text-[13px] font-semibold" style={{ borderColor: tab === k ? "var(--accent)" : "transparent", color: tab === k ? undefined : "var(--muted)" }}>{l}</button>)}
      </div>
      {msg && <p className="text-[13px]" style={{ color: msg.ok ? "var(--good-ink)" : "var(--crit)" }}>{msg.text}</p>}
      {tab === "reports" && <ReportsTab catalog={catalog} version={version} bump={bump} note={note} />}
      {tab === "schedules" && <SchedulesTab catalog={catalog} version={version} bump={bump} note={note} />}
      {tab === "emails" && <EmailsTab version={version} bump={bump} note={note} />}
      {tab === "tasks" && <TasksTab version={version} bump={bump} note={note} />}
      {tab === "smtp" && <SmtpTab version={version} bump={bump} note={note} />}
      {tab === "settings" && <SettingsTab version={version} bump={bump} note={note} />}
    </div>
  );
}

export default function Reports() {
  return (
    <div>
      <PageHeader title="Reports & exports" subtitle="Exports are generated from your organization’s persisted records and current authorization scope." />
      <div className="grid gap-4 md:grid-cols-2">
        <section className="rounded-xl border p-5" style={{ borderColor: "var(--border)", background: "var(--surface)" }}><FileSpreadsheet /><h2 className="mt-3 font-semibold">Analytics export</h2><p className="mt-1 text-sm" style={{ color: "var(--muted)" }}>Download the current 30-day analytics dataset.</p><div className="mt-4 flex gap-3"><a href="/api/analytics/export?format=csv" className="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold" style={{ background: "var(--accent)", color: "var(--plane)" }}><Download size={15} />CSV</a><a href="/api/analytics/export?format=xlsx" className="inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-semibold" style={{ borderColor: "var(--border)" }}><Download size={15} />Excel</a></div></section>
        <section className="rounded-xl border p-5" style={{ borderColor: "var(--border)", background: "var(--surface)" }}><UploadCloud /><h2 className="mt-3 font-semibold">Import source reports</h2><p className="mt-1 text-sm" style={{ color: "var(--muted)" }}>Upload authorized seller-portal CSV/XLSX reports and track validation results.</p><Link href="/dashboard/imports" className="mt-4 inline-flex rounded-lg px-4 py-2 text-sm font-semibold" style={{ background: "var(--accent)", color: "var(--plane)" }}>Open Import Center</Link></section>
      </div>
      <ReportAdmin />
    </div>
  );
}
