-- Instamart Ads breakdowns (AdBreakdownPeriod) and Instamart Sales Dashboard metrics (SalesInsightPeriod).
-- Additive only. Rollback: DROP TABLE "SalesInsightPeriod"; DROP TABLE "AdBreakdownPeriod";

-- CreateTable
CREATE TABLE "AdBreakdownPeriod" (
    "id" BIGSERIAL NOT NULL,
    "orgId" BIGINT NOT NULL,
    "brandId" BIGINT NOT NULL,
    "platformId" INTEGER NOT NULL,
    "campaignId" TEXT NOT NULL,
    "fromDate" DATE NOT NULL,
    "toDate" DATE NOT NULL,
    "dimension" TEXT NOT NULL,
    "dimKey" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "matchType" TEXT,
    "adProperty" TEXT,
    "impressions" INTEGER NOT NULL DEFAULT 0,
    "clicks" INTEGER NOT NULL DEFAULT 0,
    "spend" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "atc" INTEGER NOT NULL DEFAULT 0,
    "sales" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "conversions" INTEGER NOT NULL DEFAULT 0,
    "roi" DOUBLE PRECISION,
    "ecpm" DOUBLE PRECISION,
    "ecpc" DOUBLE PRECISION,
    "adRank" DOUBLE PRECISION,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdBreakdownPeriod_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SalesInsightPeriod" (
    "id" BIGSERIAL NOT NULL,
    "orgId" BIGINT NOT NULL,
    "brandId" BIGINT NOT NULL,
    "platformId" INTEGER NOT NULL,
    "fromDate" DATE NOT NULL,
    "toDate" DATE NOT NULL,
    "dimension" TEXT NOT NULL,
    "dimKey" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "sales" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "units" INTEGER NOT NULL DEFAULT 0,
    "orders" INTEGER NOT NULL DEFAULT 0,
    "customers" INTEGER NOT NULL DEFAULT 0,
    "sov" DOUBLE PRECISION,
    "marketShare" DOUBLE PRECISION,
    "ctr" DOUBLE PRECISION,
    "cvr" DOUBLE PRECISION,
    "ctrBenchmark" DOUBLE PRECISION,
    "cvrBenchmark" DOUBLE PRECISION,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SalesInsightPeriod_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AdBreakdownPeriod_brandId_platformId_toDate_idx" ON "AdBreakdownPeriod"("brandId", "platformId", "toDate");

-- CreateIndex
CREATE UNIQUE INDEX "AdBreakdownPeriod_brandId_platformId_campaignId_fromDate_to_key" ON "AdBreakdownPeriod"("brandId", "platformId", "campaignId", "fromDate", "toDate", "dimension", "dimKey");

-- CreateIndex
CREATE INDEX "SalesInsightPeriod_brandId_platformId_toDate_idx" ON "SalesInsightPeriod"("brandId", "platformId", "toDate");

-- CreateIndex
CREATE UNIQUE INDEX "SalesInsightPeriod_brandId_platformId_fromDate_toDate_dimen_key" ON "SalesInsightPeriod"("brandId", "platformId", "fromDate", "toDate", "dimension", "dimKey");

-- AddForeignKey
ALTER TABLE "AdBreakdownPeriod" ADD CONSTRAINT "AdBreakdownPeriod_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdBreakdownPeriod" ADD CONSTRAINT "AdBreakdownPeriod_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "Brand"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "AdBreakdownPeriod" ADD CONSTRAINT "AdBreakdownPeriod_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "Platform"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesInsightPeriod" ADD CONSTRAINT "SalesInsightPeriod_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesInsightPeriod" ADD CONSTRAINT "SalesInsightPeriod_brandId_fkey" FOREIGN KEY ("brandId") REFERENCES "Brand"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SalesInsightPeriod" ADD CONSTRAINT "SalesInsightPeriod_platformId_fkey" FOREIGN KEY ("platformId") REFERENCES "Platform"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
