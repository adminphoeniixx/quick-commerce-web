// After a successful Blinkit sync: rebuild the dark store action plan (location data) and re-check only
// the alert types the new data can change. Never throws into the sync.
import type { AlertType } from "@prisma/client";
import { logger } from "@/lib/logger";
import { AFTER_SYNC, evaluateAlerts } from "./evaluate";

export interface SyncDone { orgId: bigint; brandId: bigint; platformId: number; platformSlug: string; trigger: string;
  opts: { sales?: boolean; catalog?: boolean; inventory?: boolean; locations?: boolean; search?: unknown } }

export function alertTypesFor(s: SyncDone): AlertType[] {
  const kinds: string[] = [];
  if (s.platformSlug === "blinkit-ads") kinds.push("ads");
  else {
    if (s.trigger === "locations" || s.opts.locations) kinds.push("locations");
    if (s.opts.search) kinds.push("search");
    if (s.trigger !== "locations" && !s.opts.search) {
      if (s.opts.sales !== false) kinds.push("sales");
      if ((s.opts.inventory ?? s.opts.catalog) !== false) kinds.push("inventory");
    }
  }
  return [...new Set(kinds.flatMap((k) => AFTER_SYNC[k] ?? []))];
}

export async function afterSync(s: SyncDone) {
  try {
    if (s.trigger === "locations" || s.opts.locations) {
      const { buildExpansionPlan } = await import("@/lib/expansion/service");
      await buildExpansionPlan(s.orgId, s.brandId, s.platformId);
    }
    const types = alertTypesFor(s);
    if (types.length) await evaluateAlerts(s.orgId, types);
  } catch (e) {
    logger.error("alerts.after_sync_failed", { orgId: s.orgId, trigger: s.trigger, error: (e as Error).message });
  }
}
