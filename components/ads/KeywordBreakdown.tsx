"use client";
// Instamart Ads keywords with their spend and sales, from the Placement x Campaign report. The
// portal gives totals per report period (no days), so the period is picked here, not by date.
import { useEffect, useState } from "react";
import { inr, roasText } from "@/components/ads/AdsShell";
import { field, fieldStyle } from "@/components/seller/SellerShell";
import { Card } from "@/components/Card";
import { apiGet, ApiError } from "@/lib/client/api";
import { fmtN } from "@/lib/format";

interface Row { key: string; label: string; matchType: string | null; adProperty: string | null; impressions: number; clicks: number; spend: number; atc: number; sales: number; roas: number | null; ctr: number | null; cpm: number | null; campaigns: string[] }
interface Data { breakdown: { periods: { from: string; to: string }[]; period: { from: string; to: string } | null; rows: Row[] } }

export function KeywordBreakdown({ brandId, version, campaignId }: { brandId: string; version: number; campaignId?: string }) {
  const [period, setPeriod] = useState("");
  const [search, setSearch] = useState("");
  const [d, setD] = useState<Data["breakdown"] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const q = new URLSearchParams({ brandId, platform: "instamart-ads", dimension: "keyword", ...(period ? { period } : {}), ...(campaignId ? { campaignId } : {}) });
    apiGet<Data>(`/api/ads/breakdown?${q}`).then((r) => { if (alive) { setD(r.breakdown); setError(""); } })
      .catch((e) => { if (alive) setError(e instanceof ApiError ? e.message : "Could not load keywords"); });
    return () => { alive = false; };
  }, [brandId, version, period, campaignId]);
  if (error) return <p className="text-sm" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!d) return <p className="py-8 text-center text-sm" style={{ color: "var(--muted)" }}>Loading…</p>;
  const rows = d.rows.filter((r) => r.label.toLowerCase().includes(search.toLowerCase()));
  const wasted = rows.filter((r) => r.spend > 0 && r.sales === 0);
  return (
    <Card title={`${rows.length} keywords`} subtitle="Every keyword your ads ran on, with totals for the chosen period" right={<div className="flex flex-wrap justify-end gap-2">
      <input className={field} style={fieldStyle} placeholder="Search keyword" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search bid keywords" />
      {d.period && <select className={field} style={fieldStyle} value={`${d.period.from}..${d.period.to}`} onChange={(e) => setPeriod(e.target.value)} aria-label="Keyword period">
        {d.periods.map((p) => <option key={p.from + p.to} value={`${p.from}..${p.to}`}>{p.from} – {p.to}</option>)}</select>}
    </div>}>
      {wasted.length > 0 && <p className="mt-2 text-xs" style={{ color: "var(--warn)" }}>{wasted.length} of these spent {inr(wasted.reduce((a, r) => a + r.spend, 0))} with no attributed sales.</p>}
      <div className="mt-2 overflow-x-auto"><table className="w-full min-w-[860px] text-[12px]">
        <thead><tr style={{ color: "var(--muted)" }}>{["Keyword", "Match", "Impressions", "Clicks", "CTR", "Spend", "CPM", "ATC", "Sales", "ROAS", ...(campaignId ? [] : ["Campaigns"])].map((h) => <th key={h} className={`py-2 font-medium ${["Keyword", "Match"].includes(h) ? "text-left" : h === "Campaigns" ? "pl-4 text-left" : "text-right"}`}>{h}</th>)}</tr></thead>
        <tbody>{rows.map((r) => <tr key={r.key} className="border-t" style={{ borderColor: "var(--border)" }}>
          <td className="py-1.5 font-semibold">{r.label}{r.adProperty && <span className="ml-1 text-[11px] font-normal" style={{ color: "var(--muted)" }}>{r.adProperty}</span>}</td>
          <td className="text-[11px]">{r.matchType?.toLowerCase() ?? "—"}</td><td className="tnum text-right">{fmtN(r.impressions)}</td><td className="tnum text-right">{fmtN(r.clicks)}</td>
          <td className="tnum text-right">{r.ctr == null ? "—" : `${r.ctr.toFixed(2)}%`}</td><td className="tnum text-right">{inr(r.spend)}</td><td className="tnum text-right">{inr(r.cpm)}</td>
          <td className="tnum text-right">{fmtN(r.atc)}</td><td className="tnum text-right">{inr(r.sales)}</td><td className="tnum text-right font-semibold">{roasText(r.roas)}</td>
          {!campaignId && <td className="max-w-[240px] truncate pl-4 text-[11px]" title={r.campaigns.join(", ")}>{r.campaigns.join(", ")}</td>}</tr>)}</tbody>
      </table></div>
      {!rows.length && <p className="py-6 text-center text-xs" style={{ color: "var(--muted)" }}>{d.rows.length ? "No keywords match." : "No keyword data yet. Press Sync now: past months are downloaded with the next sync."}</p>}
    </Card>
  );
}
