"use client";
// Instamart views for the Orders and Inventory pages. The Brand Portal exports no order lines and no
// stock on hand: orders come from its Sales Dashboard (daily brand totals), Instamart shares no stock,
// so Inventory estimates possible stock-outs from sales; product images can also be set by hand (ImageEditor).
import { useEffect, useState } from "react";
import { Card } from "@/components/Card";
import { Kpi } from "@/components/ads/AdsShell";
import { Empty, field, fieldStyle, type SellerMeta } from "@/components/seller/SellerShell";
import { DateRangeFilter, type DateSelection } from "@/components/seller/DateRangeFilter";
import { Download } from "lucide-react";
import { apiGet, apiPost, ApiError } from "@/lib/client/api";
import { fmtINR, fmtN } from "@/lib/format";

const inr = (v: number) => fmtINR(v);
const muted = { color: "var(--muted)" } as const;
const th = "py-2 font-medium";

interface Line { date: string; storeId: string; area: string | null; city: string | null; itemId: string; name: string; units: number; sales: number }
interface OrdersResp {
  from: string | null; to: string | null;
  totals: { days: number; orders: number; customers: number; sales: number; units: number; aov: number | null; daysWithOrders: number } | null;
  days: { date: string; orders: number; customers: number; sales: number; units: number }[];
  lines: Line[]; linesTotal: number; offset: number; pageSize: number;
  linesSum: { units: number; sales: number; days: number; stores: number; products: number };
}

export function InstamartOrders({ brandId, meta, version }: { brandId: string; meta: SellerMeta; version: number }) {
  const today = new Date().toISOString().slice(0, 10);
  const available = { from: meta.from ?? today, to: meta.to ?? today };
  const [dates, setDates] = useState<DateSelection>({ range: available, preset: "maximum", compare: false, comparison: null });
  const [q, setQ] = useState("");
  const [offset, setOffset] = useState(0);
  const [data, setData] = useState<OrdersResp | null>(null);
  const [error, setError] = useState("");
  useEffect(() => setDates({ range: available, preset: "maximum", compare: false, comparison: null }), [meta.from, meta.to]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setOffset(0), [q, dates.range.from, dates.range.to]);
  const params = new URLSearchParams({ brandId, platform: "instamart", from: dates.range.from, to: dates.range.to, ...(q ? { q } : {}) });
  useEffect(() => {
    const t = setTimeout(() => apiGet<OrdersResp>(`/api/seller/instamart/orders?${params}&offset=${offset}`).then((r) => { setData(r); setError(""); })
      .catch((e) => setError(e instanceof ApiError ? e.message : "Could not load orders")), 250);
    return () => clearTimeout(t);
  }, [brandId, version, q, offset, dates.range.from, dates.range.to]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error && !data) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-10 text-center text-[13px]" style={muted}>Loading…</p>;
  if (!data.totals && !data.linesTotal && !q) return <Empty text="No Instamart sales yet. Sync Instamart on the Connections page." />;
  const t = data.totals, L = data.linesSum;
  const peak = Math.max(1, ...data.days.map((d) => d.orders));
  const last = Math.min(data.offset + data.pageSize, data.linesTotal);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label="Search sales lines" className={field + " min-w-[280px]"} style={fieldStyle} placeholder="Product, item code, area, city or store" value={q} onChange={(e) => setQ(e.target.value)} />
        <DateRangeFilter value={dates} available={available} onChange={setDates} allowCompare={false} />
        <a href={`/api/seller/instamart/orders?${params}&format=csv`} className="ml-auto rounded-lg border px-3 py-2 text-[12px] font-semibold" style={{ borderColor: "var(--border)" }}><Download size={13} className="mr-1 inline" />Download CSV</a>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Sales" value={inr(L.sales)} sub={`${dates.range.from} to ${dates.range.to}`} />
        <Kpi label="Units sold" value={fmtN(L.units)} />
        <Kpi label="Days with sales" value={fmtN(L.days)} />
        <Kpi label="Dark stores" value={fmtN(L.stores)} />
        <Kpi label="Products" value={fmtN(L.products)} />
        <Kpi label="Orders" value={t ? fmtN(t.orders) : "—"} sub={t ? `Sales Dashboard, ${fmtN(t.days)} days${t.aov != null ? ` · AOV ${inr(t.aov)}` : ""}` : "Not in this range"} />
      </div>
      <Card title="Sales lines" subtitle="Instamart Sales Summary: one row per day × dark store × product">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[820px] text-[12px]">
            <thead><tr style={muted}>{["Date", "Area", "City", "Store", "Product", "Units", "Sales", "Avg price"].map((h, i) => <th key={h} className={`${th} ${i < 5 ? "text-left" : "text-right"}`}>{h}</th>)}</tr></thead>
            <tbody>{data.lines.map((r) => (
              <tr key={`${r.date}|${r.storeId}|${r.itemId}`} className="border-t" style={{ borderColor: "var(--border)" }}>
                <td className="tnum py-2">{r.date}</td><td>{r.area ?? "—"}</td><td>{r.city ?? "—"}</td><td className="tnum">{r.storeId}</td>
                <td><p className="font-medium">{r.name}</p><p className="tnum text-[11px]" style={muted}>{r.itemId}</p></td>
                <td className="tnum text-right">{fmtN(r.units)}</td><td className="tnum text-right font-semibold">{inr(r.sales)}</td>
                <td className="tnum text-right">{r.units ? inr(r.sales / r.units) : "—"}</td>
              </tr>))}</tbody>
          </table>
          {!data.lines.length && <p className="p-6 text-center text-[13px]" style={muted}>No sales lines match.</p>}
        </div>
        {data.linesTotal > data.pageSize && (
          <div className="mt-3 flex items-center justify-end gap-2 text-[12px]">
            <span style={muted}>{fmtN(data.offset + 1)}–{fmtN(last)} of {fmtN(data.linesTotal)}</span>
            <button disabled={!data.offset} onClick={() => setOffset(Math.max(0, data.offset - data.pageSize))} className="rounded-md border px-3 py-1 disabled:opacity-40" style={{ borderColor: "var(--border)" }}>Previous</button>
            <button disabled={last >= data.linesTotal} onClick={() => setOffset(data.offset + data.pageSize)} className="rounded-md border px-3 py-1 disabled:opacity-40" style={{ borderColor: "var(--border)" }}>Next</button>
          </div>
        )}
      </Card>
      {data.days.length > 0 && (
        <Card title="Orders per day" subtitle="Instamart Sales Dashboard (brand totals per day; the portal keeps about 90 days)">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] text-[12px]">
              <thead><tr style={muted}>{["Date", "Orders", "", "Customers", "Units", "Sales", "Avg order"].map((h, i) => <th key={i} className={`${th} ${i === 0 ? "text-left" : "text-right"}`}>{h}</th>)}</tr></thead>
              <tbody>{data.days.map((d) => (
                <tr key={d.date} className="border-t" style={{ borderColor: "var(--border)" }}>
                  <td className="tnum py-2">{d.date}</td>
                  <td className="tnum text-right font-semibold">{fmtN(d.orders)}</td>
                  <td className="w-40 pl-3"><div className="h-2 rounded" style={{ width: `${(d.orders / peak) * 100}%`, background: "var(--accent)", opacity: d.orders ? 1 : 0 }} /></td>
                  <td className="tnum text-right">{fmtN(d.customers)}</td><td className="tnum text-right">{fmtN(d.units)}</td>
                  <td className="tnum text-right">{inr(d.sales)}</td><td className="tnum text-right">{d.orders ? inr(d.sales / d.orders) : "—"}</td>
                </tr>))}</tbody>
            </table>
          </div>
        </Card>
      )}
      <p className="text-[11px]" style={muted}>Instamart does not share individual orders (order id, customer, basket) with brands. Sales lines are its most detailed data: units and sales per product, dark store and day.</p>
    </div>
  );
}

export function ProductImage({ src, name, size = 40 }: { src: string | null | undefined; name: string; size?: number }) {
  return src
    ? <img src={src} alt={name} width={size} height={size} loading="lazy" className="shrink-0 rounded-md border object-contain" style={{ width: size, height: size, borderColor: "var(--border)", background: "#fff" }} /> // eslint-disable-line @next/next/no-img-element
    : <div className="flex shrink-0 items-center justify-center rounded-md border text-[10px]" style={{ width: size, height: size, borderColor: "var(--border)", ...muted }}>{name.slice(0, 2).toUpperCase()}</div>;
}

interface StockoutResp {
  asOf: string | null; from?: string; windowDays: number;
  totals: { pairs: number; judged: number; flagged: number; stores: number; storesWithFlags: number; lostUnits: number; lostSales: number } | null;
  flagged: { storeId: string; area: string | null; city: string | null; itemId: string; name: string; imageUrl: string | null; sellingDays: number; units: number; sales: number; lastSold: string; silentDays: number; usualGapDays: number; lostUnits: number; lostSales: number }[];
  stores: { storeId: string; area: string | null; city: string | null; products: number; flagged: number; sales: number }[];
}

export function InstamartStock({ brandId, version }: { brandId: string; version: number }) {
  const [data, setData] = useState<StockoutResp | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    apiGet<StockoutResp>(`/api/seller/instamart/stockouts?brandId=${brandId}&platform=instamart`).then(setData).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load stock alerts"));
  }, [brandId, version]);
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-10 text-center text-[13px]" style={muted}>Loading…</p>;
  const t = data.totals;
  if (!t) return <Empty text="No Instamart sales per dark store yet. Sync Instamart on the Connections page: stock alerts are estimated from sales." />;
  return (
    <div className="space-y-4">
      <p className="rounded-lg border px-3 py-2 text-[12px]" style={{ borderColor: "var(--border)", ...muted }}>
        <b>Estimate, not a stock count.</b> Instamart does not share stock with brands. A product is flagged when it sold regularly at a dark store, then stopped selling there for much longer than usual. Based on {data.from} to {data.asOf} (latest Instamart sales data).
      </p>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="Possible stock-outs" value={fmtN(t.flagged)} sub={`of ${fmtN(t.judged)} product × store pairs with enough history`} />
        <Kpi label="Dark stores affected" value={`${fmtN(t.storesWithFlags)} / ${fmtN(t.stores)}`} />
        <Kpi label="Units possibly missed" value={fmtN(t.lostUnits)} sub="at the usual selling rate" />
        <Kpi label="Sales possibly missed" value={inr(t.lostSales)} sub="rough estimate" />
      </div>
      <Card title="Possible stock-outs" subtitle="Biggest likely loss first. Check stock or replenishment for these product × dark store pairs.">
        {!data.flagged.length ? <p className="py-6 text-center text-[13px]" style={muted}>No product has stopped selling unusually at any dark store.</p> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[860px] text-[12px]">
              <thead><tr style={muted}>{["Product", "Area", "City", "Store", "Last sold", "Silent for", "Usually sells every", "Sold in window", "Possibly missed"].map((h, i) => <th key={h} className={`${th} ${i < 4 ? "text-left" : "text-right"}`}>{h}</th>)}</tr></thead>
              <tbody>{data.flagged.map((r) => (
                <tr key={`${r.storeId}|${r.itemId}`} className="border-t" style={{ borderColor: "var(--border)" }}>
                  <td className="py-2"><div className="flex items-center gap-3"><ProductImage src={r.imageUrl} name={r.name} size={32} /><div><p className="font-medium">{r.name}</p><p className="tnum text-[11px]" style={muted}>{r.itemId}</p></div></div></td>
                  <td>{r.area ?? "—"}</td><td>{r.city ?? "—"}</td><td className="tnum">{r.storeId}</td>
                  <td className="tnum text-right">{r.lastSold}</td>
                  <td className="tnum text-right font-semibold" style={{ color: "var(--crit)" }}>{fmtN(r.silentDays)} days</td>
                  <td className="tnum text-right">{r.usualGapDays} days</td>
                  <td className="tnum text-right">{fmtN(r.units)} units · {fmtN(r.sellingDays)} days</td>
                  <td className="tnum text-right">{fmtN(r.lostUnits)} units · {inr(r.lostSales)}</td>
                </tr>))}</tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title="Dark stores" subtitle={`Products selling at each dark store in the last ${data.windowDays} days of data, and how many look out of stock`}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-[12px]">
            <thead><tr style={muted}>{["Area", "City", "Store", "Products", "Possible stock-outs", "Sales"].map((h, i) => <th key={h} className={`${th} ${i < 3 ? "text-left" : "text-right"}`}>{h}</th>)}</tr></thead>
            <tbody>{data.stores.map((s) => (
              <tr key={s.storeId} className="border-t" style={{ borderColor: "var(--border)" }}>
                <td className="py-2">{s.area ?? "—"}</td><td>{s.city ?? "—"}</td><td className="tnum">{s.storeId}</td>
                <td className="tnum text-right">{fmtN(s.products)}</td>
                <td className="tnum text-right" style={s.flagged ? { color: "var(--crit)" } : undefined}>{fmtN(s.flagged)}</td>
                <td className="tnum text-right">{inr(s.sales)}</td>
              </tr>))}</tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}

export function ImageEditor({ brandId, platform, skuCode, current, onSaved }: { brandId: string; platform: string; skuCode: string; current: string | null | undefined; onSaved: (url: string | null) => void }) {
  const [url, setUrl] = useState(current ?? "");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const save = async () => {
    setBusy(true); setMsg("");
    try {
      const r = await apiPost<{ imageUrl: string | null }>(`/api/seller/products/image?brandId=${brandId}&platform=${platform}`, { skuCode, imageUrl: url.trim() });
      onSaved(r.imageUrl); setMsg("Saved");
    } catch (e) { setMsg(e instanceof ApiError ? e.message : "Could not save the image"); }
    setBusy(false);
  };
  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px]" onClick={(e) => e.stopPropagation()}>
      <span style={muted}>Product image link</span>
      <input aria-label="Product image link" className="min-w-[320px] rounded-md border px-2 py-1" style={{ borderColor: "var(--border)", background: "var(--surface)" }} placeholder="https://… (.jpg / .png / .webp)" value={url} onChange={(e) => setUrl(e.target.value)} />
      <button disabled={busy} onClick={save} className="rounded-md px-3 py-1 font-semibold" style={{ background: "var(--accent)", color: "var(--plane)" }}>Save image</button>
      {msg && <span style={msg === "Saved" ? muted : { color: "var(--crit)" }}>{msg}</span>}
    </div>
  );
}
