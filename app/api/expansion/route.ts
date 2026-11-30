// Dark store action plan: the latest run for the brand, its lines (filterable) and the track record.
import { prisma } from "@/lib/db";
import { handler, ok } from "@/lib/http";
import { sellerScope } from "@/lib/channels/queries";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = handler(async (req) => {
  const scope = await sellerScope(req, "inventory:read");
  const u = scope.url.searchParams;
  const where = { brandId: scope.brandId, platformId: scope.platformId };
  const run = await prisma.expansionRun.findFirst({ where, orderBy: { snapshotDate: "desc" } });
  if (!run) return ok({ run: null, lines: [], track: null });
  const bucket = u.get("bucket"), city = u.get("city"), status = u.get("status");
  const lines = await prisma.expansionAction.findMany({
    where: { runId: run.id, ...(bucket ? { bucket } : {}), ...(city ? { cityName: city } : {}), ...(status ? { status } : { status: { not: "dismissed" } }) },
    orderBy: [{ score: "desc" }, { atStake: { sort: "desc", nulls: "last" } }, { productName: "asc" }, { storeName: "asc" }], take: Math.min(500, Number(u.get("limit") ?? 200)), // stable order: ties never reshuffle
  });
  const outcomes = await prisma.expansionAction.groupBy({ by: ["outcome"], where: { brandId: scope.brandId, outcome: { not: null } }, _count: true });
  const cities = await prisma.expansionAction.findMany({ where: { runId: run.id }, distinct: ["cityName"], select: { cityName: true }, orderBy: { cityName: "asc" } });
  return ok({
    run: { id: run.id.toString(), snapshotDate: run.snapshotDate.toISOString().slice(0, 10), status: run.status, counts: run.counts, atStake: run.atStake, aiMode: run.aiMode, model: run.model, finishedAt: run.finishedAt?.toISOString() ?? null, error: run.error },
    cities: cities.map((c) => c.cityName),
    track: Object.fromEntries(outcomes.map((o) => [o.outcome!, o._count])),
    lines: lines.map((l) => ({ id: l.id.toString(), bucket: l.bucket, product: l.productName, productId: l.productId, store: l.storeName, facilityId: l.facilityId, city: l.cityName, level: l.level,
      score: l.score, atStake: l.atStake, daysLeft: l.daysLeft, tags: l.tags, actions: l.actions, metrics: l.metrics, ai: l.ai, status: l.status, outcome: l.outcome })),
  });
});
