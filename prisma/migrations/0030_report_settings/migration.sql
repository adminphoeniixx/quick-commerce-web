-- Org-wide default report recipients (admin setting). Additive only.
-- Rollback: DROP TABLE "ReportSettings"; then delete the 0030 row from _prisma_migrations.
CREATE TABLE "ReportSettings" (
    "id" BIGSERIAL NOT NULL,
    "orgId" BIGINT NOT NULL,
    "to" JSONB NOT NULL DEFAULT '[]',
    "cc" JSONB NOT NULL DEFAULT '[]',
    "bcc" JSONB NOT NULL DEFAULT '[]',
    "updatedBy" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ReportSettings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ReportSettings_orgId_key" ON "ReportSettings"("orgId");
ALTER TABLE "ReportSettings" ADD CONSTRAINT "ReportSettings_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
