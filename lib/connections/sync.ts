// Browser-connector sync: download the seller-panel reports with the saved session,
// keep every file as a ChannelReport, and load catalog + order lines into QCP.
import { prisma } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { aggregateBrand } from "@/lib/analytics/aggregate";
import { parseProductListing, parseSalesSummary, parseStockOnHand, type CatalogProduct } from "@/lib/channels/blinkit";
import { ingestCatalog, ingestInventory, ingestOrders, type ChannelCtx } from "@/lib/channels/ingest";
import { ingestAdReport, isAdReport, AD_REPORT_TYPES } from "@/lib/ads/ingest";
import { pendingBackfill } from "@/lib/ads/backfill";
import { ingestListingSeo } from "@/lib/seo/ingest";
import { ingestSalesInsights } from "@/lib/insights/ingest";
import { ingestSearch } from "@/lib/seo/search";
import { ingestLocationAnalytics } from "@/lib/seller/locations";
import { parseTabular } from "@/lib/ingest/parse";
import { getAdapter } from "@/lib/ingest/adapters";
import { ingestSales } from "@/lib/ingest/ingestSales";
import { fetchReports, type FetchedReport, type SyncOptions } from "./browser";
import { BLOCK_CODES, MIN_SCHEDULED_GAP_MS, SEARCH_BLOCK_CODES, pauseConnection, pauseMessage, pauseSearch, searchPauseMessage } from "./guard";
import { createHash } from "node:crypto";

const NEEDS_RECONNECT = new Set(["login_required"]); // blocks pause the connection instead (guard.ts)
const REPORT_LABEL: Record<string, string> = {
  product_listing: "Product list", stock_on_hand: "Stock on hand", listing_seo: "Listing SEO", search_seo: "blinkit.com search SEO", location_analytics: "Location analytics",
  ads_account: "Ad account", ads_campaigns: "Ad campaigns", ads_daily: "Daily ad performance", ads_keywords: "Keyword performance",
  ads_breakdown: "Ad breakdown (keyword, product, city)", sales_insights: "Sales dashboard (SOV, market share)", instamart_catalog: "Catalog",
};
export type SyncTrigger = "connect" | "manual" | "retry" | "scheduled" | "locations";

/** adsPlatformId: an Instamart connection stores its ad reports under the instamart-ads platform. */
async function storeReport(ctx: ChannelCtx, r: FetchedReport, trigger: SyncTrigger, searchFacilityId: number | null = null, adsPlatformId: number | null = null): Promise<{ ok: boolean; changed: boolean; orders: number; label: string }> {
  const label = REPORT_LABEL[r.type] ?? `Sales ${r.range}`;
  if (r.status !== "ok" || !r.data) {
    await prisma.channelReport.create({
      data: { ...ctx, reportType: r.type, rangeLabel: r.range, status: "FAILED", error: r.error?.slice(0, 500) ?? "Download failed", trigger },
    });
    return { ok: false, changed: false, orders: 0, label };
  }
  const file = Buffer.from(r.data, "base64");
  const contentHash = createHash("sha256").update(file).digest("hex");
  let unchanged = await prisma.channelReport.findFirst({ where: { ...ctx, reportType: r.type, rangeLabel: r.range, status: "SUCCESS", contentHash }, select: { id: true } });
  if (!unchanged) {
    // Reports imported before contentHash existed must participate in deduplication too.
    // Backfill only matching recent files, then skip this import when bytes are identical.
    const legacy = await prisma.channelReport.findMany({
      where: { ...ctx, reportType: r.type, rangeLabel: r.range, status: "SUCCESS", contentHash: null, fileData: { not: null } },
      select: { id: true, fileData: true }, orderBy: { id: "desc" }, take: 5,
    });
    for (const previous of legacy) {
      const previousHash = createHash("sha256").update(previous.fileData!).digest("hex");
      await prisma.channelReport.update({ where: { id: previous.id }, data: { contentHash: previousHash } });
      if (previousHash === contentHash) unchanged = { id: previous.id };
    }
  }
  if (unchanged) return { ok: true, changed: false, orders: 0, label };
  const report = await prisma.channelReport.create({
    data: { ...ctx, reportType: r.type, rangeLabel: r.range, status: "SUCCESS", fileName: r.fileName, fileData: file, contentHash, trigger },
  });
  try {
    if (isAdReport(r.type)) {
      const res = await ingestAdReport(adsPlatformId ? { ...ctx, platformId: adsPlatformId } : ctx, r.type, JSON.parse(file.toString("utf8")));
      await prisma.channelReport.update({
        where: { id: report.id },
        data: { rowsTotal: res.rows, rowsImported: res.rows, periodFrom: res.from ? new Date(res.from) : null, periodTo: res.to ? new Date(res.to) : null },
      });
      return { ok: true, changed: true, orders: res.rows, label };
    }
    if (r.type === "sales_insights") {
      const res = await ingestSalesInsights(ctx, JSON.parse(file.toString("utf8")));
      await prisma.channelReport.update({
        where: { id: report.id },
        data: { rowsTotal: res.rows, rowsImported: res.rows, periodFrom: new Date(res.from), periodTo: new Date(res.to) },
      });
      return { ok: true, changed: true, orders: res.rows, label };
    }
    if (r.type === "instamart_sales") {
      // Instamart Brand Portal Sales Summary (.xlsx): same adapter as a manual Instamart sales upload.
      const rows = await parseTabular(file);
      const parsed = getAdapter("instamart").parse(rows);
      const res = parsed.rows.length || parsed.errors.length
        ? await ingestSales({ orgId: ctx.orgId, brandId: ctx.brandId, platformSlug: "instamart", source: "EXCEL", fileName: r.fileName }, parsed)
        : { rowsTotal: 0, rowsOk: 0 }; // the portal sends an empty sheet for days without sales
      const [from, to] = (r.range ?? "").split("..");
      await prisma.channelReport.update({
        where: { id: report.id },
        data: { rowsTotal: res.rowsTotal, rowsImported: res.rowsOk, periodFrom: from ? new Date(from) : null, periodTo: to ? new Date(to) : null },
      });
      return { ok: true, changed: true, orders: res.rowsOk, label };
    }
    if (r.type === "instamart_catalog") {
      // Instamart My Catalog: same catalog rows as a Blinkit product listing, plus each product's image.
      const payload = JSON.parse(file.toString("utf8")) as { products: (CatalogProduct & { imageUrl?: string | null; partial?: boolean })[] };
      // A product whose attribute page did not load must not wipe the attributes saved earlier.
      const partial = payload.products.filter((p) => p.partial).map((p) => p.itemId);
      const known = new Set(partial.length ? (await prisma.channelProduct.findMany({
        where: { brandId: ctx.brandId, platformId: ctx.platformId, itemId: { in: partial } }, select: { itemId: true },
      })).map((p) => p.itemId) : []);
      const n = await ingestCatalog(ctx, payload.products.filter((p) => !known.has(p.itemId)));
      for (const p of payload.products) {
        if (p.imageUrl) await prisma.sku.updateMany({ where: { brandId: ctx.brandId, skuCode: p.itemId }, data: { imageUrl: p.imageUrl } });
      }
      await prisma.channelReport.update({ where: { id: report.id }, data: { rowsTotal: payload.products.length, rowsImported: n } });
      return { ok: true, changed: true, orders: 0, label };
    }
    if (r.type === "listing_seo" || r.type === "search_seo") {
      const payload = JSON.parse(file.toString("utf8"));
      // An Instamart stock check carries the dark store that served each area in its own payload.
      const facility = typeof payload.facilityId === "number" ? payload.facilityId : searchFacilityId;
      const res = r.type === "listing_seo" ? await ingestListingSeo(ctx, payload) : await ingestSearch(ctx, payload, facility);
      const rows = "products" in res ? res.products : res.rows;
      await prisma.channelReport.update({ where: { id: report.id }, data: { rowsTotal: rows, rowsImported: rows } });
      return { ok: true, changed: true, orders: 0, label };
    }
    if (r.type === "location_analytics") {
      const res = await ingestLocationAnalytics(ctx, JSON.parse(file.toString("utf8")));
      await prisma.channelReport.update({ where: { id: report.id }, data: { rowsTotal: res.products, rowsImported: res.products } });
      return { ok: true, changed: true, orders: 0, label };
    }
    if (r.type === "stock_on_hand") {
      const parsed = await parseStockOnHand(file);
      const res = await ingestInventory(ctx, parsed.rows, report.id, parsed.generatedAt);
      await prisma.channelReport.update({
        where: { id: report.id },
        data: { rowsTotal: parsed.rows.length + parsed.errors.length, rowsImported: res.imported, periodFrom: new Date(res.date), periodTo: new Date(res.date) },
      });
      return { ok: true, changed: true, orders: 0, label };
    }
    if (r.type === "product_listing") {
      const parsed = await parseProductListing(file);
      const n = await ingestCatalog(ctx, parsed.rows);
      await prisma.channelReport.update({ where: { id: report.id }, data: { rowsTotal: parsed.rows.length + parsed.errors.length, rowsImported: n } });
      return { ok: true, changed: true, orders: 0, label };
    }
    const parsed = await parseSalesSummary(file);
    const res = await ingestOrders(ctx, parsed.rows, report.id);
    await prisma.channelReport.update({
      where: { id: report.id },
      data: {
        rowsTotal: parsed.rows.length + parsed.errors.length, rowsImported: res.imported,
        periodFrom: res.from ? new Date(res.from) : null, periodTo: res.to ? new Date(res.to) : null,
        error: parsed.errors.length ? `${parsed.errors.length} rows skipped: ${parsed.errors[0].message}` : null,
      },
    });
    return { ok: true, changed: true, orders: res.imported, label };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await prisma.channelReport.update({ where: { id: report.id }, data: { status: "FAILED", error: `Import failed: ${message}`.slice(0, 500) } });
    logger.error("channel_report.import_failed", { reportId: report.id.toString(), error: e });
    return { ok: false, changed: false, orders: 0, label };
  }
}

/** Stores and imports fetched reports (catalog first), then refreshes dashboard rollups. */
export async function importReports(ctx: ChannelCtx, reports: FetchedReport[], trigger: SyncTrigger, searchFacilityId: number | null = null, adsPlatformId: number | null = null) {
  // Seller: catalog → inventory → sales. Ads: account (city names) → campaigns → daily → keywords.
  // SEO after sales/catalog: search SEO reads the listing snapshot (city coverage) at query time.
  const SEO_RANK: Partial<Record<FetchedReport["type"], number>> = { product_listing: 0, instamart_catalog: 0, stock_on_hand: 1, listing_seo: 3, search_seo: 4 };
  const rank = (t: FetchedReport["type"]) => isAdReport(t) ? 10 + AD_REPORT_TYPES.indexOf(t) : SEO_RANK[t] ?? 2;
  const ordered = [...reports].sort((a, b) => rank(a.type) - rank(b.type));
  const results = [];
  for (const r of ordered) results.push(await storeReport(ctx, r, trigger, searchFacilityId, adsPlatformId));
  // Ad data has no sales rollup; only seller reports change AnalyticsDaily.
  if (results.some((result, index) => result.changed && ["sales_summary", "instamart_sales", "product_listing", "instamart_catalog", "stock_on_hand"].includes(ordered[index].type))) await aggregateBrand(ctx.orgId, ctx.brandId);
  return results;
}

/** Only the public blinkit.com search step: no sales/catalog/inventory/listing data from the seller login. */
export const isPublicOnly = (o: SyncOptions) =>
  !!o.search?.keywords.length && o.sales === false && o.catalog === false && o.inventory === false && o.seo === false;

export const connectSyncMode = (hasSuccessfulReport: boolean): "full" | "recent" => hasSuccessfulReport ? "recent" : "full";

export async function runBrowserSync(connectionId: bigint, trigger: SyncTrigger, opts: SyncOptions = {}): Promise<string> {
  const c = await prisma.platformConnection.findUnique({ where: { id: connectionId }, include: { platform: true } });
  if (!c) return "skipped: connection deleted";
  // A search-only SEO sync reads the public blinkit.com storefront: it needs no seller login.
  const publicOnly = isPublicOnly(opts);
  if (c.status !== "CONNECTED" && !publicOnly) return `skipped: connection is ${c.status.toLowerCase()}`;
  // Block protection: after a block page / captcha / 429 nothing touches Blinkit until the pause ends.
  const paused = pauseMessage(c);
  if (paused) return `skipped: ${paused}`;
  if (opts.search && searchPauseMessage(c)) {
    if (publicOnly) return `skipped: ${searchPauseMessage(c)}`;
    opts = { ...opts, search: undefined };
  }
  // However often a schedule's cron fires, a scheduled sync runs at most every MIN_SCHEDULED_GAP_MS.
  if (trigger === "scheduled") {
    const recent = await prisma.syncJob.findFirst({
      where: { orgId: c.orgId, platformId: c.platformId, jobType: { endsWith: "_sync", not: "locations_sync" }, startedAt: { gte: new Date(Date.now() - MIN_SCHEDULED_GAP_MS) } },
      select: { id: true },
    });
    if (recent) return "skipped: synced recently (scheduled syncs run at most every 6 hours)";
  }

  const job = await prisma.syncJob.create({ data: { orgId: c.orgId, platformId: c.platformId, jobType: `${trigger}_sync`, status: "RUNNING", startedAt: new Date() } });
  const finish = (status: "SUCCESS" | "FAILED", error: string | null, rows = 0) =>
    prisma.syncJob.update({ where: { id: job.id }, data: { status, error, rowsIngested: rows, finishedAt: new Date() } });

  try {
    const hasSuccessfulReport = trigger === "connect" && await prisma.channelReport.findFirst({ where: { brandId: c.brandId, platformId: c.platformId, status: "SUCCESS" }, select: { id: true } });
    // Instamart: keep pulling the full year until a sales report older than 60 days has landed
    // (a first full sync can be cut short by the portal's rate limit).
    const backfilled = c.platform.slug !== "instamart" || await prisma.channelReport.findFirst({
      where: { brandId: c.brandId, platformId: c.platformId, reportType: "instamart_sales", status: "SUCCESS", periodFrom: { lt: new Date(Date.now() - 60 * 86400_000) } },
      select: { id: true },
    });
    const mode = !backfilled ? "full" : trigger === "connect" ? connectSyncMode(Boolean(hasSuccessfulReport)) : "recent";
    // Instamart: one portal login brings sales (instamart) and Instamart Ads (instamart-ads) data.
    const adsPlatformId = c.platform.slug === "instamart"
      ? (await prisma.platform.findUnique({ where: { slug: "instamart-ads" }, select: { id: true } }))?.id
      : null;
    if (adsPlatformId === undefined) throw new Error("instamart-ads platform is not set up (run migrations)");
    const adsBackfill = adsPlatformId && !opts.areas ? await pendingBackfill({ brandId: c.brandId, platformId: c.platformId }, adsPlatformId) ?? undefined : undefined;
    const out = await fetchReports(c.id, c.platform.slug, { mode, adsBackfill, ...opts });
    if (!out.ok) {
      if (NEEDS_RECONNECT.has(out.code)) {
        const msg = out.code === "login_required" ? `${c.platform.name} login expired. Click "Reconnect" to log in again.` : out.message;
        await prisma.platformConnection.update({ where: { id: c.id }, data: { status: "ERROR", lastError: msg } });
        await writeAudit({ orgId: c.orgId, action: "connection.session_lost", target: c.id.toString(), meta: { code: out.code } });
      }
      if (BLOCK_CODES.has(out.code)) await pauseConnection(c, out.code, out.message);
      await finish("FAILED", `${out.code}: ${out.message}`);
      return `failed: ${out.code}`;
    }

    // Catalog first so products carry full details before order lines reference them.
    const results = await importReports({ orgId: c.orgId, brandId: c.brandId, platformId: c.platformId }, out.reports, trigger, opts.search?.facilityId ?? null, adsPlatformId);

    const failed = results.filter((r) => !r.ok).map((r) => r.label);
    const orders = results.reduce((n, r) => n + r.orders, 0);
    const okCount = results.length - failed.length;
    // Blinkit pushed back on one step: stop everything on this site (or just the public search) for a day.
    const blockedStep = out.reports.find((r) => r.code && BLOCK_CODES.has(r.code));
    if (blockedStep) await pauseConnection(c, blockedStep.code!, blockedStep.error ?? "");
    const searchBlocked = out.reports.find((r) => r.code && SEARCH_BLOCK_CODES.has(r.code));
    if (searchBlocked) await pauseSearch(c, searchBlocked.code!);
    // Listing SEO found the seller login gone (the search part still ran): flag the connection.
    if (out.reports.some((r) => r.code === "seller_login_required"))
      await prisma.platformConnection.update({ where: { id: c.id }, data: { status: "ERROR", lastError: `${c.platform.name} login expired. Click "Reconnect" to log in again.` } });
    // A public search says nothing about the seller login, so it leaves the connection as is.
    else if (!publicOnly) await prisma.platformConnection.update({
      where: { id: c.id },
      data: okCount ? { lastVerifiedAt: new Date(), lastError: failed.length ? `Not available: ${failed.join(", ")}` : null } : { lastError: `No report could be downloaded: ${failed.join(", ")}` },
    });
    await finish(okCount ? "SUCCESS" : "FAILED", failed.length ? `Failed: ${failed.join(", ")}` : null, orders);
    logger.info("browser_sync.completed", { connectionId: c.id.toString(), reports: results.length, failed: failed.length, orders });
    // Fresh Ads data: let the growth agents learn from any new bid changes / launches in it.
    if (okCount && c.platform.slug === "blinkit-ads") await import("@/lib/ads/growth-history").then((m) => m.scheduleHistoryLearning(c.orgId, c.brandId)).catch((error) => logger.error("growth.history_schedule_failed", { error }));
    // Fresh dark-store data: refresh the area ranks the seller checked recently (runs after this sync, within the search budget).
    // Area ranks: re-checked later, not right after the long Seller Hub run (blinkit.com 429s that).
    if (okCount && trigger === "locations") void import("@/lib/seller/area-rank").then((m) => m.scheduleAreaRerun(c.id)).catch((error) => logger.error("area_rank.schedule_failed", { error }));
    // New data in: rebuild the dark store action plan (locations) and re-check the alerts this data affects.
    if (okCount) void import("@/lib/alerts/hooks").then((m) => m.afterSync({ orgId: c.orgId, brandId: c.brandId, platformId: c.platformId, platformSlug: c.platform.slug, trigger, opts }));
    return `ok: ${okCount}/${results.length} reports, ${orders} rows`;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await finish("FAILED", message.slice(0, 500));
    logger.error("browser_sync.failed", { connectionId: c.id.toString(), error: e });
    throw e;
  }
}
