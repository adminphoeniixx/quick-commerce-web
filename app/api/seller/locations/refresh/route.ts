// "Refresh now" for Location analytics: queues a locations-only sync of the brand's Blinkit seller
// connection. Rate-limited; the nightly run (lib/seller/location-sweep.ts) covers the usual case.
import { prisma } from "@/lib/db";
import { handler, ok, BadRequest } from "@/lib/http";
import { assertCsrf, requireSession } from "@/lib/auth/session";
import { sellerScope } from "@/lib/channels/queries";
import { rateLimit } from "@/lib/ratelimit";
import { writeAudit } from "@/lib/audit";
import { queuesEnabled } from "@/lib/queue/connection";
import { scheduledQueue } from "@/lib/queue/queues";
import { browserSupported } from "@/lib/connections/browser";
import { runBrowserSync } from "@/lib/connections/sync";
import { LOCATION_SYNC_OPTS } from "@/lib/seller/location-sweep";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req) => {
  assertCsrf(req);
  const session = await requireSession(req);
  const scope = await sellerScope(req, "integration:create");
  const c = await prisma.platformConnection.findFirst({ where: { brandId: scope.brandId, platformId: scope.platformId }, include: { platform: true } });
  if (!c || !browserSupported(c.platform.slug)) throw BadRequest("Connect the Blinkit seller panel first");
  if (c.status !== "CONNECTED") throw BadRequest(`${c.platform.name} is not connected. Reconnect it on Connections.`);
  await rateLimit(`seller-locations-refresh:${scope.brandId}`, 3, 6 * 3600);
  const opts = { ...LOCATION_SYNC_OPTS };
  if (queuesEnabled()) await scheduledQueue().add("connection-sync", { connectionId: c.id.toString(), trigger: "locations", opts }, { attempts: 1 });
  else runBrowserSync(c.id, "locations", opts).catch((error) => logger.error("locations.inline_failed", { error }));
  await writeAudit({ userId: session.userId, orgId: c.orgId, action: "seller.locations_refresh", target: c.id.toString() });
  return ok({ queued: true, message: "Location analytics refresh started. It takes a few minutes." });
});
