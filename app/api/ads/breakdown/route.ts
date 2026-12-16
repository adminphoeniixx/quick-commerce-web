// Instamart Ads breakdowns (keyword/placement, product, city) for one synced period, and the
// Instamart Sales Dashboard metrics (SOV, market share, CTR, CVR) for the selected range.
import { handler, ok, BadRequest } from "@/lib/http";
import { adsScope } from "@/lib/ads/queries";
import { adBreakdown, salesInsights, periodParam, BREAKDOWN_DIMENSIONS, type BreakdownDimension } from "@/lib/insights/queries";
import { dateRange } from "@/lib/channels/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const scope = await adsScope(req);
  const dimension = scope.url.searchParams.get("dimension") ?? "keyword";
  if (!(BREAKDOWN_DIMENSIONS as readonly string[]).includes(dimension)) throw BadRequest("dimension must be keyword, product or city");
  const [breakdown, sales] = await Promise.all([
    adBreakdown(scope, dimension as BreakdownDimension, periodParam(scope.url), { campaignId: scope.url.searchParams.get("campaignId") ?? undefined }),
    salesInsights(scope.orgId, scope.brandId, dateRange(scope.url), periodParam(scope.url, "window")),
  ]);
  return ok({ breakdown, sales });
});
