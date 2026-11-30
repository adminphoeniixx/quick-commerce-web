-- Background tasks, generated reports and SMTP report emails (lib/tasks, lib/reports, lib/mailer).
-- Additive only: new enums/tables, new nullable or defaulted columns on ReportSchedule, one enum value.
-- Rollback: prisma/migrations/0029_task_report_email/down.sql

-- CreateEnum
CREATE TYPE "TaskStatus" AS ENUM ('pending', 'queued', 'running', 'completed', 'failed', 'retrying', 'cancelled', 'permanently_failed');

-- CreateEnum
CREATE TYPE "ReportRunStatus" AS ENUM ('queued', 'generating', 'completed', 'failed', 'expired', 'deleted');

-- CreateEnum
CREATE TYPE "EmailStatus" AS ENUM ('queued', 'sending', 'sent', 'failed', 'retrying', 'permanently_failed');

-- AlterEnum
ALTER TYPE "ReportFormat" ADD VALUE 'CSV';

-- AlterTable
ALTER TABLE "ReportSchedule" ADD COLUMN     "bcc" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "cc" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "createdBy" BIGINT,
ADD COLUMN     "endAt" TIMESTAMP(3),
ADD COLUMN     "lastRunKey" TEXT,
ADD COLUMN     "lastStatus" TEXT,
ADD COLUMN     "nextRunAt" TIMESTAMP(3),
ADD COLUMN     "scheduleType" TEXT NOT NULL DEFAULT 'custom',
ADD COLUMN     "startAt" TIMESTAMP(3),
ADD COLUMN     "timezone" TEXT NOT NULL DEFAULT 'Asia/Kolkata',
ADD COLUMN     "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
ADD COLUMN     "updatedBy" BIGINT;

-- CreateTable
CREATE TABLE "ReportRun" (
    "id" BIGSERIAL NOT NULL,
    "orgId" BIGINT NOT NULL,
    "brandId" BIGINT,
    "reportId" BIGINT,
    "scheduleId" BIGINT,
    "taskJobId" BIGINT,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "periodStart" TIMESTAMP(3) NOT NULL,
    "periodEnd" TIMESTAMP(3) NOT NULL,
    "timezone" TEXT NOT NULL,
    "filters" JSONB,
    "format" "ReportFormat" NOT NULL,
    "status" "ReportRunStatus" NOT NULL DEFAULT 'queued',
    "fileKey" TEXT,
    "fileName" TEXT,
    "fileSize" INTEGER,
    "rowCount" INTEGER,
    "summary" JSONB,
    "partial" BOOLEAN NOT NULL DEFAULT false,
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "createdBy" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),

    CONSTRAINT "ReportRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TaskJob" (
    "id" BIGSERIAL NOT NULL,
    "orgId" BIGINT,
    "userId" BIGINT,
    "name" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "input" JSONB,
    "status" "TaskStatus" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "dependsOnId" BIGINT,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "durationMs" INTEGER,
    "nextRetryAt" TIMESTAMP(3),
    "errorCode" TEXT,
    "errorMessage" TEXT,
    "retryable" BOOLEAN,
    "result" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TaskJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "EmailJob" (
    "id" BIGSERIAL NOT NULL,
    "orgId" BIGINT,
    "reportRunId" BIGINT,
    "taskJobId" BIGINT,
    "idempotencyKey" TEXT NOT NULL,
    "to" JSONB NOT NULL,
    "cc" JSONB NOT NULL DEFAULT '[]',
    "bcc" JSONB NOT NULL DEFAULT '[]',
    "subject" TEXT NOT NULL,
    "attachmentName" TEXT,
    "attachmentSize" INTEGER,
    "status" "EmailStatus" NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "messageId" TEXT,
    "smtpResponse" TEXT,
    "errorCode" TEXT,
    "failureReason" TEXT,
    "nextRetryAt" TIMESTAMP(3),
    "sentAt" TIMESTAMP(3),
    "failedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmailJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReportRun_idempotencyKey_key" ON "ReportRun"("idempotencyKey");

-- CreateIndex
CREATE INDEX "ReportRun_orgId_createdAt_idx" ON "ReportRun"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "ReportRun_status_expiresAt_idx" ON "ReportRun"("status", "expiresAt");

-- CreateIndex
CREATE UNIQUE INDEX "TaskJob_idempotencyKey_key" ON "TaskJob"("idempotencyKey");

-- CreateIndex
CREATE INDEX "TaskJob_status_updatedAt_idx" ON "TaskJob"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "TaskJob_orgId_createdAt_idx" ON "TaskJob"("orgId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "EmailJob_idempotencyKey_key" ON "EmailJob"("idempotencyKey");

-- CreateIndex
CREATE INDEX "EmailJob_status_updatedAt_idx" ON "EmailJob"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "EmailJob_orgId_createdAt_idx" ON "EmailJob"("orgId", "createdAt");

-- CreateIndex
CREATE INDEX "ReportSchedule_enabled_nextRunAt_idx" ON "ReportSchedule"("enabled", "nextRunAt");

-- AddForeignKey
ALTER TABLE "ReportRun" ADD CONSTRAINT "ReportRun_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReportRun" ADD CONSTRAINT "ReportRun_reportId_fkey" FOREIGN KEY ("reportId") REFERENCES "Report"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReportRun" ADD CONSTRAINT "ReportRun_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "ReportSchedule"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TaskJob" ADD CONSTRAINT "TaskJob_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailJob" ADD CONSTRAINT "EmailJob_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmailJob" ADD CONSTRAINT "EmailJob_reportRunId_fkey" FOREIGN KEY ("reportRunId") REFERENCES "ReportRun"("id") ON DELETE SET NULL ON UPDATE CASCADE;
