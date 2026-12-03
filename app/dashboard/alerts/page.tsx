"use client";
// Alerts: what needs attention (stock, sales, availability, rank, ads, price, delist risk) and the rules
// that decide it. New alerts are emailed in the 9 AM digest to the rule's and the default recipients.
import { useCallback, useEffect, useState } from "react";
import { Check, Loader2, RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { apiGet, apiPost, apiPut, ApiError } from "@/lib/client/api";

interface AlertRow { id: string; type: string | null; rule: string | null; severity: "info" | "warning" | "critical"; title: string; status: string; triggeredAt: string; acknowledgedAt: string | null; emailed: boolean }
interface Rule { id: string; type: string; name: string; description: string; enabled: boolean; config: Record<string, number>; defaults: Record<string, number>; cooldownMinutes: number; recipients: string[]; lastEvaluatedAt: string | null }

const card = { borderColor: "var(--border)", background: "var(--surface)" };
const field = "rounded-[9px] border px-2.5 py-1.5 text-[13px]";
const fs = { borderColor: "var(--border)", background: "var(--surface)" };
const SEV = { critical: "var(--crit)", warning: "var(--warn)", info: "var(--muted)" } as const;
const when = (s: string | null) => (s ? new Date(s).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—");
const LABEL: Record<string, string> = { dropPct: "Drop %", minDailySales: "Min daily sales ₹", coverDays: "Days of cover", minIncrease: "Min increase", positions: "Positions", spikeMultiple: "Spike ×", minSpend: "Min spend ₹", minRoas: "Min ROAS", changePct: "Change %", withinDays: "Within days" };

function AlertsList({ version, bump, note }: { version: number; bump: () => void; note: (ok: boolean, t: string) => void }) {
  const [status, setStatus] = useState("open"), [severity, setSeverity] = useState("");
  const [data, setData] = useState<{ alerts: AlertRow[]; byStatus: Record<string, number>; openBySeverity: Record<string, number> } | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const q = new URLSearchParams({ ...(status === "open" ? {} : status ? { status } : {}), ...(severity ? { severity } : {}), _t: String(version) });
    apiGet<typeof data>(`/api/alerts?${q}`).then((d) => { setData(d); setError(""); }).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load alerts"));
  }, [status, severity, version]);
  const shown = (data?.alerts ?? []).filter((a) => status !== "open" || a.status !== "ACKNOWLEDGED");
  async function ack(a: AlertRow) { try { await apiPost(`/api/alerts/${a.id}/ack`); bump(); } catch (e) { note(false, e instanceof ApiError ? e.message : "Failed"); } }
  async function ackAll() { try { const r = await apiPost<{ acknowledged: number }>("/api/alerts/ack-all"); note(true, `${r.acknowledged} alerts acknowledged.`); bump(); } catch (e) { note(false, e instanceof ApiError ? e.message : "Failed"); } }
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-8 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {(["critical", "warning", "info"] as const).map((s) => <span key={s} className="rounded-full border px-3 py-1 text-[12px]" style={{ borderColor: "var(--border)" }}><b style={{ color: SEV[s] }}>{data.openBySeverity[s] ?? 0}</b> {s}</span>)}
        <span className="mr-auto" />
        <select className={field} style={fs} value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Alert status"><option value="open">Open</option><option value="">All</option><option value="ACKNOWLEDGED">Acknowledged</option></select>
        <select className={field} style={fs} value={severity} onChange={(e) => setSeverity(e.target.value)} aria-label="Alert severity"><option value="">Any severity</option><option value="critical">Critical</option><option value="warning">Warning</option><option value="info">Info</option></select>
        {!!shown.length && status === "open" && <button onClick={ackAll} className="rounded-[9px] border px-3 py-1.5 text-[12px] font-semibold" style={fs}>Acknowledge all</button>}
      </div>
      {shown.length ? (
        <div className="overflow-hidden rounded-card border" style={card}>
          {shown.map((a) => (
            <div key={a.id} className="flex items-start gap-3 border-t px-4 py-3 first:border-t-0" style={{ borderColor: "var(--border)" }}>
              <span className="mt-1.5 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: SEV[a.severity] }} aria-label={a.severity} />
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium">{a.title}</div>
                <div className="mt-0.5 text-[11px]" style={{ color: "var(--muted)" }}>{a.rule} · {when(a.triggeredAt)}{a.emailed ? " · emailed" : " · in next 9 AM digest"}{a.acknowledgedAt ? ` · acknowledged ${when(a.acknowledgedAt)}` : ""}</div>
              </div>
              {a.status !== "ACKNOWLEDGED" && <button onClick={() => ack(a)} className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[12px] font-semibold" style={{ borderColor: "var(--border)" }}><Check size={13} /> Acknowledge</button>}
            </div>
          ))}
        </div>
      ) : <p className="py-8 text-center text-[13px]" style={{ color: "var(--muted)" }}>{status === "open" ? "Nothing needs attention right now." : "No alerts."}</p>}
    </div>
  );
}

function RuleCard({ r, onSaved, note }: { r: Rule; onSaved: () => void; note: (ok: boolean, t: string) => void }) {
  const [cfg, setCfg] = useState(r.config), [enabled, setEnabled] = useState(r.enabled), [cool, setCool] = useState(String(Math.round(r.cooldownMinutes / 60)));
  const [rec, setRec] = useState(r.recipients.join(", ")), [busy, setBusy] = useState(false);
  async function save() {
    setBusy(true);
    try { await apiPut(`/api/alerts/rules/${r.id}`, { enabled, config: cfg, cooldownMinutes: Math.max(1, Number(cool) || 24) * 60, recipients: rec }); note(true, `"${r.name}" saved.`); onSaved(); }
    catch (e) { note(false, e instanceof ApiError ? e.message : "Could not save"); } finally { setBusy(false); }
  }
  return (
    <div className="rounded-card border p-4" style={card}>
      <div className="flex items-start gap-3">
        <div className="mr-auto"><p className="text-[14px] font-semibold">{r.name}</p><p className="text-[12px]" style={{ color: "var(--muted)" }}>{r.description}</p></div>
        <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} aria-label={`${r.name} enabled`} /> On</label>
      </div>
      <div className="mt-3 flex flex-wrap items-end gap-2">
        {Object.keys(r.defaults).map((k) => (
          <label key={k} className="text-[12px]">{LABEL[k] ?? k}<br /><input type="number" step="any" className={field + " w-28"} style={fs} value={cfg[k] ?? ""} onChange={(e) => setCfg({ ...cfg, [k]: Number(e.target.value) })} aria-label={`${r.name} ${LABEL[k] ?? k}`} /></label>
        ))}
        <label className="text-[12px]">Repeat after (hours)<br /><input type="number" min={1} className={field + " w-24"} style={fs} value={cool} onChange={(e) => setCool(e.target.value)} aria-label={`${r.name} cooldown hours`} /></label>
        <label className="min-w-[240px] flex-1 text-[12px]">Extra recipients (default recipients always get it)<br /><input className={field + " w-full"} style={fs} value={rec} onChange={(e) => setRec(e.target.value)} placeholder="Name <a@b.com>, c@d.com" aria-label={`${r.name} recipients`} /></label>
        <button disabled={busy} onClick={save} className="inline-flex items-center gap-1.5 rounded-[9px] px-3 py-1.5 text-[13px] font-semibold disabled:opacity-50" style={{ background: "var(--accent)", color: "var(--plane)" }}>{busy && <Loader2 size={13} className="animate-spin" />}Save</button>
      </div>
      <p className="mt-2 text-[11px]" style={{ color: "var(--muted)" }}>Last checked {when(r.lastEvaluatedAt)}</p>
    </div>
  );
}

function RulesTab({ version, bump, note }: { version: number; bump: () => void; note: (ok: boolean, t: string) => void }) {
  const [rules, setRules] = useState<Rule[] | null>(null), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { apiGet<{ rules: Rule[] }>(`/api/alerts/rules?_t=${version}`).then((d) => { setRules(d.rules); setError(""); }).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load rules")); }, [version]);
  async function runNow() { setBusy(true); try { const r = await apiPost<{ created: number }>("/api/alerts/evaluate"); note(true, `Checked all rules: ${r.created} new alerts.`); bump(); } catch (e) { note(false, e instanceof ApiError ? e.message : "Failed"); } finally { setBusy(false); } }
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!rules) return <p className="py-8 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <p className="mr-auto text-[12px]" style={{ color: "var(--muted)" }}>Rules are checked after every sync and every hour. New alerts are emailed once a day at 9 AM (IST).</p>
        <button disabled={busy} onClick={runNow} className="inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-1.5 text-[13px] font-semibold disabled:opacity-50" style={fs}>{busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}Check now</button>
      </div>
      {rules.map((r) => <RuleCard key={`${r.id}-${version}`} r={r} onSaved={bump} note={note} />)}
    </div>
  );
}

export default function AlertsPage() {
  const [tab, setTab] = useState<"alerts" | "rules">("alerts");
  const [version, setVersion] = useState(0);
  const bump = useCallback(() => setVersion((v) => v + 1), []);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const note = useCallback((ok: boolean, text: string) => setMsg({ ok, text }), []);
  return (
    <div>
      <PageHeader title="Alerts" subtitle="Stock-outs, sales drops, availability, search rank, ad spend, price moves and dark-store delist risk. Checked after every sync; emailed in a 9 AM daily digest." />
      <div className="mb-4 flex gap-1 border-b" style={{ borderColor: "var(--border)" }}>
        {([["alerts", "Alerts"], ["rules", "Rules"]] as const).map(([k, l]) => <button key={k} onClick={() => { setTab(k); setMsg(null); }} className="-mb-px border-b-2 px-3 py-2 text-[13px] font-semibold" style={{ borderColor: tab === k ? "var(--accent)" : "transparent", color: tab === k ? undefined : "var(--muted)" }}>{l}</button>)}
      </div>
      {msg && <p className="mb-3 text-[13px]" style={{ color: msg.ok ? "var(--good-ink)" : "var(--crit)" }}>{msg.text}</p>}
      {tab === "alerts" ? <AlertsList version={version} bump={bump} note={note} /> : <RulesTab version={version} bump={bump} note={note} />}
    </div>
  );
}
