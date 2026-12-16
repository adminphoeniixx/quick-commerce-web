"use client";
// Instamart Ads → Account & insights: Sales Dashboard metrics (SOV, market share, CTR, CVR) and
// ad breakdowns by keyword/placement, product and city, as imported by instamart_sync.
import { useEffect, useState } from "react";
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend } from "recharts";
import { Kpi, inr, roasText, type AdsCtx } from "@/components/ads/AdsShell";
import { field, fieldStyle } from "@/components/seller/SellerShell";
import { Card } from "@/components/Card";
import { apiGet, ApiError } from "@/lib/client/api";
import { fmtN, fmtDay } from "@/lib/format";

type Dim = "keyword" | "product" | "city";
interface Period { from: string; to: string }
interface BRow { key: string; label: string; matchType: string | null; adProperty: string | null; impressions: number; clicks: number; spend: number; atc: number; sales: number; conversions: number; roas: number | null; ctr: number | null; cpm: number | null; adRank: number | null; campaigns: string[] }
interface SRow { key: string; label: string; sales: number; units: number; orders: number; customers: number; sov: number | null; marketShare: number | null; ctr: number | null; cvr: number | null; ctrBenchmark: number | null; cvrBenchmark: number | null }
interface Data {
  breakdown: { periods: Period[]; period: Period | null; rows: BRow[] };
  sales: { range: Period | null; trend: (Omit<SRow, "key" | "label"> & { date: string })[]; windows: Period[]; window: Period | null; cities: SRow[]; products: SRow[] };
}
const pct = (v: number | null | undefined, d = 2) => (v == null ? "—" : `${v.toFixed(d)}%`);
const label = (p: Period) => `${p.from} – ${p.to}`;
const avg = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x != null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
const th = (h: string, left = false) => <th key={h} className={`py-2 font-medium ${left ? "text-left" : "text-right"}`}>{h}</th>;

export function InstamartInsights({ brandId, version }: AdsCtx) {
  const [dim, setDim] = useState<Dim>("keyword");
  const [period, setPeriod] = useState("");
  const [win, setWin] = useState("");
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    const q = new URLSearchParams({ brandId, platform: "instamart-ads", dimension: dim });
    if (period) q.set("period", period);
    if (win) q.set("window", win);
    apiGet<Data>(`/api/ads/breakdown?${q}`).then(setD).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load Instamart insights"));
  }, [brandId, version, dim, period, win]);
  if (error) return <p className="text-sm" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!d) return <p className="py-8 text-center text-sm" style={{ color: "var(--muted)" }}>Loading…</p>;
  const s = d.sales, b = d.breakdown, t = s.trend;
  const totalSales = t.reduce((a, x) => a + x.sales, 0), totalOrders = t.reduce((a, x) => a + x.orders, 0);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Share of voice (avg)" value={pct(avg(t.map((x) => x.sov)), 3)} sub={s.range ? `daily, ${label(s.range)}` : "no Sales Dashboard data yet"} />
        <Kpi label="Market share (avg)" value={pct(avg(t.map((x) => x.marketShare)))} />
        <Kpi label="CTR (avg)" value={pct(avg(t.map((x) => x.ctr)))} sub={`benchmark ${pct(avg(t.map((x) => x.ctrBenchmark)))}`} />
        <Kpi label="CVR (avg)" value={pct(avg(t.map((x) => x.cvr)))} sub={`benchmark ${pct(avg(t.map((x) => x.cvrBenchmark)))} · ${inr(totalSales)} · ${fmtN(totalOrders)} orders`} />
      </div>
      {t.length > 1 && <Card title="Visibility trend" subtitle="Instamart Sales Dashboard, per day (percent)">
        <div className="h-[220px]"><ResponsiveContainer width="100%" height="100%"><LineChart data={t} margin={{ top: 8, right: 6, bottom: 0, left: -8 }}>
          <CartesianGrid vertical={false} /><XAxis dataKey="date" tickFormatter={fmtDay} tickLine={false} axisLine={false} tick={{ fontSize: 11 }} minTickGap={40} />
          <YAxis tickLine={false} axisLine={false} width={40} tick={{ fontSize: 11 }} />
          <Tooltip formatter={(v) => pct(Number(v), 3)} labelFormatter={(l) => fmtDay(String(l))} /><Legend wrapperStyle={{ fontSize: 11 }} />
          <Line dataKey="ctr" name="CTR" stroke="var(--accent)" strokeWidth={2} dot={false} isAnimationActive={false} />
          <Line dataKey="cvr" name="CVR" stroke="var(--warn)" strokeWidth={2} dot={false} isAnimationActive={false} />
          <Line dataKey="sov" name="SOV" stroke="var(--ink)" strokeWidth={2} dot={false} isAnimationActive={false} />
        </LineChart></ResponsiveContainer></div>
      </Card>}
      <Card title="Products and cities" subtitle="Instamart Sales Dashboard totals for one 7-day window (the portal does not split days by product or city)"
        right={<select className={field} style={fieldStyle} value={win || (s.window ? `${s.window.from}..${s.window.to}` : "")} onChange={(e) => setWin(e.target.value)} aria-label="Window">
          {s.windows.map((w) => <option key={label(w)} value={`${w.from}..${w.to}`}>{label(w)}</option>)}</select>}>
        {!s.window ? <p className="py-4 text-center text-xs" style={{ color: "var(--muted)" }}>No product or city data yet. Press Sync now.</p> :
          <div className="mt-2 grid gap-4 lg:grid-cols-2">{([["Product", s.products], ["City", s.cities]] as const).map(([name, rows]) => (
            <div key={name} className="overflow-x-auto"><table className="w-full min-w-[520px] text-[12px]">
              <thead><tr style={{ color: "var(--muted)" }}>{th(name, true)}{["Sales", "Units", "Orders", "SOV", "MS", "CTR", "CVR"].map((h) => th(h))}</tr></thead>
              <tbody>{rows.map((r) => <tr key={r.key} className="border-t" style={{ borderColor: "var(--border)" }}>
                <td className="max-w-[220px] truncate py-1.5" title={r.label}>{r.label}</td><td className="tnum text-right">{inr(r.sales)}</td><td className="tnum text-right">{fmtN(r.units)}</td>
                <td className="tnum text-right">{fmtN(r.orders)}</td><td className="tnum text-right">{pct(r.sov, 3)}</td><td className="tnum text-right">{pct(r.marketShare)}</td>
                <td className="tnum text-right">{pct(r.ctr)}</td><td className="tnum text-right">{pct(r.cvr)}</td></tr>)}</tbody>
            </table>{!rows.length && <p className="py-3 text-center text-xs" style={{ color: "var(--muted)" }}>No rows.</p>}</div>))}</div>}
      </Card>
      <Card title="Ad breakdown" subtitle="Instamart Ads reports: totals over the synced period, all campaigns"
        right={<div className="flex flex-wrap justify-end gap-2">
          <select className={field} style={fieldStyle} value={dim} onChange={(e) => { setDim(e.target.value as Dim); setPeriod(""); }} aria-label="Breakdown">
            <option value="keyword">By keyword / placement</option><option value="product">By product</option><option value="city">By city</option></select>
          <select className={field} style={fieldStyle} value={period || (b.period ? `${b.period.from}..${b.period.to}` : "")} onChange={(e) => setPeriod(e.target.value)} aria-label="Period">
            {b.periods.map((p) => <option key={label(p)} value={`${p.from}..${p.to}`}>{label(p)}</option>)}</select>
        </div>}>
        {!b.period ? <p className="py-4 text-center text-xs" style={{ color: "var(--muted)" }}>No ad activity in the synced periods yet. Press Sync now.</p> :
          <div className="mt-2 overflow-x-auto"><table className="w-full min-w-[900px] text-[12px]">
            <thead><tr style={{ color: "var(--muted)" }}>{th(dim === "keyword" ? "Keyword / placement" : dim === "product" ? "Product" : "City", true)}{dim === "keyword" && th("Match", true)}
              {["Impressions", "Clicks", "CTR", "Spend", "CPM", "ATC", "Sales", "ROAS", "Ad rank"].map((h) => th(h))}{th("Campaigns", true)}</tr></thead>
            <tbody>{b.rows.map((r) => <tr key={r.key} className="border-t" style={{ borderColor: "var(--border)" }}>
              <td className="max-w-[240px] truncate py-1.5 font-semibold" title={r.adProperty ? `${r.label} · ${r.adProperty}` : r.label}>{r.label}{r.adProperty && r.adProperty !== r.label && <span className="ml-1 text-[11px] font-normal" style={{ color: "var(--muted)" }}>{r.adProperty}</span>}</td>
              {dim === "keyword" && <td className="text-[11px]">{r.matchType?.toLowerCase() ?? "—"}</td>}
              <td className="tnum text-right">{fmtN(r.impressions)}</td><td className="tnum text-right">{fmtN(r.clicks)}</td><td className="tnum text-right">{pct(r.ctr)}</td>
              <td className="tnum text-right">{inr(r.spend)}</td><td className="tnum text-right">{inr(r.cpm)}</td><td className="tnum text-right">{fmtN(r.atc)}</td>
              <td className="tnum text-right">{inr(r.sales)}</td><td className="tnum text-right font-semibold">{roasText(r.roas)}</td><td className="tnum text-right">{r.adRank == null ? "—" : r.adRank.toFixed(1)}</td>
              <td className="max-w-[200px] truncate text-[11px]" title={r.campaigns.join(", ")}>{r.campaigns.join(", ")}</td></tr>)}</tbody>
          </table>{!b.rows.length && <p className="py-3 text-center text-xs" style={{ color: "var(--muted)" }}>No rows for this period.</p>}</div>}
      </Card>
    </div>
  );
}
