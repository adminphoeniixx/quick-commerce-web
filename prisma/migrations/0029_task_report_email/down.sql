-- Manual rollback of 0029 (run by hand, then delete the 0029 row from _prisma_migrations).
-- The ReportFormat value 'CSV' stays: Postgres cannot drop an enum value; it is harmless unused.
DROP TABLE IF EXISTS "EmailJob";
DROP TABLE IF EXISTS "TaskJob";
DROP TABLE IF EXISTS "ReportRun";
DROP INDEX IF EXISTS "ReportSchedule_enabled_nextRunAt_idx";
ALTER TABLE "ReportSchedule"
  DROP COLUMN IF EXISTS "bcc", DROP COLUMN IF EXISTS "cc", DROP COLUMN IF EXISTS "createdAt", DROP COLUMN IF EXISTS "createdBy",
  DROP COLUMN IF EXISTS "endAt", DROP COLUMN IF EXISTS "lastRunKey", DROP COLUMN IF EXISTS "lastStatus", DROP COLUMN IF EXISTS "nextRunAt",
  DROP COLUMN IF EXISTS "scheduleType", DROP COLUMN IF EXISTS "startAt", DROP COLUMN IF EXISTS "timezone", DROP COLUMN IF EXISTS "updatedAt",
  DROP COLUMN IF EXISTS "updatedBy";
DROP TYPE IF EXISTS "EmailStatus";
DROP TYPE IF EXISTS "ReportRunStatus";
DROP TYPE IF EXISTS "TaskStatus";
