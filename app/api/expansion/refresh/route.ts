// Rebuild the action plan from the latest location snapshot now (background; poll GET /api/expansion).
import { handler, ok } from "@/lib/http";
import { assertCsrf } from "@/lib/auth/session";
import { sellerScope } from "@/lib/channels/queries";
import { rateLimit } from "@/lib/ratelimit";
import { queuesEnabled } from "@/lib/queue/connection";
import { reportsQueue } from "@/lib/queue/queues";
import { buildExpansionPlan } from "@/lib/expansion/service";
import { logger } from "@/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const POST = handler(async (req) => {
  assertCsrf(req);
  const scope = await sellerScope(req, "inventory:update");
  await rateLimit(`expansion-refresh:${scope.brandId}`, 6, 3600);
  const data = { orgId: scope.orgId.toString(), brandId: scope.brandId.toString(), platformId: scope.platformId };
  if (queuesEnabled()) await reportsQueue().add("expansion-build", data, { jobId: `expansion-${scope.brandId}-${Date.now()}`, attempts: 2 });
  else void buildExpansionPlan(scope.orgId, scope.brandId, scope.platformId).catch((e) => logger.error("expansion.build_failed", { error: (e as Error).message }));
  return ok({ queued: true }, { status: 202 });
});
