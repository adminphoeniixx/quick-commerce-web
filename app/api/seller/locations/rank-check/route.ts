// "Check rank" for one dark store: searches blinkit.com with the delivery location set to the
// store's area, for keywords taken from the store's live products, and saves the results tagged
// with the store (SearchListingObservation.facilityId). Shares the blinkit.com search budget
// (lib/seo/search-budget.ts) with the SEO page and the agents.
// GET  ?facilityId → suggested area, keywords and whether a run is allowed today.
// POST { facilityId, location, keywords } → starts the run (progress: /api/connections/:id/sync/progress).
import { z } from "zod";
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest, parseBody } from "@/lib/http";
import { assertCsrf, requireSession } from "@/lib/auth/session";
import { requirePermission } from "@/lib/rbac/authorize";
import { sellerScope } from "@/lib/channels/queries";
import { writeAudit } from "@/lib/audit";
import { queuesEnabled } from "@/lib/queue/connection";
import { scheduledQueue } from "@/lib/queue/queues";
import { browserSupported } from "@/lib/connections/browser";
import { runBrowserSync } from "@/lib/connections/sync";
import { pauseMessage, searchPauseMessage } from "@/lib/connections/guard";
import { searchAllowed, searchRunsToday, TOP_KEYWORDS } from "@/lib/seo/search-budget";
import { productKeywords, storeArea } from "@/lib/seller/locations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LIVE = ["ACTIVE", "TRIAL"];

async function store(scope: Awaited<ReturnType<typeof sellerScope>>, facilityId: number) {
  const where = { brandId: scope.brandId, platformId: scope.platformId };
  const s = await prisma.sellerLocationStore.findFirst({ where: { ...where, facilityId }, orderBy: { snapshotDate: "desc" } });
  if (!s) throw BadRequest("Dark store not found in the latest location data");
  const [city, products, connection] = await Promise.all([
    prisma.sellerLocationCity.findFirst({ where: { ...where, snapshotDate: s.snapshotDate, cityId: s.cityId }, select: { cityName: true } }),
    prisma.sellerLocationProduct.findMany({ where: { ...where, snapshotDate: s.snapshotDate, facilityId }, select: { name: true, status: true } }),
    prisma.platformConnection.findFirst({ where, include: { platform: true } }),
  ]);
  const live = products.filter((p) => LIVE.includes(p.status?.toUpperCase() ?? ""));
  return { s, city: city?.cityName ?? "", live, connection };
}

const facility = (raw: unknown) => {
  const v = String(raw ?? "");
  if (!/^\d{1,9}$/.test(v)) throw BadRequest("facilityId is required");
  return Number(v);
};

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "inventory:read");
  const { s, city, live, connection } = await store(scope, facility(scope.url.searchParams.get("facilityId")));
  const location = storeArea(s.name, city);
  const allowed = searchAllowed({ location, runsToday: await searchRunsToday(scope.brandId, scope.platformId) });
  return ok({
    facilityId: s.facilityId, store: s.name, city, location, liveProducts: live.length,
    keywords: productKeywords(live.map((p) => p.name), TOP_KEYWORDS),
    allowed: allowed.ok, reason: allowed.ok ? null : allowed.reason,
    connectionId: connection?.id.toString() ?? null,
    paused: connection ? pauseMessage(connection) ?? searchPauseMessage(connection) : null,
  });
});

const schema = z.object({
  facilityId: z.union([z.string(), z.number()]),
  location: z.string().trim().min(3).max(80),
  keywords: z.array(z.string().trim().toLowerCase().min(2).max(60)).min(1).max(TOP_KEYWORDS),
});

export const POST = handler(async (req) => {
  assertCsrf(req);
  const session = await requireSession(req);
  const scope = await sellerScope(req, "inventory:read");
  await requirePermission(session, scope.orgId, "integration:create");
  const body = await parseBody(req, schema);
  const { s, connection } = await store(scope, facility(body.facilityId));
  if (!connection || !browserSupported(connection.platform.slug)) throw BadRequest("Connect Blinkit (seller panel) on the Connections page first");
  const paused = pauseMessage(connection) ?? searchPauseMessage(connection);
  if (paused) throw BadRequest(paused);
  const allowed = searchAllowed({ location: body.location, runsToday: await searchRunsToday(scope.brandId, scope.platformId) });
  if (!allowed.ok) throw BadRequest(allowed.reason);
  const keywords = [...new Set(body.keywords)];
  const opts = { sales: false, catalog: false, inventory: false, seo: false, search: { keywords, location: body.location, facilityId: s.facilityId } };
  const since = Date.now();
  if (queuesEnabled()) await scheduledQueue().add("connection-sync", { connectionId: connection.id.toString(), trigger: "manual", opts }, { attempts: 1 });
  else void runBrowserSync(connection.id, "manual", opts);
  await writeAudit({ userId: session.userId, orgId: scope.orgId, action: "seller.store_rank_check", target: connection.id.toString(), meta: { facilityId: s.facilityId, location: body.location, keywords } });
  return ok({ connectionId: connection.id.toString(), since, facilityId: s.facilityId, location: body.location, keywords });
});
