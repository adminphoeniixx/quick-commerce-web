// Dedicated BullMQ worker process. Run with: npm run worker
import { Worker } from "bullmq";
import { closeRedisConnection, redisConnection } from "@/lib/queue/connection";
import { QUEUE, MAX_ATTEMPTS, type ImportJobData, type AggregationJobData, type ScheduledJobData, type GrowthJobData } from "@/lib/queue/queues";
import { processImportJob, processAggregation, processScheduledSync } from "@/lib/queue/processors";
import { prisma } from "@/lib/db";
import { logger } from "@/lib/logger";
import { validateEnvironment } from "@/lib/env";
import { cleanupExpiredImports } from "@/lib/ingest/cleanup";
import { recoverSchedules } from "@/lib/connections/scheduler";
import { runBrowserSync } from "@/lib/connections/sync";
import { processBidApply } from "@/lib/ads/bids";
import { registerGrowthSweep, runGrowthResearch, runGrowthSweep } from "@/lib/ads/growth-lifecycle";
import { learnFromHistory } from "@/lib/ads/growth-history";
import { computeMarketInsights } from "@/lib/ads/market-learning";
import { runAgentSearch, type WebScrapeJob } from "@/lib/ads/web-research";
import { registerSessionKeepalive, runSessionKeepalive } from "@/lib/connections/keepalive";
import { LOCATIONS_JOB, registerLocationSweep, runLocationSweep } from "@/lib/seller/location-sweep";
import { processReportsJob, registerReportJobs, REPORT_CONCURRENCY, REPORT_JOB_TIMEOUT_MS } from "@/lib/reports/service";
import { smtpConfig, verifySmtp } from "@/lib/mailer";

validateEnvironment();

const connection = redisConnection();
const importConcurrency = Number(process.env.IMPORT_CONCURRENCY ?? 4);

const importWorker = new Worker<ImportJobData>(
  QUEUE.IMPORT,
  async (job) => processImportJob(BigInt(job.data.importJobId)),
  { connection, concurrency: importConcurrency },
);

const aggWorker = new Worker<AggregationJobData>(
  QUEUE.AGGREGATION,
  async (job) => processAggregation(BigInt(job.data.orgId), BigInt(job.data.brandId)),
  { connection, concurrency: 2 },
);

const schedWorker = new Worker<ScheduledJobData>(
  QUEUE.SCHEDULED,
  async (job) => job.data.bidsBrandId
    ? processBidApply(BigInt(job.data.bidsOrgId!), BigInt(job.data.bidsBrandId), job.data.attempt ?? 0)
    : job.data.connectionId
    ? runBrowserSync(BigInt(job.data.connectionId), job.data.trigger ?? "manual", job.data.opts ?? (job.data.ranges ? { ranges: job.data.ranges, catalog: false } : {}))
    : processScheduledSync(BigInt(job.data.scheduleId!)),
  { connection, concurrency: 1 },
);

// Sales-growth research (LLM agents, minutes long) and the hourly lifecycle sweep.
const growthWorker = new Worker<GrowthJobData>(
  QUEUE.GROWTH,
  async (job) => job.data.sweep
    ? runGrowthSweep()
    : job.data.scrapeBrandId
    ? runAgentSearch(job.data as WebScrapeJob)
    : job.data.learnBrandId
    ? computeMarketInsights(BigInt(job.data.learnOrgId!), BigInt(job.data.learnBrandId)).then(() => learnFromHistory(BigInt(job.data.learnOrgId!), BigInt(job.data.learnBrandId!)))
    : runGrowthResearch(BigInt(job.data.planId!), job.attemptsMade + 1 >= (job.opts.attempts ?? 1)),
  { connection, concurrency: Number(process.env.GROWTH_CONCURRENCY ?? 2), lockDuration: 10 * 60_000 },
);
// Blinkit session keep-alive + nightly Location analytics: their own queue so they never delay a user's "Sync now".
const keepaliveWorker = new Worker(QUEUE.KEEPALIVE, (job) => job.name === LOCATIONS_JOB ? runLocationSweep() : runSessionKeepalive(), { connection, concurrency: 1, lockDuration: 5 * 60_000 });
keepaliveWorker.on("failed", (job, err) => logger.error("worker.keepalive_failed", { queueJobId: job?.id, error: err }));

// Reports: generation + SMTP email (retries with exponential backoff; permanent errors are not retried),
// the per-minute report scheduler and hourly report maintenance. Status lives in ReportRun/EmailJob/TaskJob.
const reportsWorker = new Worker(QUEUE.REPORTS, (job) => processReportsJob(job.name, job.data ?? {}),
  { connection, concurrency: REPORT_CONCURRENCY, lockDuration: Math.max(60_000, REPORT_JOB_TIMEOUT_MS + 60_000) });
reportsWorker.on("failed", (job, err) => logger.error("worker.reports_failed", { queueJobId: job?.id, name: job?.name, attemptsMade: job?.attemptsMade, error: err.message.slice(0, 200) }));

growthWorker.on("failed", (job, err) => logger.error("worker.growth_failed", { queueJobId: job?.id, attemptsMade: job?.attemptsMade, error: err }));

// Dead-letter handling: mark the ImportJob DEAD_LETTERED on the final failed attempt.
importWorker.on("failed", async (job, err) => {
  if (!job) return;
  const final = job.attemptsMade >= (job.opts.attempts ?? MAX_ATTEMPTS);
  try {
    await prisma.importJob.update({
      where: { id: BigInt(job.data.importJobId) },
      data: { status: final ? "DEAD_LETTERED" : "RETRY_SCHEDULED", attempts: job.attemptsMade, error: err.message.slice(0, 500) },
    });
  } catch { /* ignore */ }
  logger.error("worker.import_failed", { queueJobId: job.id, attemptsMade: job.attemptsMade, attempts: job.opts.attempts, error: err });
});
importWorker.on("completed", (job) => logger.info("worker.import_completed", { queueJobId: job.id }));
aggWorker.on("failed", (job, err) => logger.error("worker.aggregation_failed", { queueJobId: job?.id, error: err }));

for (const w of [importWorker, aggWorker, schedWorker, growthWorker, keepaliveWorker, reportsWorker]) {
  w.on("error", (e) => logger.error("worker.error", { error: e }));
}

logger.info("worker.ready", { importConcurrency, aggregationConcurrency: 2, scheduledConcurrency: 1 });
registerGrowthSweep().then((ok) => logger.info("worker.growth_sweep_registered", { ok })).catch((error) => logger.error("worker.growth_sweep_register_failed", { error }));
registerLocationSweep().then((ok) => logger.info("worker.locations_registered", { ok })).catch((error) => logger.error("worker.locations_register_failed", { error }));
registerSessionKeepalive().then((ok) => logger.info("worker.keepalive_registered", { ok })).catch((error) => logger.error("worker.keepalive_register_failed", { error }));
registerReportJobs().then((ok) => logger.info("worker.reports_registered", { ok, concurrency: REPORT_CONCURRENCY })).catch((error) => logger.error("worker.reports_register_failed", { error }));
// Optional SMTP check at start (no email sent): a wrong host/password shows up in the logs right away.
if (smtpConfig() && process.env.SMTP_VERIFY_ON_START !== "false") verifySmtp().then((r) => (r.ok ? logger.info("worker.smtp_ok") : logger.error("worker.smtp_check_failed", { code: r.code, message: r.message })));
else if (!smtpConfig()) logger.warn("worker.smtp_not_configured", { effect: process.env.REPORT_EMAIL_DRY_RUN === "true" ? "report emails run in dry-run mode" : "report emails will fail until SMTP_* is set" });
recoverSchedules().then((count) => logger.info("worker.schedules_recovered", { count })).catch((error) => logger.error("worker.schedule_recovery_failed", { error }));

const cleanupEveryMs = Number(process.env.IMPORT_CLEANUP_INTERVAL_MS ?? 6 * 60 * 60 * 1000);
const cleanupTimer = setInterval(() => cleanupExpiredImports().catch(error => logger.error("import.cleanup_unhandled", { error })), cleanupEveryMs);
cleanupTimer.unref();
cleanupExpiredImports().catch(error => logger.error("import.cleanup_unhandled", { error }));

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return; stopping = true;
  clearInterval(cleanupTimer);
  logger.info("worker.shutdown_started", { signal });
  const forceTimer = setTimeout(() => { logger.error("worker.shutdown_timeout", { signal }); process.exit(1); }, Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 30000));
  forceTimer.unref();
  // close() waits for the jobs in progress to finish; anything cut off is recovered on next start.
  await Promise.allSettled([importWorker.close(), aggWorker.close(), schedWorker.close(), growthWorker.close(), keepaliveWorker.close(), reportsWorker.close()]);
  await prisma.$disconnect();
  await closeRedisConnection();
  clearTimeout(forceTimer);
  logger.info("worker.shutdown_complete", { signal });
  process.exit(0);
}
process.on("unhandledRejection", (reason) => logger.error("worker.unhandled_rejection", { error: reason instanceof Error ? reason : String(reason) }));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
