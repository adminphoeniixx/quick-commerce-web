"use client";
import { useEffect, useMemo, useState } from "react";
import { Download, Loader2, RefreshCw, X } from "lucide-react";
import { SellerShell, Empty, field, fieldStyle, type SellerMeta } from "@/components/seller/SellerShell";
import { apiGet, apiPost, ApiError } from "@/lib/client/api";
import { ActionPlan } from "@/components/seller/ActionPlan";
import { StoreSales } from "@/components/seller/StoreSales";

interface Issues { lowAvailability: number; inactive: number; belowSales: number }
interface City { cityId: number; name: string; active: number; trial: number; inactive: number; eligible: number; darkstores: number; activeChange: number | null }
interface Store { facilityId: number; cityId: number; city: string; name: string; servingWarehouse: string | null; active: number; trial: number; inactive: number; eligible: number; issues: Issues }
interface Resp {
  snapshotDate: string | null; previousDate: string | null;
  totals: { cities: number; darkstores: number; liveStores: number; active: number; trial: number; inactive: number; eligible: number; lowAvailability: number } | null;
  cities: City[]; stores: Store[];
}
interface Product {
  productId: string; itemId: string | null; name: string; upc: string | null; unit: string | null; imageUrl: string | null; level: string | null; status: string | null;
  cpd: number | null; cpdTarget: number | null; gmv: number | null; gmvTarget: number | null; complaintPct: number | null; complaintTarget: number | null;
  availabilityPct: number | null; availabilityTarget: number | null; periodStart: string | null; periodEnd: string | null; remarks: unknown;
  flags: { inactive: boolean; lowAvailability: boolean; belowSales: boolean };
}
type Filter = "all" | "live" | "lowAvailability" | "inactive" | "eligible" | "notLive";
const FILTERS: [Filter, string][] = [["all", "All dark stores"], ["live", "Live"], ["notLive", "Not live"], ["lowAvailability", "Availability below target"], ["inactive", "Inactive products"], ["eligible", "Eligible, not launched"]];
type ActiveBand = "any" | "0" | "1-5" | "6-20" | "21+";
const ACTIVE_BANDS: [ActiveBand, string][] = [["any", "Active: any"], ["0", "Active: 0"], ["1-5", "Active: 1–5"], ["6-20", "Active: 6–20"], ["21+", "Active: 20+"]];
const inBand = (n: number, b: ActiveBand) => b === "any" || (b === "0" ? n === 0 : b === "1-5" ? n >= 1 && n <= 5 : b === "6-20" ? n >= 6 && n <= 20 : n > 20);
type StoreSort = "activeDesc" | "activeAsc" | "name";
const STORE_SORTS: [StoreSort, string][] = [["activeDesc", "Sort: most active"], ["activeAsc", "Sort: least active"], ["name", "Sort: name"]];
interface Ranked {
  productId: string; name: string; imageUrl: string | null; stores: number; liveStores: number; cities: string[];
  bestRank: number | null; bestKeyword: string | null; bestCity: string | null; avgRank: number | null; keywords: number; adOnly: boolean;
  areas: AreaRank[];
}
interface AreaRank { facilityId: number; store: string; location: string; date: string; rank: number | null; keyword: string | null; adOnly: boolean; keywords: number }
interface RankResp { snapshotDate: string | null; searchDate: string | null; areaChecked: number; products: Ranked[] }
interface RankPlan { store: string; city: string; location: string; liveProducts: number; keywords: string[]; allowed: boolean; reason: string | null; connectionId: string | null; paused: string | null }
interface SyncProgress { phase: "queued" | "downloading" | "saving" | "done" | "failed"; activity: string }
const progressDone = (p: SyncProgress) => p.phase === "done" || p.phase === "failed";
const progressOk = (p: SyncProgress) => p.phase === "done";
const progressError = (p: SyncProgress) => p.activity;

/** The rank a product has at one dark store: its area rank when that store was checked, else the city rank. */
function storeRank(r: Ranked | undefined, facilityId: number) {
  const a = r?.areas.find((x) => x.facilityId === facilityId);
  if (a) return { scope: "area" as const, rank: a.rank, keyword: a.keyword, adOnly: a.adOnly, keywords: a.keywords, where: a.location, date: a.date };
  if (r && r.bestRank != null) return { scope: "city" as const, rank: r.bestRank, keyword: r.bestKeyword, adOnly: r.adOnly, keywords: r.keywords, where: r.bestCity ?? "", date: null };
  return null;
}
const rankTone = (rank: number, adOnly: boolean) => (adOnly ? "var(--warn)" : rank <= 3 ? "var(--good-ink)" : rank <= 10 ? undefined : "var(--crit)");

function StoreRankCell({ r }: { r: ReturnType<typeof storeRank> }) {
  if (!r || r.rank == null) return <div><span className="text-[12px] font-semibold" style={{ color: "var(--crit)" }}>Not ranked</span>{r && <div className="text-[11px]" style={{ color: "var(--muted)" }}>in {r.where}</div>}</div>;
  return (
    <div className="tnum">
      <div className="font-semibold" style={{ color: rankTone(r.rank, r.adOnly) }}>#{r.rank}{r.adOnly ? " (ad)" : ""}</div>
      <div className="text-[11px]" style={{ color: "var(--muted)" }}>&ldquo;{r.keyword}&rdquo;{r.keywords > 1 ? ` · ${r.keywords} keywords` : ""}</div>
      <div className="text-[11px] font-medium" style={{ color: r.scope === "area" ? "var(--good-ink)" : "var(--muted)" }}>{r.scope === "area" ? `area: ${r.where}` : `city: ${r.where} (area not checked)`}</div>
    </div>
  );
}

function AreaRanks({ areas }: { areas: AreaRank[] }) {
  if (!areas.length) return <span style={{ color: "var(--muted)" }}>—</span>;
  return (
    <div className="space-y-0.5 text-[12px]">
      {areas.slice(0, 4).map((a) => (
        <div key={a.facilityId}><b className="tnum" style={{ color: a.rank == null ? "var(--crit)" : rankTone(a.rank, a.adOnly) }}>{a.rank == null ? "Not ranked" : `#${a.rank}${a.adOnly ? " (ad)" : ""}`}</b> <span style={{ color: "var(--muted)" }}>{a.store}</span></div>
      ))}
      {areas.length > 4 && <div style={{ color: "var(--muted)" }}>+{areas.length - 4} more areas</div>}
    </div>
  );
}

function RankCheck({ brandId, platform, facilityId, onDone }: { brandId: string; platform: string; facilityId: number; onDone: () => void }) {
  const [plan, setPlan] = useState<RankPlan | null>(null);
  const [location, setLocation] = useState("");
  const [keywords, setKeywords] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const q = `brandId=${brandId}&platform=${platform}&facilityId=${facilityId}`;
  useEffect(() => {
    apiGet<RankPlan>(`/api/seller/locations/rank-check?${q}`).then((p) => { setPlan(p); setLocation(p.location); setKeywords(p.keywords.join(", ")); })
      .catch((e) => setNote({ ok: false, text: e instanceof ApiError ? e.message : "Could not prepare the rank check" }));
  }, [q]);
  async function run() {
    setBusy(true); setNote(null);
    try {
      const list = keywords.split(",").map((k) => k.trim()).filter(Boolean);
      const r = await apiPost<{ connectionId: string; since: number }>(`/api/seller/locations/rank-check?${q}`, { facilityId, location, keywords: list });
      setNote({ ok: true, text: `Searching blinkit.com at "${location}" for ${list.length} keywords (about ${Math.ceil(list.length * 15 / 60) + 1} min)…` });
      // Poll the connection's sync until this run has finished, then reload the ranks.
      for (let i = 0; i < 60; i++) {
        await new Promise((res) => setTimeout(res, 10_000));
        const p = await apiGet<SyncProgress>(`/api/connections/${r.connectionId}/sync/progress?since=${r.since}`).catch(() => null);
        if (p && progressDone(p)) {
          setNote(progressOk(p) ? { ok: true, text: "Area rank updated." } : { ok: false, text: `Rank check failed: ${progressError(p)}` });
          onDone(); return;
        }
      }
      setNote({ ok: false, text: "Rank check is taking long. Reopen this store later to see the result." });
    } catch (e) { setNote({ ok: false, text: e instanceof ApiError ? e.message : "Could not start the rank check" }); }
    finally { setBusy(false); }
  }
  const blocked = plan && (!plan.connectionId ? "Connect the Blinkit seller panel first" : plan.paused ?? (!plan.allowed ? plan.reason : null));
  return (
    <div className="mb-4 rounded-card border p-3" style={card}>
      <p className="mb-2 text-[13px] font-semibold">Rank in this dark store&rsquo;s area</p>
      <p className="mb-2 text-[12px]" style={{ color: "var(--muted)" }}>Searches blinkit.com with the delivery location set to this store&rsquo;s area, so results come from this dark store. Edit the area or keywords if needed.</p>
      <div className="flex flex-wrap gap-2">
        <input className={field + " min-w-[220px]"} style={fieldStyle} value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Area, City" aria-label="Delivery area" />
        <input className={field + " min-w-[320px] flex-1"} style={fieldStyle} value={keywords} onChange={(e) => setKeywords(e.target.value)} placeholder="keyword 1, keyword 2" aria-label="Keywords, comma separated" />
        <button disabled={busy || !plan || !!blocked || location.trim().length < 3 || !keywords.trim()} onClick={run} className="inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-2 text-[13px] font-semibold disabled:opacity-50" style={{ background: "var(--accent)", color: "var(--plane)", borderColor: "var(--accent)" }}>
          {busy ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Check rank
        </button>
      </div>
      {blocked && !busy && <p className="mt-2 text-[12px]" style={{ color: "var(--warn)" }}>{blocked}</p>}
      {note && <p className="mt-2 text-[12px]" style={{ color: note.ok ? "var(--good-ink)" : "var(--crit)" }}>{note.text}</p>}
    </div>
  );
}

function RankCell({ r }: { r: Ranked | undefined }) {
  if (!r || r.bestRank == null) return <span className="text-[12px] font-semibold" style={{ color: "var(--crit)" }}>Not ranked</span>;
  const tone = r.adOnly ? "var(--warn)" : r.bestRank <= 3 ? "var(--good-ink)" : r.bestRank <= 10 ? undefined : "var(--crit)";
  return (
    <div className="tnum">
      <div className="font-semibold" style={{ color: tone }}>#{r.bestRank}{r.adOnly ? " (ad)" : ""}</div>
      <div className="text-[11px]" style={{ color: "var(--muted)" }}>&ldquo;{r.bestKeyword}&rdquo;{r.keywords > 1 ? ` · ${r.keywords} keywords · avg #${r.avgRank}` : ""}</div>
    </div>
  );
}

function RankingSection({ brandId, platform, cityId, version }: { brandId: string; platform: string; cityId: number | "all"; version: number }) {
  const [data, setData] = useState<RankResp | null>(null);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [onlyRanked, setOnlyRanked] = useState(false);
  const [liveOnly, setLiveOnly] = useState(true);
  useEffect(() => {
    apiGet<RankResp>(`/api/seller/locations/ranking?brandId=${brandId}&platform=${platform}&cityId=${cityId}&live=${liveOnly ? 1 : 0}&_t=${version}`)
      .then((d) => { setData(d); setError(""); }).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load product ranking"));
  }, [brandId, platform, cityId, liveOnly, version]);
  const isRanked = (p: Ranked) => p.bestRank != null || p.areas.some((a) => a.rank != null);
  const rankedCount = (data?.products ?? []).filter(isRanked).length, total = data?.products.length ?? 0;
  const hasRanks = !!data && (!!data.searchDate || data.areaChecked > 0);
  const shown = (data?.products ?? []).filter((p) => (!onlyRanked || isRanked(p)) && (!q || p.name.toLowerCase().includes(q.toLowerCase())));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto text-[15px] font-semibold">Product ranking{cityId === "all" ? "" : " in this city"}</h2>
        <input className={field} style={fieldStyle} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search product" aria-label="Search ranked products" />
        <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={liveOnly} onChange={(e) => setLiveOnly(e.target.checked)} /> Live only</label>
        <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={onlyRanked} onChange={(e) => setOnlyRanked(e.target.checked)} /> Only ranked</label>
        {data && <button onClick={() => csv([["Product", "Product ID", "City rank", "Ad only", "Keyword", "City", "Avg rank", "Keywords", "Area ranks", "Live stores", "Stores", "Cities"], ...shown.map((p) => [p.name, p.productId, p.bestRank, p.adOnly ? "yes" : "", p.bestKeyword, p.bestCity, p.avgRank, p.keywords, p.areas.map((a) => `${a.store}: ${a.rank == null ? "not ranked" : `#${a.rank}${a.adOnly ? " ad" : ""}`}`).join(" | "), p.liveStores, p.stores, p.cities.join(" | ")])])} className="inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-2 text-[13px]" style={fieldStyle}><Download size={14} /> CSV</button>}
      </div>
      {error && <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>}
      {hasRanks && <p className="text-[13px]"><b>{total}</b> {liveOnly ? "live " : ""}products · <span style={{ color: "var(--good-ink)" }}><b>{rankedCount}</b> ranked</span> · <span style={{ color: total - rankedCount ? "var(--crit)" : undefined }}><b>{total - rankedCount}</b> not ranked</span></p>}
      {!data && !error && <p className="py-6 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>}
      {data && !hasRanks && <Empty text="No blinkit.com rank data yet. Open a dark store and press Check rank to see where its products rank in that store's area." />}
      {hasRanks && (shown.length ? (
        <div className="overflow-x-auto rounded-card border" style={card}>
          <table className="w-full min-w-[760px] text-[13px]">
            <thead><tr style={{ color: "var(--muted)" }}>{["Product", "Rank by dark store area", "City rank", "Live in dark stores", "Cities"].map((h) => <th key={h} className="whitespace-nowrap px-4 py-3 text-left text-[12px] font-medium">{h}</th>)}</tr></thead>
            <tbody>{shown.map((p) => (
              <tr key={p.productId} className="border-t align-top" style={{ borderColor: "var(--border)" }}>
                <td className="px-4 py-3"><div className="flex gap-3">{p.imageUrl ? <img src={p.imageUrl} alt="" className="h-9 w-9 rounded-lg object-cover" /> : <div className="h-9 w-9 rounded-lg" style={{ background: "var(--surface-2)" }} />}<div><div className="font-medium">{p.name}</div><div className="text-[11px]" style={{ color: "var(--muted)" }}>PID {p.productId}</div></div></div></td>
                <td className="px-4 py-3"><AreaRanks areas={p.areas} /></td>
                <td className="px-4 py-3">{data!.searchDate ? <><RankCell r={p} />{p.bestCity && p.bestRank != null && <div className="text-[11px]" style={{ color: "var(--muted)" }}>{p.bestCity}</div>}</> : <span style={{ color: "var(--muted)" }}>—</span>}</td>
                <td className="tnum px-4 py-3">{p.liveStores} / {p.stores}</td>
                <td className="px-4 py-3 text-[12px]" style={{ color: "var(--muted)" }}>{p.cities.join(", ")}</td>
              </tr>))}</tbody>
          </table>
        </div>
      ) : <Empty text={total ? "No products match." : liveOnly ? "No live products at these dark stores. Untick Live only to see the rest." : "No products at these dark stores."} />)}
      {hasRanks && <p className="text-[12px]" style={{ color: "var(--muted)" }}>Organic position on blinkit.com search. Area rank = searched at that dark store&rsquo;s area ({data!.areaChecked} {data!.areaChecked === 1 ? "store" : "stores"} checked; open a store and press Check rank for more). City rank = city-wide SEO run{data!.searchDate ? `, ${data!.searchDate}` : " (none yet)"}. &ldquo;(ad)&rdquo; = seen only as a sponsored card.</p>}
    </div>
  );
}

const n = (v: number) => v.toLocaleString("en-IN");
const dash = (v: number | null, f: (x: number) => string = (x) => String(x)) => (v == null ? "—" : f(v));
const card = { borderColor: "var(--border)", background: "var(--surface)" };

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="rounded-card border p-4" style={card}>
      <p className="text-[12px]" style={{ color: "var(--muted)" }}>{label}</p>
      <p className="tnum mt-1 text-[20px] font-semibold" style={{ color: tone }}>{value}</p>
      {sub && <p className="mt-1 text-[11px]" style={{ color: "var(--muted)" }}>{sub}</p>}
    </div>
  );
}

function csv(rows: (string | number | null)[][]) {
  const text = rows.map((r) => r.map((v) => { const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(",")).join("\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  const a = document.createElement("a"); a.href = url; a.download = "blinkit-location-analytics.csv"; a.click(); URL.revokeObjectURL(url);
}

function Metric({ value, target, unit = "", lowerIsBetter = false }: { value: number | null; target: number | null; unit?: string; lowerIsBetter?: boolean }) {
  const bad = value != null && target != null && (lowerIsBetter ? value > target : value < target);
  return (
    <div className="tnum">
      <div className="font-semibold" style={{ color: value == null ? "var(--muted)" : bad ? "var(--crit)" : "var(--good-ink)" }}>{dash(value, (x) => `${unit === "₹" ? "₹" : ""}${x.toLocaleString("en-IN")}${unit === "%" ? "%" : ""}`)}</div>
      <div className="text-[11px]" style={{ color: "var(--muted)" }}>target {lowerIsBetter ? "<" : ""}{dash(target, (x) => `${unit === "₹" ? "₹" : ""}${x}${unit === "%" ? "%" : ""}`)}</div>
    </div>
  );
}

function StoreDrawer({ brandId, platform, store, onClose }: { brandId: string; platform: string; store: Store; onClose: () => void }) {
  const [products, setProducts] = useState<Product[] | null>(null);
  const [error, setError] = useState("");
  const [q, setQ] = useState("");
  const [ranks, setRanks] = useState<Map<string, Ranked>>(new Map());
  const [byRank, setByRank] = useState(false);
  const [liveOnly, setLiveOnly] = useState(true);
  const [rankVersion, setRankVersion] = useState(0);
  useEffect(() => {
    apiGet<RankResp>(`/api/seller/locations/ranking?brandId=${brandId}&platform=${platform}&facilityId=${store.facilityId}&_t=${rankVersion}`)
      .then((r) => setRanks(new Map(r.products.map((p) => [p.productId, p])))).catch(() => setRanks(new Map()));
  }, [brandId, platform, store.facilityId, rankVersion]);
  useEffect(() => {
    apiGet<{ products: Product[] }>(`/api/seller/locations/store?brandId=${brandId}&platform=${platform}&facilityId=${store.facilityId}`)
      .then((r) => setProducts(r.products)).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load products"));
  }, [brandId, platform, store.facilityId]);
  const rankAt = (p: Product) => storeRank(ranks.get(p.productId), store.facilityId);
  const rankOf = (p: Product) => { const r = rankAt(p); return r?.rank == null ? Infinity : r.rank + (r.adOnly ? 1e6 : 0); };
  const isLive = (p: Product) => { const s = p.status?.toUpperCase(); return s === "ACTIVE" || s === "TRIAL"; };
  const live = (products ?? []).filter(isLive), ranked = live.filter((p) => rankAt(p)?.rank != null).length;
  const areaDate = live.map(rankAt).find((r) => r?.scope === "area")?.date;
  const filtered = (products ?? []).filter((p) => (!liveOnly || isLive(p)) && (!q || `${p.name} ${p.upc ?? ""} ${p.itemId ?? ""} ${p.productId}`.toLowerCase().includes(q.toLowerCase())));
  const shown = byRank ? [...filtered].sort((a, b) => rankOf(a) - rankOf(b)) : filtered;
  return (
    <div className="fixed inset-0 z-50 flex justify-end" style={{ background: "rgba(0,0,0,.45)" }} role="dialog" aria-modal="true" aria-label={store.name} onClick={onClose}>
      <div className="h-full w-full max-w-[1100px] overflow-y-auto p-5" style={{ background: "var(--surface)" }} onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-start gap-3">
          <div className="mr-auto">
            <h2 className="text-[17px] font-semibold">{store.name}</h2>
            <p className="text-[12px]" style={{ color: "var(--muted)" }}>{store.city}{store.servingWarehouse ? ` · served from ${store.servingWarehouse}` : ""} · {store.active} active · {store.trial} trial · {store.inactive} inactive · {store.eligible} eligible</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="rounded-lg p-2"><X size={18} /></button>
        </div>
        <div className="mb-3 flex flex-wrap gap-2">
          <input className={field} style={fieldStyle} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search product, UPC, item ID" aria-label="Search products" />
          <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={liveOnly} onChange={(e) => setLiveOnly(e.target.checked)} /> Live products only</label>
          <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={byRank} onChange={(e) => setByRank(e.target.checked)} /> Sort by rank</label>
          {products && <button onClick={() => csv([["Product", "Product ID", "Item ID", "UPC", "Unit", "Level", "Status", "Search rank", "Rank keyword", "Rank scope", "Avg daily units/store", "Target", "GMV", "Target", "Complaints %", "Target", "Availability %", "Target", "Assessment end"], ...shown.map((p) => [p.name, p.productId, p.itemId, p.upc, p.unit, p.level, p.status, rankAt(p)?.rank ?? null, rankAt(p)?.keyword ?? null, rankAt(p) ? `${rankAt(p)!.scope}: ${rankAt(p)!.where}` : null, p.cpd, p.cpdTarget, p.gmv, p.gmvTarget, p.complaintPct, p.complaintTarget, p.availabilityPct, p.availabilityTarget, p.periodEnd])])} className="inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-2 text-[13px]" style={fieldStyle}><Download size={14} /> CSV</button>}
        </div>
        {products && <p className="mb-3 text-[13px]"><b>{live.length}</b> live products · <span style={{ color: "var(--good-ink)" }}><b>{ranked}</b> ranked</span> · <span style={{ color: live.length - ranked ? "var(--crit)" : undefined }}><b>{live.length - ranked}</b> not ranked</span> <span style={{ color: "var(--muted)" }}>{areaDate ? `in this store's area search (${areaDate})` : `in ${store.city} city search · area not checked yet`}</span></p>}
        <RankCheck brandId={brandId} platform={platform} facilityId={store.facilityId} onDone={() => setRankVersion((v) => v + 1)} />
        {error && <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>}
        {!products && !error && <p className="py-10 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>}
        {products && !!products.length && !shown.length && <Empty text="No products match." />}
        {products && !products.length && <Empty text="No products listed at this dark store in the last refresh." />}
        {!!shown.length && (
          <div className="overflow-x-auto rounded-card border" style={card}>
            <table className="w-full min-w-[900px] text-[13px]">
              <thead><tr style={{ color: "var(--muted)" }}>{["Product", "Level", "Search rank", "Avg daily units / store", "GMV", "Complaints", "Availability", "Assessment", "Status"].map((h) => <th key={h} className="whitespace-nowrap px-3 py-3 text-left text-[12px] font-medium">{h}</th>)}</tr></thead>
              <tbody>{shown.map((p) => (
                <tr key={p.productId} className="border-t align-top" style={{ borderColor: "var(--border)" }}>
                  <td className="px-3 py-3">
                    <div className="flex gap-3">
                      {p.imageUrl ? <img src={p.imageUrl} alt="" className="h-11 w-11 rounded-lg object-cover" /> : <div className="h-11 w-11 rounded-lg" style={{ background: "var(--surface-2)" }} />}
                      <div><div className="font-medium">{p.name}</div><div className="text-[11px]" style={{ color: "var(--muted)" }}>UPC {p.upc ?? "—"} · Item {p.itemId ?? "—"} · PID {p.productId}{p.unit ? ` · ${p.unit}` : ""}</div></div>
                    </div>
                  </td>
                  <td className="px-3 py-3"><span className="rounded-md border px-2 py-0.5 text-[11px] font-semibold" style={{ borderColor: "var(--border)" }}>{p.level ?? "—"}</span></td>
                  <td className="px-3 py-3"><StoreRankCell r={rankAt(p)} /></td>
                  <td className="px-3 py-3"><Metric value={p.cpd} target={p.cpdTarget} /></td>
                  <td className="px-3 py-3"><Metric value={p.gmv} target={p.gmvTarget} unit="₹" /></td>
                  <td className="px-3 py-3"><Metric value={p.complaintPct} target={p.complaintTarget} unit="%" lowerIsBetter /></td>
                  <td className="px-3 py-3"><Metric value={p.availabilityPct} target={p.availabilityTarget} unit="%" /></td>
                  <td className="whitespace-nowrap px-3 py-3 text-[12px]" style={{ color: "var(--muted)" }}>{p.periodStart && p.periodEnd ? `${p.periodStart} → ${p.periodEnd}` : "—"}</td>
                  <td className="px-3 py-3 text-[12px] font-semibold" style={{ color: p.flags.inactive ? "var(--crit)" : "var(--good-ink)" }}>{p.status ?? "—"}</td>
                </tr>))}</tbody>
            </table>
          </div>
        )}
        <p className="mt-3 text-[12px]" style={{ color: "var(--muted)" }}>From Blinkit Seller Hub › Location analytics. A product meets the sales goal by either units or value. Red = below target.</p>
      </div>
    </div>
  );
}

function LocationsView({ brandId, platform, meta, version }: { brandId: string; platform: string; meta: SellerMeta; version: number }) {
  const [data, setData] = useState<Resp | null>(null);
  const [error, setError] = useState("");
  const [city, setCity] = useState<number | "all">("all");
  const [filter, setFilter] = useState<Filter>("all");
  const [band, setBand] = useState<ActiveBand>("any");
  const [sort, setSort] = useState<StoreSort>("activeDesc");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<Store | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    setData(null); setError("");
    apiGet<Resp>(`/api/seller/locations?brandId=${brandId}&platform=${platform}&_t=${version}`).then(setData).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load location analytics"));
  }, [brandId, platform, version]);

  const stores = useMemo(() => (data?.stores ?? []).filter((s) => {
    if (city !== "all" && s.cityId !== city) return false;
    if (!inBand(s.active, band)) return false;
    if (q && !`${s.name} ${s.city} ${s.servingWarehouse ?? ""}`.toLowerCase().includes(q.toLowerCase())) return false;
    if (filter === "live") return s.active + s.trial > 0;
    if (filter === "notLive") return s.active + s.trial === 0;
    if (filter === "lowAvailability") return s.issues.lowAvailability > 0;
    if (filter === "inactive") return s.inactive > 0 || s.issues.inactive > 0;
    if (filter === "eligible") return s.eligible > 0;
    return true;
  }).sort((a, b) => sort === "name" ? a.name.localeCompare(b.name) : sort === "activeAsc" ? a.active - b.active || a.name.localeCompare(b.name) : b.active - a.active || a.name.localeCompare(b.name)), [data, city, filter, band, sort, q]);

  async function refresh() {
    setRefreshing(true); setNote(null);
    try { const r = await apiPost<{ message: string }>(`/api/seller/locations/refresh?brandId=${brandId}&platform=${platform}`); setNote({ ok: true, text: r.message }); }
    catch (e) { setNote({ ok: false, text: e instanceof ApiError ? e.message : "Could not start the refresh" }); }
    finally { setRefreshing(false); }
  }

  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-10 text-center text-[13px]" style={{ color: "var(--muted)" }}>Loading…</p>;
  const refreshButton = (
    <button disabled={refreshing || meta.connection?.status !== "CONNECTED"} onClick={refresh} className="inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-2 text-[13px] disabled:opacity-50" style={fieldStyle}>
      {refreshing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Refresh location data
    </button>
  );
  const noteLine = note && <p className="text-[13px]" style={{ color: note.ok ? "var(--good-ink)" : "var(--crit)" }}>{note.text}</p>;
  if (!data.totals) return (
    <div className="space-y-3">
      <Empty text="No location data yet. QCP reads Blinkit Seller Hub › Location analytics every night for every city you sell in. Press Refresh to load it now (takes a few minutes)." />
      <div className="flex justify-center">{refreshButton}</div>{noteLine}
    </div>
  );
  const t = data.totals;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <p className="mr-auto text-[12px]" style={{ color: "var(--muted)" }}>As of {data.snapshotDate}{data.previousDate ? ` · compared with ${data.previousDate}` : ""} · refreshes every night</p>
        {refreshButton}
      </div>
      {noteLine}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-3 xl:grid-cols-6">
        <Stat label="Cities" value={n(t.cities)} sub="where you have products" />
        <Stat label="Dark stores live" value={`${n(t.liveStores)} / ${n(t.darkstores)}`} sub="stores with an active or trial product" />
        <Stat label="Active product listings" value={n(t.active)} sub={`${n(t.trial)} in trial`} />
        <Stat label="Inactive" value={n(t.inactive)} tone={t.inactive ? "var(--crit)" : undefined} />
        <Stat label="Eligible, not launched" value={n(t.eligible)} tone={t.eligible ? "var(--warn)" : undefined} sub="ready to expand" />
        <Stat label="Availability below target" value={n(t.lowAvailability)} tone={t.lowAvailability ? "var(--crit)" : undefined} sub="product × store" />
      </div>

      <div className="flex gap-2 overflow-x-auto pb-1">
        <button onClick={() => setCity("all")} className="whitespace-nowrap rounded-full border px-3 py-1.5 text-[12px] font-semibold" style={city === "all" ? { background: "var(--accent)", color: "var(--plane)", borderColor: "var(--accent)" } : fieldStyle}>All cities</button>
        {data.cities.map((c) => (
          <button key={c.cityId} onClick={() => setCity(c.cityId)} className="whitespace-nowrap rounded-full border px-3 py-1.5 text-[12px]" style={city === c.cityId ? { background: "var(--accent)", color: "var(--plane)", borderColor: "var(--accent)" } : fieldStyle}>
            {c.name} · {c.active}{c.activeChange ? <span style={{ color: city === c.cityId ? undefined : c.activeChange > 0 ? "var(--good-ink)" : "var(--crit)" }}> ({c.activeChange > 0 ? "+" : ""}{c.activeChange})</span> : null}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        <select className={field} style={fieldStyle} value={filter} onChange={(e) => setFilter(e.target.value as Filter)} aria-label="Filter dark stores">{FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <select className={field} style={fieldStyle} value={band} onChange={(e) => setBand(e.target.value as ActiveBand)} aria-label="Filter by active products">{ACTIVE_BANDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <select className={field} style={fieldStyle} value={sort} onChange={(e) => setSort(e.target.value as StoreSort)} aria-label="Sort dark stores">{STORE_SORTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <input className={field + " min-w-[220px]"} style={fieldStyle} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search dark store or warehouse" aria-label="Search dark stores" />
        <button onClick={() => csv([["City", "Dark store", "Facility ID", "Serving warehouse", "Active", "Trial", "Inactive", "Eligible", "Availability below target", "Below sales target"], ...stores.map((s) => [s.city, s.name, s.facilityId, s.servingWarehouse, s.active, s.trial, s.inactive, s.eligible, s.issues.lowAvailability, s.issues.belowSales])])} className="inline-flex items-center gap-1.5 rounded-[9px] border px-3 py-2 text-[13px]" style={fieldStyle}><Download size={14} /> CSV</button>
        <span className="self-center text-[12px]" style={{ color: "var(--muted)" }}>{stores.length} dark stores</span>
      </div>

      {stores.length ? (
        <div className="overflow-x-auto rounded-card border" style={card}>
          <table className="w-full min-w-[860px] text-[13px]">
            <thead><tr style={{ color: "var(--muted)" }}>{["Dark store", "City", "Active", "Trial", "Inactive", "Eligible", "Availability below target", "Below sales target"].map((h) => <th key={h} className="whitespace-nowrap px-4 py-3 text-left text-[12px] font-medium">{h}</th>)}</tr></thead>
            <tbody>{stores.map((s) => (
              <tr key={s.facilityId} onClick={() => setOpen(s)} className="cursor-pointer border-t" style={{ borderColor: "var(--border)" }}>
                <td className="px-4 py-3"><span className="font-medium underline decoration-dashed underline-offset-4">{s.name}</span>{s.servingWarehouse && <div className="text-[11px]" style={{ color: "var(--muted)" }}>{s.servingWarehouse}</div>}</td>
                <td className="px-4">{s.city}</td>
                <td className="tnum px-4 font-semibold">{s.active}</td><td className="tnum px-4">{s.trial}</td>
                <td className="tnum px-4" style={{ color: s.inactive ? "var(--crit)" : undefined }}>{s.inactive}</td>
                <td className="tnum px-4" style={{ color: s.eligible ? "var(--warn)" : undefined }}>{s.eligible}</td>
                <td className="tnum px-4" style={{ color: s.issues.lowAvailability ? "var(--crit)" : undefined }}>{s.issues.lowAvailability || "—"}</td>
                <td className="tnum px-4">{s.issues.belowSales || "—"}</td>
              </tr>))}</tbody>
          </table>
        </div>
      ) : <Empty text="No dark stores match these filters." />}
      <RankingSection brandId={brandId} platform={platform} cityId={city} version={version} />
      {open && <StoreDrawer brandId={brandId} platform={platform} store={open} onClose={() => setOpen(null)} />}
    </div>
  );
}

function LocationsTabs(ctx: { brandId: string; platform: string; meta: SellerMeta; version: number }) {
  const [view, setView] = useState<"stores" | "plan" | "sales">("stores");
  // Instamart has no Location analytics feed; its dark stores come from the store-level sales report.
  if (ctx.platform === "instamart") return <StoreSales brandId={ctx.brandId} platform={ctx.platform} version={ctx.version} />;
  return (
    <div className="space-y-4">
      <div className="flex gap-1 border-b" style={{ borderColor: "var(--border)" }}>
        {([["stores", "Dark stores"], ["sales", "Store sales"], ["plan", "Action plan"]] as const).map(([k, l]) => (
          <button key={k} onClick={() => setView(k)} className="-mb-px border-b-2 px-3 py-2 text-[13px] font-semibold" style={{ borderColor: view === k ? "var(--accent)" : "transparent", color: view === k ? undefined : "var(--muted)" }}>{l}</button>
        ))}
      </div>
      {view === "stores" ? <LocationsView {...ctx} /> : view === "sales" ? <StoreSales brandId={ctx.brandId} platform={ctx.platform} version={ctx.version} /> : <ActionPlan brandId={ctx.brandId} platform={ctx.platform} />}
    </div>
  );
}

export default function SellerLocationsPage() {
  return (
    <SellerShell title="Locations" subtitle={(p) => p === "instamart" ? "Sales of every city and dark store you sell in." : "Every city and dark store you sell in, and which products are live, inactive or ready to launch."}>
      {(ctx) => <LocationsTabs {...ctx} />}
    </SellerShell>
  );
}
