// Blinkit Seller Hub "Location analytics": per city and dark store product coverage and expansion
// metrics (services/browser/blinkit_seller_locations.py). One snapshot per brand per IST day; a
// re-sync the same day replaces it. Snapshots older than KEEP_DAYS are dropped on ingest.
import { prisma } from "@/lib/db";
import type { ChannelCtx } from "@/lib/channels/ingest";

export const KEEP_DAYS = 120;

type J = Record<string, unknown>;
const num = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const int = (v: unknown) => Math.max(0, Math.round(num(v) ?? 0));
const str = (v: unknown) => (v == null || v === "" ? null : String(v));
const date = (v: unknown) => { const d = typeof v === "string" ? new Date(v) : null; return d && !Number.isNaN(d.getTime()) ? d : null; };

export interface ParsedLocations {
  cities: { cityId: number; cityName: string; active: number; trial: number; inactive: number; eligible: number; darkstores: number }[];
  stores: { cityId: number; facilityId: number; name: string; servingWarehouse: string | null; active: number; trial: number; inactive: number; eligible: number }[];
  products: {
    cityId: number; facilityId: number; productId: string; itemId: string | null; name: string; upc: string | null; unit: string | null; imageUrl: string | null;
    level: string | null; status: string | null; cpd: number | null; cpdTarget: number | null; gmv: number | null; gmvTarget: number | null;
    complaintPct: number | null; complaintTarget: number | null; availabilityPct: number | null; availabilityTarget: number | null;
    periodStart: Date | null; periodEnd: Date | null; remarks: string[];
  }[];
  failedCities: string[];
}

/** Pure: the browser service payload → rows. Malformed entries are skipped, never guessed. */
export function parseLocationAnalytics(payload: J): ParsedLocations {
  const out: ParsedLocations = { cities: [], stores: [], products: [], failedCities: [] };
  const seenStore = new Set<number>(), seenProduct = new Set<string>();
  for (const c of (payload.cities as J[] | undefined) ?? []) {
    const cityId = num(c.cityId), cityName = str(c.cityName);
    if (cityId == null || !cityName) continue;
    if (c.error) { out.failedCities.push(cityName); continue; }
    const cc = (c.counts ?? {}) as J, stores = (c.darkstores as J[] | undefined) ?? [];
    out.cities.push({ cityId, cityName, active: int(cc.active), trial: int(cc.trial), inactive: int(cc.inactive), eligible: int(cc.launch_awaited), darkstores: stores.length });
    for (const s of stores) {
      const facilityId = num(s.facilityId), name = str(s.name);
      if (facilityId == null || !name || seenStore.has(facilityId)) continue;
      seenStore.add(facilityId);
      const sc = (s.counts ?? {}) as J;
      out.stores.push({ cityId, facilityId, name, servingWarehouse: str(s.servingWarehouse), active: int(sc.active), trial: int(sc.trial), inactive: int(sc.inactive), eligible: int(sc.launch_awaited) });
      for (const p of (s.products as J[] | undefined) ?? []) {
        const productId = str(p.productId), pname = str(p.name);
        if (!productId || !pname || seenProduct.has(`${facilityId}|${productId}`)) continue;
        seenProduct.add(`${facilityId}|${productId}`);
        const m = (p.metric ?? {}) as J, t = (p.target ?? {}) as J;
        out.products.push({
          cityId, facilityId, productId, itemId: str(p.itemId), name: pname, upc: str(p.upc), unit: str(p.unit), imageUrl: str(p.imageUrl),
          level: str(p.level), status: str(p.status),
          cpd: num(m.cpd), cpdTarget: num(t.cpd), gmv: num(m.gmv), gmvTarget: num(t.gmv),
          complaintPct: num(m.complaint), complaintTarget: num(t.complaint), availabilityPct: num(m.availability), availabilityTarget: num(t.availability),
          periodStart: date(p.periodStart), periodEnd: date(p.periodEnd),
          remarks: ((p.remarks as unknown[] | undefined) ?? []).map((r) => (typeof r === "string" ? r : JSON.stringify(r))).slice(0, 5),
        });
      }
    }
  }
  return out;
}

/** IST calendar day as a UTC-midnight Date (the @db.Date convention used elsewhere). */
export function istDay(at = new Date()) {
  const d = new Date(at.getTime() + 5.5 * 3600_000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

export async function ingestLocationAnalytics(ctx: ChannelCtx, payload: J) {
  const parsed = parseLocationAnalytics(payload);
  if (!parsed.cities.length) throw new Error(parsed.failedCities.length ? `Blinkit returned no city data (${parsed.failedCities.length} cities failed)` : "Blinkit returned no city data");
  const snapshotDate = istDay(typeof payload.fetchedAt === "number" ? new Date(payload.fetchedAt * 1000) : new Date());
  const where = { brandId: ctx.brandId, platformId: ctx.platformId, snapshotDate };
  const base = { orgId: ctx.orgId, brandId: ctx.brandId, platformId: ctx.platformId, snapshotDate };
  const cutoff = new Date(snapshotDate.getTime() - KEEP_DAYS * 86_400_000);
  const old = { brandId: ctx.brandId, platformId: ctx.platformId, snapshotDate: { lt: cutoff } };
  await prisma.$transaction([
    prisma.sellerLocationProduct.deleteMany({ where }),
    prisma.sellerLocationStore.deleteMany({ where }),
    prisma.sellerLocationCity.deleteMany({ where }),
    prisma.sellerLocationCity.createMany({ data: parsed.cities.map((c) => ({ ...base, ...c })) }),
    prisma.sellerLocationStore.createMany({ data: parsed.stores.map((s) => ({ ...base, ...s })) }),
    prisma.sellerLocationProduct.createMany({ data: parsed.products.map((p) => ({ ...base, ...p })) }),
    prisma.sellerLocationProduct.deleteMany({ where: old }),
    prisma.sellerLocationStore.deleteMany({ where: old }),
    prisma.sellerLocationCity.deleteMany({ where: old }),
  ]);
  return { cities: parsed.cities.length, stores: parsed.stores.length, products: parsed.products.length, failedCities: parsed.failedCities };
}

/** Product-at-store flags the page filters on. */
export function productFlags(p: { status: string | null; availabilityPct: number | null; availabilityTarget: number | null; gmv: number | null; gmvTarget: number | null; cpd: number | null; cpdTarget: number | null }) {
  return {
    inactive: !!p.status && p.status.toUpperCase() !== "ACTIVE",
    lowAvailability: p.availabilityPct != null && p.availabilityTarget != null && p.availabilityPct < p.availabilityTarget,
    belowSales: (p.gmv != null && p.gmvTarget != null && p.gmv < p.gmvTarget) && (p.cpd == null || p.cpdTarget == null || p.cpd < p.cpdTarget),
  };
}

export interface RankObs { city: string; keyword: string; productId: string; rank: number; organicRank: number | null; isAd: boolean }
export interface ProductRank {
  productId: string; name: string; imageUrl: string | null; stores: number; liveStores: number; cities: string[];
  bestRank: number | null; bestKeyword: string | null; bestCity: string | null; avgRank: number | null; keywords: number; adOnly: boolean;
}

/**
 * Pure: our products in the chosen dark stores × blinkit.com search observations → per-product rank.
 * Search results are per city (delivery address), so a product's rank at a dark store is its rank in
 * that store's city. Organic rank wins; a product seen only as an ad reports its ad position (adOnly).
 */
export function rankProducts(
  products: { productId: string; name: string; imageUrl: string | null; status: string | null; cityName: string }[],
  obs: RankObs[],
  cityKey: (c: string) => string,
): ProductRank[] {
  const byProduct = new Map<string, { name: string; imageUrl: string | null; stores: number; liveStores: number; cities: Set<string>; keys: Set<string> }>();
  for (const p of products) {
    const e = byProduct.get(p.productId) ?? { name: p.name, imageUrl: p.imageUrl, stores: 0, liveStores: 0, cities: new Set<string>(), keys: new Set<string>() };
    const s = p.status?.toUpperCase();
    e.stores++; if (s === "ACTIVE" || s === "TRIAL") e.liveStores++;
    e.cities.add(p.cityName); e.keys.add(cityKey(p.cityName)); e.imageUrl ??= p.imageUrl;
    byProduct.set(p.productId, e);
  }
  // best (lowest) position per product × keyword × city, organic preferred over ad
  const best = new Map<string, Map<string, { pos: number; ad: boolean; keyword: string; city: string }>>();
  for (const o of obs) {
    const e = byProduct.get(o.productId);
    if (!e || !e.keys.has(cityKey(o.city))) continue;
    const ad = o.organicRank == null, pos = o.organicRank ?? o.rank, k = `${o.keyword.toLowerCase()}|${cityKey(o.city)}`;
    const m = best.get(o.productId) ?? new Map(), cur = m.get(k);
    if (!cur || (cur.ad && !ad) || (cur.ad === ad && pos < cur.pos)) m.set(k, { pos, ad, keyword: o.keyword, city: o.city });
    best.set(o.productId, m);
  }
  const out: ProductRank[] = [];
  for (const [productId, e] of byProduct) {
    const all = [...(best.get(productId)?.values() ?? [])];
    const organic = all.filter((x) => !x.ad), pool = organic.length ? organic : all;
    const top = pool.reduce<(typeof pool)[number] | null>((a, x) => (!a || x.pos < a.pos ? x : a), null);
    out.push({
      productId, name: e.name, imageUrl: e.imageUrl, stores: e.stores, liveStores: e.liveStores, cities: [...e.cities].sort(),
      bestRank: top?.pos ?? null, bestKeyword: top?.keyword ?? null, bestCity: top?.city ?? null,
      avgRank: pool.length ? Math.round((pool.reduce((n, x) => n + x.pos, 0) / pool.length) * 10) / 10 : null,
      keywords: new Set(all.map((x) => x.keyword.toLowerCase())).size, adOnly: !organic.length && !!all.length,
    });
  }
  // organic ranks first, then ad-only, then unranked
  const tier = (r: ProductRank) => (r.bestRank == null ? 2 : r.adOnly ? 1 : 0);
  return out.sort((a, b) => tier(a) - tier(b) || (a.bestRank ?? 0) - (b.bestRank ?? 0) || a.name.localeCompare(b.name));
}

// ── dark-store area rank (Locations "Check rank") ──────────────────────────────────────────

/**
 * Pure: delivery area to search from, guessed from a Blinkit dark store name.
 * "Gurugram Sector 50 ES1" + "Gurugram" → "Sector 50, Gurugram". The user can edit it before running.
 */
export function storeArea(storeName: string, cityName: string) {
  // Blinkit groups some cities into regions ("HR-NCR", "UP-NCR") that blinkit.com's location box does
  // not know; its store names start with the real city ("Gurgaon Sector 54 ES108"), so use that.
  const first = storeName.trim().split(/\s+/)[0] ?? "";
  const inName = storeName.toLowerCase().includes(cityName.trim().toLowerCase());
  const city = !inName && /^[a-z]{3,}$/i.test(first) ? first : cityName.trim();
  const cityWords = new Set(city.toLowerCase().split(/\s+/).concat(city.toLowerCase() === "gurugram" ? ["gurgaon", "ggn"] : []));
  const words = storeName.replace(/[()_\-]/g, " ").split(/\s+/).filter(Boolean)
    .filter((w) => !cityWords.has(w.toLowerCase()))
    .filter((w) => {
      if (/^(ES|DS|SS|MS|FC|DC|WH|PS)\d*$/i.test(w)) return false; // Blinkit store-type codes: ES1, DS2…
      if (/^\d+[A-Z]?$/.test(w)) return /sector|phase|block|sec/i.test(storeName); // "Sector 50" keeps its number
      return true;
    });
  const area = words.join(" ").trim();
  return area ? `${area}, ${city}` : city;
}

// Words that describe a pack rather than what a shopper types: dropped from product keywords.
const FILLER = new Set(["g", "gm", "kg", "ml", "l", "pack", "of", "x", "combo", "pcs", "smart", "snacking", "premium", "new", "best", "and", "with", "the", "for"]);

/**
 * Pure: one search keyword per product: the last two words of its name, after dropping the brand
 * words all products share, text in brackets, pack sizes and filler words.
 * "King Uncle Himalayan Pink Salt Edamame Beans" → "edamame beans", "King Uncle Trail Mix Smart Snacking" → "trail mix".
 */
export function productKeywords(names: string[], max = 10) {
  const split = (n: string) => n.toLowerCase().replace(/\([^)]*\)/g, " ").replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(Boolean);
  const all = names.map(split);
  let prefix = 0;
  if (all.length > 1) while (all.every((w) => w[prefix] && w[prefix] === all[0][prefix]) && prefix < 3) prefix++;
  const out: string[] = [];
  for (const w of all) {
    const k = w.slice(prefix).filter((x) => !/^\d/.test(x) && !FILLER.has(x)).slice(-2).join(" ");
    if (k.length >= 3 && !out.includes(k)) out.push(k);
    if (out.length >= max) break;
  }
  return out;
}

/** Pure: best position per product in a set of search observations; organic beats ad. */
export function bestRanks(obs: RankObs[]) {
  const best = new Map<string, { rank: number; adOnly: boolean; keyword: string; keywords: number }>();
  const kws = new Map<string, Set<string>>();
  for (const o of obs) {
    const ad = o.organicRank == null, pos = o.organicRank ?? o.rank, cur = best.get(o.productId);
    (kws.get(o.productId) ?? kws.set(o.productId, new Set()).get(o.productId)!).add(o.keyword.toLowerCase());
    if (!cur || (cur.adOnly && !ad) || (cur.adOnly === ad && pos < cur.rank)) best.set(o.productId, { rank: pos, adOnly: ad, keyword: o.keyword, keywords: 0 });
  }
  for (const [id, b] of best) b.keywords = kws.get(id)!.size;
  return best;
}
