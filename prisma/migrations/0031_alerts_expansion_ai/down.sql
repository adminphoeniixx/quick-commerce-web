-- Manual rollback of 0031 (run by hand, then delete the 0031 row from _prisma_migrations).
-- New AlertType values stay (Postgres cannot drop enum values); they are harmless unused.
DROP TABLE IF EXISTS "ExpansionAction";
DROP TABLE IF EXISTS "ExpansionRun";
DROP TABLE IF EXISTS "AiCall";
DROP INDEX IF EXISTS "Alert_dedupeKey_key";
DROP INDEX IF EXISTS "Alert_orgId_status_idx";
ALTER TABLE "Alert" DROP COLUMN IF EXISTS "acknowledgedAt", DROP COLUMN IF EXISTS "acknowledgedBy", DROP COLUMN IF EXISTS "brandId",
  DROP COLUMN IF EXISTS "dedupeKey", DROP COLUMN IF EXISTS "emailJobId", DROP COLUMN IF EXISTS "entity", DROP COLUMN IF EXISTS "severity", DROP COLUMN IF EXISTS "title";
ALTER TABLE "AlertRule" DROP COLUMN IF EXISTS "cooldownMinutes", DROP COLUMN IF EXISTS "lastEvaluatedAt", DROP COLUMN IF EXISTS "name",
  DROP COLUMN IF EXISTS "recipients", DROP COLUMN IF EXISTS "updatedAt";
DROP TYPE IF EXISTS "AlertSeverity";
