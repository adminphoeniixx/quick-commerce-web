// After a Location analytics refresh, re-check the dark-store areas the seller checked recently, so
// the area ranks on the Locations page stay as fresh as the store data. Same blinkit.com search
// budget as people and agents (lib/seo/search-budget.ts), always leaving one run for people, and at
// most AUTO_AREAS stores per refresh. Each store reuses its last area and keywords.
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { searchAllowed, searchRunsToday } from "@/lib/seo/search-budget";
import { searchPauseMessage } from "@/lib/connections/guard";

export const AUTO_AREAS = 2;
export const RECENT_DAYS = 7;

export interface AreaRerun { facilityId: number; location: string; keywords: string[] }

/** Pure: the newest run per store (location + its keywords), newest stores first, at most `max`. */
export function pickAreaReruns(rows: { facilityId: number | null; location: string | null; city: string; keyword: string; observedAt: Date }[], max = AUTO_AREAS): AreaRerun[] {
  const latest = new Map<number, { at: number; location: string; keywords: Set<string> }>();
  for (const r of rows) {
    if (r.facilityId == null) continue;
    const at = r.observedAt.getTime(), cur = latest.get(r.facilityId);
    if (!cur || at > cur.at) latest.set(r.facilityId, { at, location: r.location || r.city, keywords: new Set([r.keyword]) });
    else if (at === cur.at) cur.keywords.add(r.keyword);
  }
  return [...latest].sort((a, b) => b[1].at - a[1].at).slice(0, max)
    .map(([facilityId, v]) => ({ facilityId, location: v.location, keywords: [...v.keywords].slice(0, 10) }));
}

/** Runs the reruns one after another on the connection (one Blinkit sync at a time). */
export async function rerunRecentAreaRanks(connectionId: bigint) {
  const c = await prisma.platformConnection.findUnique({ where: { id: connectionId } });
  if (!c || searchPauseMessage(c)) return [];
  const rows = await prisma.searchListingObservation.findMany({
    where: { brandId: c.brandId, platformId: c.platformId, facilityId: { not: null }, observedAt: { gte: new Date(Date.now() - RECENT_DAYS * 86_400_000) } },
    select: { facilityId: true, location: true, city: true, keyword: true, observedAt: true },
  });
  const { runBrowserSync } = await import("@/lib/connections/sync");
  const done: string[] = [];
  for (const r of pickAreaReruns(rows)) {
    const allowed = searchAllowed({ location: r.location, runsToday: await searchRunsToday(c.brandId, c.platformId), reserve: 1 });
    if (!allowed.ok) { logger.info("area_rank.rerun_skipped", { facilityId: r.facilityId, reason: allowed.reason }); break; }
    const out = await runBrowserSync(c.id, "manual", { sales: false, catalog: false, inventory: false, seo: false, search: { ...r } })
      .catch((error) => { logger.error("area_rank.rerun_failed", { error, facilityId: r.facilityId }); return "error"; });
    done.push(`${r.facilityId}:${out.split(":")[0]}`);
  }
  return done;
}
