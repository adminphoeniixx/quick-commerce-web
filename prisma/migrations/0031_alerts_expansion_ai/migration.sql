-- Alerts (rules, digest, dedupe), dark store action plan (ExpansionRun/Action) and the LLM call log (AiCall).

-- Additive only. Rollback: prisma/migrations/0031_alerts_expansion_ai/down.sql (new enum values stay).



CREATE TYPE "AlertSeverity" AS ENUM ('info', 'warning', 'critical');

ALTER TYPE "AlertType" ADD VALUE 'AVAILABILITY_DROP';

ALTER TYPE "AlertType" ADD VALUE 'RANK_DROP';

ALTER TYPE "AlertType" ADD VALUE 'AD_SPEND_SPIKE';

ALTER TYPE "AlertType" ADD VALUE 'DELIST_RISK';

ALTER TABLE "Alert" ADD COLUMN     "acknowledgedAt" TIMESTAMP(3),
ADD COLUMN     "acknowledgedBy" BIGINT,
ADD COLUMN     "brandId" BIGINT,
ADD COLUMN     "dedupeKey" TEXT,
ADD COLUMN     "emailJobId" BIGINT,
ADD COLUMN     "entity" TEXT,
ADD COLUMN     "severity" "AlertSeverity" NOT NULL DEFAULT 'warning',
ADD COLUMN     "title" TEXT NOT NULL DEFAULT '';

ALTER TABLE "AlertRule" ADD COLUMN     "cooldownMinutes" INTEGER NOT NULL DEFAULT 1440,
ADD COLUMN     "lastEvaluatedAt" TIMESTAMP(3),
ADD COLUMN     "name" TEXT NOT NULL DEFAULT '',
ADD COLUMN     "recipients" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE "ExpansionRun" (
    "id" BIGSERIAL NOT NULL,
    "orgId" BIGINT NOT NULL,
    "brandId" BIGINT NOT NULL,
    "platformId" INTEGER NOT NULL,
    "snapshotDate" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "counts" JSONB,
    "atStake" DOUBLE PRECISION,
    "aiMode" TEXT,
    "model" TEXT,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "ExpansionRun_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ExpansionAction" (
    "id" BIGSERIAL NOT NULL,
    "runId" BIGINT NOT NULL,
    "orgId" BIGINT NOT NULL,
    "brandId" BIGINT NOT NULL,
    "facilityId" INTEGER NOT NULL,
    "cityName" TEXT NOT NULL,
    "storeName" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "productName" TEXT NOT NULL,
    "level" TEXT,
    "bucket" TEXT NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "atStake" DOUBLE PRECISION,
    "daysLeft" INTEGER,
    "tags" JSONB NOT NULL,
    "actions" JSONB NOT NULL,
    "metrics" JSONB NOT NULL,
    "ai" JSONB,
    "status" TEXT NOT NULL DEFAULT 'open',
    "decidedBy" BIGINT,
    "decidedAt" TIMESTAMP(3),
    "outcome" TEXT,
    "outcomeAt" TIMESTAMP(3),

    CONSTRAINT "ExpansionAction_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AiCall" (
    "id" BIGSERIAL NOT NULL,
    "orgId" BIGINT,
    "purpose" TEXT NOT NULL,
    "model" TEXT NOT NULL,
    "promptVersion" TEXT NOT NULL,
    "inputHash" TEXT NOT NULL,
    "promptTokens" INTEGER,
    "completionTokens" INTEGER,
    "ms" INTEGER NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiCall_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "ExpansionRun_orgId_createdAt_idx" ON "ExpansionRun"("orgId", "createdAt");

CREATE UNIQUE INDEX "ExpansionRun_brandId_platformId_snapshotDate_key" ON "ExpansionRun"("brandId", "platformId", "snapshotDate");

CREATE INDEX "ExpansionAction_runId_bucket_score_idx" ON "ExpansionAction"("runId", "bucket", "score");

CREATE INDEX "ExpansionAction_brandId_productId_facilityId_idx" ON "ExpansionAction"("brandId", "productId", "facilityId");

CREATE INDEX "AiCall_purpose_createdAt_idx" ON "AiCall"("purpose", "createdAt");

CREATE UNIQUE INDEX "Alert_dedupeKey_key" ON "Alert"("dedupeKey");

CREATE INDEX "Alert_orgId_status_idx" ON "Alert"("orgId", "status");

ALTER TABLE "ExpansionRun" ADD CONSTRAINT "ExpansionRun_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ExpansionAction" ADD CONSTRAINT "ExpansionAction_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ExpansionRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
