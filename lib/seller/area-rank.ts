// After a Location analytics refresh, re-check the dark-store areas the seller checked recently, so
// the area ranks on the Locations page stay as fresh as the store data. Same blinkit.com search
// budget as people and agents (lib/seo/search-budget.ts), always leaving one run for people, and at
// most AUTO_AREAS stores per refresh. Each store reuses its last area and keywords.
//
// blinkit.com answered HTTP 429 when the rerun started right after the ~30 min Seller Hub location sync
// (same IP). So it now runs RERUN_DELAY_MIN later, for one store, and never within 24 h of a search 429.
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { searchAllowed, searchRunsToday } from "@/lib/seo/search-budget";
import { searchPauseMessage } from "@/lib/connections/guard";

export const AUTO_AREAS = 1;
export const RERUN_DELAY_MIN = Number(process.env.AREA_RERUN_DELAY_MIN ?? 60);
const BLOCK_WINDOW_MS = 24 * 3_600_000;

/** Pure: a search report error that means blinkit.com pushed back (rate limit / block / captcha). */
export const isSearchPushback = (error: string | null) => !!error && /\b429\b|blocked|captcha|rate.?limit/i.test(error);

/** Queues the rerun RERUN_DELAY_MIN after a location sync (one per connection per day). */
export async function scheduleAreaRerun(connectionId: bigint, now = new Date()) {
  const { queuesEnabled } = await import("@/lib/queue/connection");
  if (queuesEnabled()) {
    const { reportsQueue } = await import("@/lib/queue/queues");
    await reportsQueue().add("area-rank-rerun", { connectionId: connectionId.toString() }, {
      jobId: `area-rerun-${connectionId}-${now.toISOString().slice(0, 10)}`, delay: RERUN_DELAY_MIN * 60_000, attempts: 1, removeOnComplete: { count: 20 }, removeOnFail: { count: 20 },
    });
  } else {
    setTimeout(() => void rerunRecentAreaRanks(connectionId).catch((error) => logger.error("area_rank.rerun_failed", { error })), RERUN_DELAY_MIN * 60_000).unref();
  }
  logger.info("area_rank.rerun_scheduled", { connectionId, inMinutes: RERUN_DELAY_MIN });
}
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
  const pushback = await prisma.channelReport.findFirst({
    where: { brandId: c.brandId, platformId: c.platformId, reportType: "search_seo", status: "FAILED", createdAt: { gte: new Date(Date.now() - BLOCK_WINDOW_MS) } },
    orderBy: { createdAt: "desc" }, select: { error: true },
  });
  if (pushback && isSearchPushback(pushback.error)) { logger.info("area_rank.rerun_skipped", { reason: "blinkit.com search pushed back in the last 24 h" }); return []; }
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
