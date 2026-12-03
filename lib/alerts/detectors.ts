// Alert detectors: pure functions from already-loaded data to findings. One finding = one thing that
// needs attention (an item, a store, a keyword in an area, a campaign). Thresholds come from the rule.
import type { AlertType } from "@prisma/client";

export type Severity = "info" | "warning" | "critical";
export interface Finding { type: AlertType; entity: string; title: string; severity: Severity; payload: Record<string, unknown> }

const pct = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 1000) / 10 : 0);
const median = (xs: number[]) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const money = (n: number) => `₹${Math.round(n).toLocaleString("en-IN")}`;

/** Yesterday's sales vs the median of the same weekday in the 4 weeks before. daily: date → gross. */
export function salesAnomaly(daily: Map<string, number>, day: string, cfg: { dropPct: number; minDailySales: number }, brand: string): Finding[] {
  const d = new Date(`${day}T00:00:00Z`);
  const same = [7, 14, 21, 28].map((k) => new Date(d.getTime() - k * 86_400_000).toISOString().slice(0, 10)).map((k) => daily.get(k) ?? 0);
  const base = median(same), now = daily.get(day) ?? 0;
  if (base < cfg.minDailySales) return [];
  const change = pct(now, base);
  if (change > -cfg.dropPct) return [];
  return [{ type: "SALES_ANOMALY", entity: `sales:${brand}:${day}`, severity: change <= -2 * cfg.dropPct ? "critical" : "warning",
    title: `Sales on ${day} were ${money(now)}, ${Math.abs(change)}% below a normal ${new Date(d).toLocaleDateString("en-IN", { weekday: "long", timeZone: "UTC" })} (${money(base)})`,
    payload: { day, sales: now, baseline: base, changePct: change } }];
}

export interface StockRow { itemId: string; itemName: string; warehouse: string; city: string; sellable: number; sold7d: number; sold30d: number }

/** Out of stock (was selling) and low stock (cover below N days at last week's rate). */
export function stockAlerts(rows: StockRow[], cfg: { coverDays: number }): Finding[] {
  const out: Finding[] = [];
  for (const r of rows) {
    if (r.sellable <= 0 && r.sold30d > 0) {
      out.push({ type: "STOCKOUT", entity: `stock:${r.itemId}:${r.warehouse}`, severity: "critical", title: `${r.itemName} is out of stock at ${r.warehouse} (${r.city}); it sold ${r.sold30d} in the last 30 days`, payload: { ...r } });
    } else if (r.sold7d > 0) {
      const cover = r.sellable / (r.sold7d / 7);
      if (cover < cfg.coverDays) out.push({ type: "LOW_STOCK", entity: `stock:${r.itemId}:${r.warehouse}`, severity: cover < cfg.coverDays / 2 ? "critical" : "warning",
        title: `${r.itemName} at ${r.warehouse} has ${Math.round(cover * 10) / 10} days of stock left (${r.sellable} units)`, payload: { ...r, coverDays: Math.round(cover * 10) / 10 } });
    }
  }
  return out;
}

/** More product × dark store lines below their availability target than in the previous snapshot. */
export function availabilityDrop(now: { count: number; date: string; worst: { product: string; store: string; pct: number | null }[] }, before: { count: number; date: string } | null, cfg: { minIncrease: number }, brand: string): Finding[] {
  if (!before) return [];
  const inc = now.count - before.count;
  if (inc < cfg.minIncrease) return [];
  return [{ type: "AVAILABILITY_DROP", entity: `availability:${brand}:${now.date}`, severity: inc >= 3 * cfg.minIncrease ? "critical" : "warning",
    title: `${now.count} product × dark store lines are below their availability target, up ${inc} since ${before.date}`, payload: { ...now, previous: before.count, previousDate: before.date } }];
}

export interface RankPoint { keyword: string; area: string; productId: string; product: string; rank: number | null }

/** Organic rank worse by ≥ N positions, or gone, against the previous search of the same keyword + area. */
export function rankDrops(latest: RankPoint[], previous: RankPoint[], cfg: { positions: number }): Finding[] {
  const prev = new Map(previous.map((p) => [`${p.keyword}|${p.area}|${p.productId}`, p]));
  const out: Finding[] = [];
  for (const p of latest) {
    const b = prev.get(`${p.keyword}|${p.area}|${p.productId}`);
    if (!b || b.rank == null) continue;
    const gone = p.rank == null, worse = p.rank != null && p.rank - b.rank >= cfg.positions;
    if (!gone && !worse) continue;
    out.push({ type: "RANK_DROP", entity: `rank:${p.productId}:${p.keyword}:${p.area}`, severity: gone || (p.rank ?? 99) > 10 ? "critical" : "warning",
      title: gone ? `${p.product} no longer shows for "${p.keyword}" in ${p.area} (was #${b.rank})` : `${p.product} fell from #${b.rank} to #${p.rank} for "${p.keyword}" in ${p.area}`,
      payload: { ...p, previousRank: b.rank } });
  }
  return out;
}

export interface AdDay { campaignId: string; name: string; date: string; spend: number; sales: number }

/** Latest day's spend ≥ N× the 7 days before, or ROAS below the minimum, per campaign. */
export function adSpendAlerts(days: AdDay[], cfg: { spikeMultiple: number; minSpend: number; minRoas: number }): Finding[] {
  const by = new Map<string, AdDay[]>();
  for (const d of days) (by.get(d.campaignId) ?? by.set(d.campaignId, []).get(d.campaignId)!).push(d);
  const out: Finding[] = [];
  for (const [id, list] of by) {
    list.sort((a, b) => a.date.localeCompare(b.date));
    const last = list[list.length - 1], prior = list.slice(-8, -1);
    if (!last || last.spend < cfg.minSpend) continue;
    const avg = prior.length ? prior.reduce((n, d) => n + d.spend, 0) / prior.length : 0;
    if (avg > 0 && last.spend >= cfg.spikeMultiple * avg)
      out.push({ type: "AD_SPEND_SPIKE", entity: `ads:${id}:${last.date}:spike`, severity: "warning", title: `"${last.name}" spent ${money(last.spend)} on ${last.date}, ${Math.round((last.spend / avg) * 10) / 10}× its 7-day average`, payload: { ...last, avg7d: Math.round(avg) } });
    const roas = last.spend ? last.sales / last.spend : 0;
    if (roas < cfg.minRoas)
      out.push({ type: "AD_SPEND_SPIKE", entity: `ads:${id}:${last.date}:roas`, severity: roas < cfg.minRoas / 2 ? "critical" : "warning", title: `"${last.name}" ROAS was ${Math.round(roas * 100) / 100} on ${last.date} (minimum ${cfg.minRoas}) on ${money(last.spend)} spend`, payload: { ...last, roas: Math.round(roas * 100) / 100 } });
  }
  return out;
}

export interface PricePoint { productId: string; name: string; brand: string | null; own: boolean; price: number }

/** A product's selling price moved ≥ N% between the last two searches (own and competitors). */
export function priceChanges(latest: PricePoint[], previous: PricePoint[], cfg: { changePct: number }): Finding[] {
  const prev = new Map(previous.map((p) => [p.productId, p]));
  const out: Finding[] = [];
  const seen = new Set<string>();
  for (const p of latest) {
    const b = prev.get(p.productId);
    if (!b || !b.price || seen.has(p.productId)) continue;
    seen.add(p.productId);
    const c = pct(p.price, b.price);
    if (Math.abs(c) < cfg.changePct) continue;
    out.push({ type: "PRICE_CHANGE", entity: `price:${p.productId}:${p.price}`, severity: p.own ? "warning" : "info",
      title: `${p.own ? "Your" : `Competitor${p.brand ? ` ${p.brand}` : ""}`} "${p.name}" ${c > 0 ? "raised" : "cut"} its price ${Math.abs(c)}%: ₹${b.price} → ₹${p.price}`, payload: { ...p, previousPrice: b.price, changePct: c } });
  }
  return out;
}

/** Action-plan lines that Blinkit may delist within N days. */
export function delistRisk(lines: { product: string; store: string; daysLeft: number | null; atStake: number | null }[], cfg: { withinDays: number }, brand: string, snapshot: string): Finding[] {
  const soon = lines.filter((l) => l.daysLeft != null && l.daysLeft <= cfg.withinDays);
  if (!soon.length) return [];
  const stake = soon.reduce((n, l) => n + (l.atStake ?? 0), 0);
  return [{ type: "DELIST_RISK", entity: `delist:${brand}:${snapshot}`, severity: soon.some((l) => (l.daysLeft ?? 99) <= 3) ? "critical" : "warning",
    title: `${soon.length} products may be delisted from dark stores within ${cfg.withinDays} days (${money(stake)} of sales at stake)`,
    payload: { count: soon.length, atStake: Math.round(stake), top: soon.slice(0, 10) } }];
}
