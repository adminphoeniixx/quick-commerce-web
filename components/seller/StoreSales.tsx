"use client";
// Seller → Locations → "Store sales": sales per dark store from store-level sales exports
// (Instamart Sales Summary), with the latest customer-site check per store (instamart_keyword_rank):
// which of the brand's products the store lists, in stock or sold out, and their search rank.
import { useEffect, useMemo, useState } from "react";
import { X } from "lucide-react";
import { Empty, field, fieldStyle } from "@/components/seller/SellerShell";
import { apiGet, ApiError } from "@/lib/client/api";
import { fmtINR, fmtN, fmtDay } from "@/lib/format";

interface CheckProduct { productId: string; name: string; soldOut: boolean; rank: number; keyword: string; isAd: boolean }
interface Check { date: string; location: string | null; listed: number; inStock: number; products: CheckProduct[] }
interface Store { storeId: string; area: string | null; city: string | null; gmv: number; units: number; products: number; days: number; lastSale: string; check: Check | null }
interface Product { skuCode: string; name: string; gmv: number; units: number; days: number; lastSale: string }
interface Resp { range: { from: string; to: string } | null; totals: { stores: number; cities: number; gmv: number; units: number } | null; stores: Store[]; products: Product[]; checkedOnly: { storeId: string; city: string; check: Check }[]; storeCheck: Check | null }

const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);
const RANGES: [string, string][] = [["", "Last 30 days with data"], ["90", "Last 90 days"], ["180", "Last 180 days"], ["365", "Last 365 days"]];
const titleCase = (s: string | null) => (s ? s.replace(/\b\w/g, (c) => c.toUpperCase()) : "—");

export function StoreSales({ brandId, platform, version }: { brandId: string; platform: string; version: number }) {
  const [span, setSpan] = useState("");
  const [city, setCity] = useState("");
  const [open, setOpen] = useState<Store | null>(null);
  const [data, setData] = useState<Resp | null>(null);
  const [detail, setDetail] = useState<Resp | null>(null);
  const [error, setError] = useState("");

  const query = (extra: Record<string, string> = {}) => {
    const q = new URLSearchParams({ brandId, platform, ...extra });
    if (span) { q.set("from", daysAgo(Number(span) - 1)); q.set("to", today()); }
    return q;
  };
  useEffect(() => {
    setError("");
    apiGet<Resp>(`/api/seller/stores?${query()}`).then(setData).catch((e) => setError(e instanceof ApiError ? e.message : "Could not load store sales"));
  }, [brandId, platform, version, span]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setDetail(null);
    if (!open || !data?.range) return;
    const q = new URLSearchParams({ brandId, platform, store: open.storeId, from: data.range.from, to: data.range.to });
    apiGet<Resp>(`/api/seller/stores?${q}`).then(setDetail).catch(() => setDetail({ range: null, totals: null, stores: [], products: [], checkedOnly: [], storeCheck: null }));
  }, [open, data, brandId, platform]);

  const cities = useMemo(() => [...new Set((data?.stores ?? []).map((s) => s.city ?? ""))].filter(Boolean).sort(), [data]);
  const rows = (data?.stores ?? []).filter((s) => !city || s.city === city);

  if (error) return <p className="text-sm" style={{ color: "var(--crit)" }}>{error}</p>;
  if (!data) return <p className="py-8 text-center text-sm" style={{ color: "var(--muted)" }}>Loading…</p>;
  if (!data.range || !data.totals) return <Empty text="No store-level sales yet. Sync Instamart sales (instamart_sync) to fill this in." />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select className={field} style={fieldStyle} value={span} onChange={(e) => setSpan(e.target.value)} aria-label="Range">
          {RANGES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        <select className={field} style={fieldStyle} value={city} onChange={(e) => setCity(e.target.value)} aria-label="City">
          <option value="">All cities</option>{cities.map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}</select>
        <span className="text-[12px]" style={{ color: "var(--muted)" }}>
          {fmtDay(data.range.from)} – {fmtDay(data.range.to)} · {fmtN(data.totals.stores)} stores in {fmtN(data.totals.cities)} cities · {fmtINR(data.totals.gmv)} · {fmtN(data.totals.units)} units
        </span>
      </div>
      <p className="text-[12px]" style={{ color: "var(--muted)" }}>GMV is at MRP, as the portal reports it. Only stores with a sale in the range are listed.</p>
      {rows.length ? (
        <div className="overflow-x-auto rounded-xl border" style={{ borderColor: "var(--border)" }}>
          <table className="w-full min-w-[720px] text-[13px]">
            <thead><tr className="text-left" style={{ color: "var(--muted)" }}>
              {["Store", "Area", "City", "GMV", "Units", "Products sold", "Days with sales", "Last sale", "In stock (site check)"].map((h, i) => <th key={h} className={`px-4 py-2 font-medium ${i > 2 ? "text-right" : ""}`}>{h}</th>)}
            </tr></thead>
            <tbody>{rows.map((s) => (
              <tr key={s.storeId} onClick={() => setOpen(s)} className="cursor-pointer border-t hover:bg-[var(--surface)]" style={{ borderColor: "var(--border)" }}>
                <td className="tnum px-4 py-2">{s.storeId}</td><td className="px-4">{titleCase(s.area)}</td><td className="px-4">{titleCase(s.city)}</td>
                <td className="tnum px-4 text-right">{fmtINR(s.gmv)}</td><td className="tnum px-4 text-right">{fmtN(s.units)}</td>
                <td className="tnum px-4 text-right">{s.products}</td><td className="tnum px-4 text-right">{s.days}</td><td className="tnum px-4 text-right">{fmtDay(s.lastSale)}</td>
                <td className="tnum px-4 text-right"><CheckCell check={s.check} /></td>
              </tr>))}</tbody>
          </table>
        </div>
      ) : <Empty text="No stores in this city for the range." />}
      {data.checkedOnly.length > 0 && (
        <div className="space-y-2">
          <h3 className="text-[13px] font-semibold">Stores seen on the customer site, no sale in this range</h3>
          <div className="overflow-x-auto rounded-xl border" style={{ borderColor: "var(--border)" }}>
            <table className="w-full min-w-[560px] text-[13px]">
              <thead><tr className="text-left" style={{ color: "var(--muted)" }}>{["Store", "Checked at", "Checked on", "In stock"].map((h, i) => <th key={h} className={`px-4 py-2 font-medium ${i > 1 ? "text-right" : ""}`}>{h}</th>)}</tr></thead>
              <tbody>{data.checkedOnly.filter((c) => !city || c.city.toLowerCase() === city).map((c) => (
                <tr key={c.storeId} onClick={() => setOpen({ storeId: c.storeId, area: c.check.location, city: c.city, gmv: 0, units: 0, products: 0, days: 0, lastSale: c.check.date, check: c.check })}
                  className="cursor-pointer border-t hover:bg-[var(--surface)]" style={{ borderColor: "var(--border)" }}>
                  <td className="tnum px-4 py-2">{c.storeId}</td><td className="px-4">{c.check.location ?? "—"}</td>
                  <td className="tnum px-4 text-right">{fmtDay(c.check.date)}</td><td className="tnum px-4 text-right"><CheckCell check={c.check} /></td>
                </tr>))}</tbody>
            </table>
          </div>
        </div>)}
      {open && (
        <div className="fixed inset-y-0 right-0 z-40 w-full max-w-[520px] overflow-y-auto border-l p-5 shadow-xl" style={{ background: "var(--plane)", borderColor: "var(--border)" }}>
          <div className="flex items-start justify-between gap-3">
            <div><p className="text-[12px]" style={{ color: "var(--muted)" }}>Store {open.storeId} · {titleCase(open.city)}</p>
              <h3 className="text-lg font-semibold">{titleCase(open.area)}</h3>
              <p className="text-[12px]" style={{ color: "var(--muted)" }}>{fmtINR(open.gmv)} · {fmtN(open.units)} units · {fmtDay(data.range.from)} – {fmtDay(data.range.to)}</p></div>
            <button onClick={() => setOpen(null)} aria-label="Close"><X size={18} /></button>
          </div>
          {open.check && (
            <div className="mt-4">
              <h4 className="text-[13px] font-semibold">Customer-site check, {fmtDay(open.check.date)}{open.check.location ? ` · ${open.check.location}` : ""}</h4>
              <table className="mt-2 w-full text-[13px]">
                <thead><tr style={{ color: "var(--muted)" }}>{["Product", "Stock", "Rank", "Keyword"].map((h, i) => <th key={h} className={`py-2 font-medium ${i ? "text-right" : "text-left"}`}>{h}</th>)}</tr></thead>
                <tbody>{open.check.products.map((p) => (
                  <tr key={p.productId} className="border-t" style={{ borderColor: "var(--border)" }}>
                    <td className="max-w-[220px] py-2" title={p.productId}>{p.name}</td>
                    <td className="text-right" style={{ color: p.soldOut ? "var(--crit)" : "var(--good, var(--accent))" }}>{p.soldOut ? "Sold out" : "In stock"}</td>
                    <td className="tnum text-right">#{p.rank}{p.isAd ? " (ad)" : ""}</td><td className="text-right text-[12px]">{p.keyword}</td>
                  </tr>))}</tbody>
              </table>
              {!open.check.products.length && <p className="py-2 text-[12px]" style={{ color: "var(--muted)" }}>None of the brand's products showed up in this store's search.</p>}
            </div>)}
          {!detail ? <p className="py-6 text-center text-sm" style={{ color: "var(--muted)" }}>Loading…</p> : detail.products.length > 0 && (
            <table className="mt-4 w-full text-[13px]">
              <thead><tr style={{ color: "var(--muted)" }}>{["Product", "GMV", "Units", "Days", "Last sale"].map((h, i) => <th key={h} className={`py-2 font-medium ${i ? "text-right" : "text-left"}`}>{h}</th>)}</tr></thead>
              <tbody>{detail.products.map((p) => (
                <tr key={p.skuCode} className="border-t" style={{ borderColor: "var(--border)" }}>
                  <td className="max-w-[220px] py-2" title={p.skuCode}>{p.name}</td><td className="tnum text-right">{fmtINR(p.gmv)}</td>
                  <td className="tnum text-right">{fmtN(p.units)}</td><td className="tnum text-right">{p.days}</td><td className="tnum text-right">{fmtDay(p.lastSale)}</td>
                </tr>))}</tbody>
            </table>)}
        </div>)}
    </div>
  );
}

function CheckCell({ check }: { check: Check | null }) {
  if (!check) return <span style={{ color: "var(--muted)" }}>not checked</span>;
  if (!check.listed) return <span style={{ color: "var(--muted)" }} title={`checked ${check.date}`}>not listed</span>;
  return <span title={`checked ${check.date}`} style={{ color: check.inStock ? undefined : "var(--crit)" }}>{check.inStock}/{check.listed}</span>;
}
