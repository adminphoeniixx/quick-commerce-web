// Dark store action plan, deterministic part: every product × dark store row of the latest Location
// analytics snapshot goes into one bucket with a score, root-cause tags and suggested actions.
// Numbers come only from here; the AI specialists (agent.ts) explain and judge, never change them.
//
// Blinkit keeps a product live at a dark store only while it meets its expansion-level targets by the
// end of the assessment period (avg daily units OR value per store). Below both near the end = delist risk.

export const RISK_WINDOW_DAYS = Number(process.env.EXPANSION_RISK_DAYS ?? 14);
export const LOW_COVER_DAYS = Number(process.env.REPORT_LOW_STOCK_DAYS ?? 7);

export type Bucket = "delist_risk" | "recall" | "launch" | "leader";
export type Tag = "stock" | "visibility" | "ads" | "quality" | "low_demand";

export interface ProductRow {
  facilityId: number; cityName: string; storeName: string; productId: string; itemId: string | null; productName: string;
  level: string | null; status: string | null; cpd: number | null; cpdTarget: number | null; gmv: number | null; gmvTarget: number | null;
  complaintPct: number | null; complaintTarget: number | null; availabilityPct: number | null; availabilityTarget: number | null;
  periodEnd: Date | null; remarks: unknown;
}

export interface Signals {
  /** organic rank at this store's area (productId|facilityId): number, null = searched but not found; absent = never checked */
  areaRank?: Map<string, number | null>;
  /** stores whose area was searched: a product listed there but missing from the results is "not ranked" */
  searchedStores?: Set<number>;
  /** cities (lower-case) where an active ad campaign advertises the product (productId|city) */
  adCoverage?: Set<string>;
  /** brand has any ads data at all (otherwise "no ads" is not a signal) */
  hasAds?: boolean;
  /** days of stock cover per item in a city (itemId|city lower-case) */
  stockCover?: Map<string, number>;
}

export interface SuggestedAction { kind: "stock" | "rank_check" | "ads" | "listing" | "launch" | "watch" | "level_up"; label: string }
export interface Scored {
  bucket: Bucket; score: number; atStake: number | null; daysLeft: number | null; tags: Tag[]; actions: SuggestedAction[];
  metrics: Record<string, number | string | null>;
}

const live = (s: string | null) => ["ACTIVE", "TRIAL"].includes((s ?? "").toUpperCase());
const below = (v: number | null, t: number | null) => v != null && t != null && t > 0 && v < t;
const meets = (v: number | null, t: number | null) => v != null && t != null && t > 0 && v >= t;
const remarkText = (r: unknown) => (Array.isArray(r) ? r.map(String).join(" ") : "");
const round = (n: number, d = 2) => Math.round(n * 10 ** d) / 10 ** d;

export function daysUntil(end: Date | null, today: Date) {
  if (!end) return null;
  return Math.round((Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()) - Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) / 86_400_000);
}

/** Root causes the data can show for a weak row. */
export function rootCauses(p: ProductRow, s: Signals): Tag[] {
  const tags: Tag[] = [];
  const cover = p.itemId ? s.stockCover?.get(`${p.itemId}|${p.cityName.toLowerCase()}`) : undefined;
  if (below(p.availabilityPct, p.availabilityTarget) || (cover != null && cover < LOW_COVER_DAYS)) tags.push("stock");
  const found = s.areaRank?.get(`${p.productId}|${p.facilityId}`);
  const rk = found === undefined && s.searchedStores?.has(p.facilityId) ? null : found;
  if (rk === null || (typeof rk === "number" && rk > 10)) tags.push("visibility");
  if (s.hasAds && !s.adCoverage?.has(`${p.productId}|${p.cityName.toLowerCase()}`)) tags.push("ads");
  if (p.complaintPct != null && p.complaintTarget != null && p.complaintPct > p.complaintTarget) tags.push("quality");
  if (!tags.length) tags.push("low_demand");
  return tags;
}

const ACTION: Record<Tag, SuggestedAction> = {
  stock: { kind: "stock", label: "Send more stock to the serving warehouse; availability is below target" },
  visibility: { kind: "rank_check", label: "Not ranking in this store's area: check rank and fix title/keywords" },
  ads: { kind: "ads", label: "No ad campaign covers this city: draft a city-targeted campaign" },
  quality: { kind: "listing", label: "Complaints above target: check product quality and listing" },
  low_demand: { kind: "watch", label: "Demand is low with no clear cause: consider a promotion or accept the delist" },
};

export function scoreRow(p: ProductRow, s: Signals, today: Date): Scored | null {
  const daysLeft = daysUntil(p.periodEnd, today);
  const unitGap = p.cpdTarget ? Math.max(0, 1 - (p.cpd ?? 0) / p.cpdTarget) : 0;
  const valueGap = p.gmvTarget ? Math.max(0, 1 - (p.gmv ?? 0) / p.gmvTarget) : 0;
  const shortfall = Math.min(unitGap, valueGap); // a product passes by units OR value: the smaller gap is what is missing
  const perDayGap = p.gmvTarget != null ? Math.max(0, p.gmvTarget - (p.gmv ?? 0)) : null;
  const atStake = perDayGap != null && daysLeft != null && daysLeft > 0 ? round(perDayGap * daysLeft) : null;
  const metrics = { cpd: p.cpd, cpdTarget: p.cpdTarget, gmv: p.gmv, gmvTarget: p.gmvTarget, availabilityPct: p.availabilityPct, availabilityTarget: p.availabilityTarget, complaintPct: p.complaintPct, complaintTarget: p.complaintTarget, shortfallPct: round(shortfall * 100, 1) };
  const status = (p.status ?? "").toUpperCase();

  if (/recall|redistribution/i.test(remarkText(p.remarks))) {
    const tags = rootCauses(p, s);
    return { bucket: "recall", score: round(50 + shortfall * 50), atStake, daysLeft, tags, metrics,
      actions: [{ kind: "watch", label: "Blinkit has started a recall/redistribution here: decide to fight (stock + ads) or let it go" }, ...tags.map((t) => ACTION[t])] };
  }
  if (status === "LAUNCH_AWAITED") {
    return { bucket: "launch", score: round(p.gmvTarget ?? 0), atStake: null, daysLeft, tags: [], metrics,
      actions: [{ kind: "launch", label: "Eligible but not launched: make sure the serving warehouse has stock so Blinkit can go live" }] };
  }
  if (!live(p.status)) return null;
  const weak = below(p.cpd, p.cpdTarget) && below(p.gmv, p.gmvTarget);
  if (weak && daysLeft != null && daysLeft >= 0 && daysLeft <= RISK_WINDOW_DAYS) {
    const tags = rootCauses(p, s);
    const urgency = 1 + (RISK_WINDOW_DAYS - daysLeft) / RISK_WINDOW_DAYS; // 1 … 2
    return { bucket: "delist_risk", score: round(shortfall * 100 * urgency), atStake, daysLeft, tags, actions: tags.map((t) => ACTION[t]), metrics };
  }
  if ((meets(p.cpd, p.cpdTarget) || meets(p.gmv, p.gmvTarget)) && !below(p.availabilityPct, p.availabilityTarget)) {
    const ratio = Math.max(p.cpdTarget ? (p.cpd ?? 0) / p.cpdTarget : 0, p.gmvTarget ? (p.gmv ?? 0) / p.gmvTarget : 0);
    return { bucket: "leader", score: round(ratio * 10), atStake: null, daysLeft, tags: [], metrics,
      actions: [{ kind: "level_up", label: "Beats its target: keep stock healthy to move up a level and into more stores" }] };
  }
  return null;
}

export interface PlanLine extends Scored { row: ProductRow }

/** Scores every row; launch items get the product's average daily value in live stores of the same city. */
export function buildPlan(rows: ProductRow[], s: Signals, today: Date): PlanLine[] {
  const cityAvg = new Map<string, { sum: number; n: number }>();
  for (const r of rows) if (live(r.status) && r.gmv != null) {
    const k = `${r.productId}|${r.cityName.toLowerCase()}`, e = cityAvg.get(k) ?? { sum: 0, n: 0 };
    e.sum += r.gmv; e.n++; cityAvg.set(k, e);
  }
  const out: PlanLine[] = [];
  for (const r of rows) {
    const sc = scoreRow(r, s, today);
    if (!sc) continue;
    if (sc.bucket === "launch") {
      const a = cityAvg.get(`${r.productId}|${r.cityName.toLowerCase()}`);
      sc.score = round(a ? a.sum / a.n : 0);
      sc.metrics.cityAvgGmv = a ? round(a.sum / a.n) : null;
    }
    out.push({ ...sc, row: r });
  }
  return out.sort((a, b) => b.score - a.score);
}

export function summarize(lines: PlanLine[]) {
  const counts: Record<Bucket, number> = { delist_risk: 0, recall: 0, launch: 0, leader: 0 };
  let atStake = 0;
  for (const l of lines) { counts[l.bucket]++; if (l.bucket === "delist_risk" && l.atStake) atStake += l.atStake; }
  return { counts, atStake: round(atStake) };
}
