// Instamart Ads history. A normal sync reads only the last days of search queries and breakdowns,
// so an account whose ads stopped months ago would show none. This works out which past windows
// with ad activity were never downloaded; the next sync asks the portal for exactly those, once.
import { prisma } from "@/lib/db";

const DAY = 86400_000;
const RECENT_DAYS = 14; // every sync reads these anyway
const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
export const QUERY_DAYS = 31, BREAKDOWN_DAYS = 90, LOOKBACK_DAYS = 364; // the portal's report limits
export interface AdsBackfill { queries: string[]; breakdowns: string[] }

/** "from..to" windows of `days` days from the first ad day. The last, shorter one counts only once
 *  the ads have stopped: while they run its end moves every day and would be requested every day. */
export function backfillWindows(first: string, last: string, today: string, days: number): string[] {
  const now = Date.parse(today), end = Date.parse(last), out: string[] = [];
  const stopped = now - end > RECENT_DAYS * DAY;
  for (let from = Math.max(Date.parse(first), now - LOOKBACK_DAYS * DAY); from <= end; from += days * DAY) {
    const to = from + (days - 1) * DAY;
    if (to <= end) out.push(`${iso(from)}..${iso(to)}`);
    else if (stopped) out.push(`${iso(from)}..${iso(end)}`);
  }
  return out;
}

/** Windows still to download, or null when there is nothing to do. `seller` scopes the reports, `adsPlatformId` the ad data. */
export async function pendingBackfill(seller: { brandId: bigint; platformId: number }, adsPlatformId: number, now = new Date()): Promise<AdsBackfill | null> {
  const span = await prisma.adCampaignDaily.aggregate({
    where: { brandId: seller.brandId, platformId: adsPlatformId, OR: [{ impressions: { gt: 0 } }, { spend: { gt: 0 } }] }, _min: { date: true }, _max: { date: true },
  });
  if (!span._min.date || !span._max.date) return null;
  const range = [iso(span._min.date.getTime()), iso(span._max.date.getTime()), iso(now.getTime())] as const;
  const done = new Set((await prisma.channelReport.findMany({
    where: { ...seller, reportType: { in: ["ads_keywords", "ads_breakdown"] }, status: "SUCCESS", rangeLabel: { not: null } }, select: { rangeLabel: true },
  })).map((r) => r.rangeLabel));
  const queries = backfillWindows(...range, QUERY_DAYS).filter((w) => !done.has(w));
  const breakdowns = backfillWindows(...range, BREAKDOWN_DAYS).filter((w) => ["keyword", "product", "city"].some((d) => !done.has(`${d} ${w}`)));
  return queries.length || breakdowns.length ? { queries, breakdowns } : null;
}
