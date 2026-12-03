"use client";
// Dark store action plan (Locations › Action plan): products Blinkit may delist, recalls, launch
// opportunities and leaders, with causes, suggested actions, AI specialist verdicts and decisions.
import { useEffect, useState } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { apiGet, apiPatch, apiPost, ApiError } from "@/lib/client/api";

type Bucket = "delist_risk" | "recall" | "launch" | "leader";
interface Line {
  id: string; bucket: Bucket; product: string; productId: string; store: string; facilityId: number; city: string; level: string | null; score: number;
  atStake: number | null; daysLeft: number | null; tags: string[]; actions: { kind: string; label: string }[]; metrics: Record<string, number | null>;
  ai: { verdict: "act" | "review" | "let_go"; summary: string; reviews: { role: string; verdict: string; summary: string }[] } | null; status: string; outcome: string | null;
}
interface Resp { run: { snapshotDate: string; status: string; counts: Record<Bucket, number> | null; atStake: number | null; aiMode: string | null; model: string | null; finishedAt: string | null; error: string | null } | null; lines: Line[]; cities: string[]; track: Record<string, number> | null }

const card = { borderColor: "var(--border)", background: "var(--surface)" };
const fs = { borderColor: "var(--border)", background: "var(--surface)" };
const field = "rounded-[9px] border px-3 py-2 text-[13px]";
const money = (n: number | null) => (n == null ? "—" : `₹${Math.round(n).toLocaleString("en-IN")}`);
const BUCKETS: [Bucket, string, string][] = [["delist_risk", "May be delisted", "var(--crit)"], ["recall", "Blinkit recalls", "var(--warn)"], ["launch", "Launch opportunities", "var(--accent)"], ["leader", "Beating target", "var(--good-ink)"]];
const TAG: Record<string, string> = { stock: "Stock", visibility: "Search rank", ads: "No ads", quality: "Complaints", low_demand: "Low demand" };
const VERDICT: Record<string, [string, string]> = { act: ["Act", "var(--good-ink)"], review: ["Review", "var(--warn)"], let_go: ["Let go", "var(--muted)"] };

export function ActionPlan({ brandId, platform }: { brandId: string; platform: string }) {
  const [bucket, setBucket] = useState<Bucket>("delist_risk"), [city, setCity] = useState("");
  const [data, setData] = useState<Resp | null>(null), [error, setError] = useState(""), [v, setV] = useState(0);
  const [busy, setBusy] = useState(false), [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const base = `brandId=${brandId}&platform=${platform}`;
  useEffect(() => {
    apiGet<Resp>(`/api/expansion?${base}&bucket=${bucket}${city ? `&city=${encodeURIComponent(city)}` : ""}&_t=${v}`)
      .then((d) => { setData(d); setError(""); }).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load the action plan"));
  }, [base, bucket, city, v]);
  async function refresh() {
    setBusy(true); setNote(null);
    try {
      const before = data?.run?.finishedAt ?? null;
      await apiPost(`/api/expansion/refresh?${base}`);
      setNote({ ok: true, text: "Rebuilding the plan from the latest location data…" });
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 3000));
        const d = await apiGet<Resp>(`/api/expansion?${base}&bucket=${bucket}&_t=${Date.now()}`).catch(() => null);
        if (d?.run && d.run.status !== "running" && d.run.finishedAt !== before) { setV((x) => x + 1); setNote({ ok: d.run.status === "completed", text: d.run.status === "completed" ? "Plan updated." : `Plan failed: ${d.run.error ?? ""}` }); return; }
      }
      setNote({ ok: false, text: "Still building; reopen this tab in a minute." });
    } catch (e) { setNote({ ok: false, text: e instanceof ApiError ? e.message : "Could not rebuild" }); } finally { setBusy(false); }
  }
  async function decide(l: Line, status: string) {
    try { await apiPatch(`/api/expansion/actions/${l.id}?${base}`, { status }); setV((x) => x + 1); } catch (e) { setNote({ ok: false, text: e instanceof ApiError ? e.message : "Failed" }); }
  }
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-10 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  const refreshBtn = (
    <button disabled={busy} onClick={refresh} className="inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-2 text-[13px] font-semibold disabled:opacity-50" style={fs}>
      {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Refresh plan
    </button>
  );
  if (!data.run) return <div className="space-y-3 py-6 text-center"><p className="text-[13px]" style={{ color: "var(--muted)" }}>No action plan yet. It is built after each location data refresh.</p><div className="flex justify-center">{refreshBtn}</div></div>;
  const r = data.run, counts = r.counts ?? { delist_risk: 0, recall: 0, launch: 0, leader: 0 };
  const track = data.track ?? {}, tracked = (track.met_target ?? 0) + (track.still_live ?? 0) + (track.delisted ?? 0);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <p className="mr-auto text-[12px]" style={{ color: "var(--muted)" }}>
          From the {r.snapshotDate} location data · {r.aiMode === "multi-agent" ? `reviewed by 3 AI specialists (${r.model})` : r.aiMode === "deterministic-fallback" ? "AI review unavailable: rule-based plan" : "rule-based plan"}
          {tracked ? ` · track record: ${track.met_target ?? 0} met target, ${track.still_live ?? 0} still live, ${track.delisted ?? 0} delisted after acting` : ""}
        </p>
        {refreshBtn}
      </div>
      {note && <p className="text-[13px]" style={{ color: note.ok ? "var(--good-ink)" : "var(--crit)" }}>{note.text}</p>}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {BUCKETS.map(([b, label, color]) => (
          <button key={b} onClick={() => setBucket(b)} className="rounded-card border p-3 text-left" style={{ ...card, outline: bucket === b ? `2px solid ${color}` : "none" }}>
            <p className="text-[12px]" style={{ color: "var(--muted)" }}>{label}</p>
            <p className="tnum mt-1 text-[20px] font-semibold" style={{ color }}>{(counts[b] ?? 0).toLocaleString("en-IN")}</p>
            {b === "delist_risk" && <p className="text-[11px]" style={{ color: "var(--muted)" }}>{money(r.atStake)} sales at stake</p>}
          </button>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <select className={field} style={fs} value={city} onChange={(e) => setCity(e.target.value)} aria-label="Filter by city"><option value="">All cities</option>{data.cities.map((c) => <option key={c} value={c}>{c}</option>)}</select>
        <span className="self-center text-[12px]" style={{ color: "var(--muted)" }}>{data.lines.length} shown, highest priority first</span>
      </div>
      {data.lines.length ? (
        <div className="overflow-x-auto rounded-card border" style={card}>
          <table className="w-full min-w-[980px] text-[13px]">
            <thead><tr style={{ color: "var(--muted)" }}>{["Product · store", "Level", bucket === "launch" ? "City avg ₹/day" : "Days left", bucket === "launch" ? "" : "Sales at stake", "Causes", "Suggested action", "AI", "Decision"].map((h, i) => <th key={i} className="whitespace-nowrap px-3 py-2.5 text-left text-[12px] font-medium">{h}</th>)}</tr></thead>
            <tbody>{data.lines.map((l) => (
              <tr key={l.id} className="border-t align-top" style={{ borderColor: "var(--border)", opacity: l.status === "dismissed" ? 0.5 : 1 }}>
                <td className="px-3 py-2.5"><div className="font-medium">{l.product}</div><div className="text-[11px]" style={{ color: "var(--muted)" }}>{l.store} · {l.city}</div></td>
                <td className="px-3 py-2.5">{l.level ?? "—"}</td>
                <td className="tnum px-3 py-2.5">{bucket === "launch" ? money(l.metrics.cityAvgGmv ?? null) : l.daysLeft ?? "—"}</td>
                <td className="tnum px-3 py-2.5 font-semibold">{bucket === "launch" ? "" : money(l.atStake)}</td>
                <td className="px-3 py-2.5"><div className="flex flex-wrap gap-1">{l.tags.map((t) => <span key={t} className="rounded-md border px-1.5 py-0.5 text-[11px]" style={{ borderColor: "var(--border)" }}>{TAG[t] ?? t}</span>)}</div></td>
                <td className="max-w-[300px] px-3 py-2.5 text-[12px]">{l.actions[0]?.label}{l.actions.length > 1 && <span style={{ color: "var(--muted)" }}> (+{l.actions.length - 1})</span>}</td>
                <td className="px-3 py-2.5">{l.ai ? (
                  <button onClick={() => setOpen(open === l.id ? null : l.id)} className="text-left text-[12px]"><b style={{ color: VERDICT[l.ai.verdict][1] }}>{VERDICT[l.ai.verdict][0]}</b>
                    {open === l.id ? <div className="mt-1 max-w-[280px] space-y-1" style={{ color: "var(--muted)" }}>{l.ai.reviews.map((x) => <div key={x.role}><b>{x.role.replace(" specialist", "")}:</b> {x.summary}</div>)}</div> : <div className="max-w-[220px] truncate" style={{ color: "var(--muted)" }}>{l.ai.summary}</div>}
                  </button>) : <span className="text-[12px]" style={{ color: "var(--muted)" }}>—</span>}</td>
                <td className="px-3 py-2.5">
                  <select className="rounded-md border px-1.5 py-1 text-[12px]" style={fs} value={l.status} onChange={(e) => decide(l, e.target.value)} aria-label={`Decision for ${l.product} at ${l.store}`}>
                    <option value="open">Open</option><option value="accepted">Will act</option><option value="done">Done</option><option value="dismissed">Dismiss</option>
                  </select>
                  {l.outcome && <div className="mt-1 text-[11px]" style={{ color: l.outcome === "met_target" ? "var(--good-ink)" : l.outcome === "delisted" ? "var(--crit)" : "var(--muted)" }}>{l.outcome.replace("_", " ")}</div>}
                </td>
              </tr>))}</tbody>
          </table>
        </div>
      ) : <p className="py-8 text-center text-[13px]" style={{ color: "var(--muted)" }}>Nothing in this group{city ? ` for ${city}` : ""}.</p>}
      <p className="text-[11px]" style={{ color: "var(--muted)" }}>Blinkit keeps a product live at a dark store only while it meets its level&rsquo;s target (average daily units or value per store) by the end of the assessment. &ldquo;Sales at stake&rdquo; = daily gap to target × days left. Suggestions only: nothing is changed on Blinkit.</p>
    </div>
  );
}
