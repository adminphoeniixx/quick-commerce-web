// Daily Location analytics run for every connected Blinkit seller connection, one after another,
// at night (LOCATION_ANALYTICS_CRON, default 03:30 IST). Runs on the keep-alive queue so it never
// delays a user's "Sync now".
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { queuesEnabled } from "@/lib/queue/connection";
import { keepaliveQueue } from "@/lib/queue/queues";
import { browserSupported } from "@/lib/connections/browser";
import { runBrowserSync } from "@/lib/connections/sync";

export const LOCATIONS_JOB = "location-analytics";
export const LOCATION_SYNC_OPTS = { sales: false, catalog: false, inventory: false, seo: false, locations: true } as const;

export async function runLocationSweep(): Promise<string> {
  if (!browserSupported("blinkit")) return "skipped: browser service not configured";
  const rows = await prisma.platformConnection.findMany({ where: { status: "CONNECTED", platform: { slug: "blinkit" } }, select: { id: true }, orderBy: { id: "asc" } });
  const results: string[] = [];
  for (const c of rows) {
    const r = await runBrowserSync(c.id, "locations", { ...LOCATION_SYNC_OPTS }).catch((error) => { logger.error("locations.sync_failed", { error, connectionId: c.id.toString() }); return "error"; });
    results.push(r.split(":")[0]);
  }
  logger.info("locations.sweep", { connections: rows.length, results });
  return results.join(",") || "no connections";
}

export async function registerLocationSweep(): Promise<boolean> {
  if (!queuesEnabled()) return false;
  const pattern = process.env.LOCATION_ANALYTICS_CRON ?? "0 22 * * *"; // 22:00 UTC = 03:30 IST
  const queue = keepaliveQueue();
  for (const r of await queue.getRepeatableJobs()) if (r.name === LOCATIONS_JOB && r.pattern !== pattern) await queue.removeRepeatableByKey(r.key);
  await queue.add(LOCATIONS_JOB, {}, { jobId: LOCATIONS_JOB, repeat: { pattern }, attempts: 1, removeOnComplete: { count: 30 }, removeOnFail: { count: 30 } });
  return true;
}
