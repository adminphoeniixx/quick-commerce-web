-- Per-dark-store sales (Instamart Sales Summary rows: day x store x product).
-- Rollback: DROP TABLE "StoreSalesDaily";

-- CreateTable
CREATE TABLE "StoreSalesDaily" (
    "listingId" BIGINT NOT NULL,
    "storeId" TEXT NOT NULL,
    "metricDate" DATE NOT NULL,
    "areaName" TEXT,
    "city" TEXT,
    "gmv" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "unitsSold" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "StoreSalesDaily_pkey" PRIMARY KEY ("listingId","storeId","metricDate")
);

-- CreateIndex
CREATE INDEX "StoreSalesDaily_metricDate_idx" ON "StoreSalesDaily"("metricDate");

-- CreateIndex
CREATE INDEX "StoreSalesDaily_storeId_idx" ON "StoreSalesDaily"("storeId");

-- AddForeignKey
ALTER TABLE "StoreSalesDaily" ADD CONSTRAINT "StoreSalesDaily_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "PlatformListing"("id") ON DELETE CASCADE ON UPDATE CASCADE;
