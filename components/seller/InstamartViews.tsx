"use client";
// Instamart views for the Orders and Inventory pages. The Brand Portal exports no order lines and no
// stock on hand: orders come from its Sales Dashboard (daily brand totals), Instamart shares no stock,
// so Inventory explains that; product images are set by hand (ImageEditor).
import { useEffect, useState } from "react";
import { Card } from "@/components/Card";
import { Kpi } from "@/components/ads/AdsShell";
import { Empty } from "@/components/seller/SellerShell";
import { apiGet, apiPost, ApiError } from "@/lib/client/api";
import { fmtINR, fmtN } from "@/lib/format";

const inr = (v: number) => fmtINR(v);
const muted = { color: "var(--muted)" } as const;
const th = "py-2 font-medium";

interface OrdersResp {
  from: string | null; to: string | null;
  totals: { days: number; orders: number; customers: number; sales: number; units: number; aov: number | null; daysWithOrders: number } | null;
  days: { date: string; orders: number; customers: number; sales: number; units: number }[];
}

export function InstamartOrders({ brandId, version }: { brandId: string; version: number }) {
  const [data, setData] = useState<OrdersResp | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    apiGet<OrdersResp>(`/api/seller/instamart/orders?brandId=${brandId}&platform=instamart`).then(setData).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load orders"));
  }, [brandId, version]);
  if (error) return <p className="text-[13px]" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-10 text-center text-[13px]" style={muted}>Loading…</p>;
  const t = data.totals;
  if (!t) return <Empty text="No Instamart orders yet. Sync Instamart on the Connections page: orders come from the Brand Portal's Sales Dashboard." />;
  const peak = Math.max(1, ...data.days.map((d) => d.orders));
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Orders" value={fmtN(t.orders)} sub={`${data.from} to ${data.to}`} />
        <Kpi label="Customers" value={fmtN(t.customers)} />
        <Kpi label="Sales" value={inr(t.sales)} />
        <Kpi label="Units" value={fmtN(t.units)} />
        <Kpi label="Avg order value" value={t.aov != null ? inr(t.aov) : "—"} />
        <Kpi label="Days with orders" value={`${fmtN(t.daysWithOrders)} / ${fmtN(t.days)}`} />
      </div>
      <Card title="Orders per day" subtitle="Instamart Brand Portal › Sales Dashboard (brand totals per day)">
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
      <p className="text-[11px]" style={muted}>Instamart does not export individual orders (order id, customer, line items). These are its daily order and customer counts; sales per product and dark store are on the Sales analysis and Locations pages.</p>
    </div>
  );
}

export function ProductImage({ src, name, size = 40 }: { src: string | null | undefined; name: string; size?: number }) {
  return src
    ? <img src={src} alt={name} width={size} height={size} loading="lazy" className="shrink-0 rounded-md border object-contain" style={{ width: size, height: size, borderColor: "var(--border)", background: "#fff" }} /> // eslint-disable-line @next/next/no-img-element
    : <div className="flex shrink-0 items-center justify-center rounded-md border text-[10px]" style={{ width: size, height: size, borderColor: "var(--border)", ...muted }}>{name.slice(0, 2).toUpperCase()}</div>;
}

export function InstamartStock() {
  return (
    <div className="space-y-4">
      <Empty text="Instamart does not share stock on hand. Its Brand Portal has no inventory report, and swiggy.com blocks automated stock checks, so QCP cannot show stock per dark store for Instamart." />
      <p className="text-[12px]" style={muted}>What you can see instead: units sold per product and dark store on the Sales analysis and Locations pages. A store whose sales stop suddenly often means the product ran out there.</p>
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
