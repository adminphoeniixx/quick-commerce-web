-- Seller Hub Location analytics snapshots. New tables only.
CREATE TABLE "SellerLocationCity" (
  "id" BIGSERIAL PRIMARY KEY,
  "orgId" BIGINT NOT NULL,
  "brandId" BIGINT NOT NULL,
  "platformId" INTEGER NOT NULL,
  "snapshotDate" DATE NOT NULL,
  "cityId" INTEGER NOT NULL,
  "cityName" TEXT NOT NULL,
  "active" INTEGER NOT NULL DEFAULT 0,
  "trial" INTEGER NOT NULL DEFAULT 0,
  "inactive" INTEGER NOT NULL DEFAULT 0,
  "eligible" INTEGER NOT NULL DEFAULT 0,
  "darkstores" INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX "SellerLocationCity_brandId_platformId_snapshotDate_cityId_key" ON "SellerLocationCity"("brandId", "platformId", "snapshotDate", "cityId");
CREATE INDEX "SellerLocationCity_brandId_snapshotDate_idx" ON "SellerLocationCity"("brandId", "snapshotDate");

CREATE TABLE "SellerLocationStore" (
  "id" BIGSERIAL PRIMARY KEY,
  "orgId" BIGINT NOT NULL,
  "brandId" BIGINT NOT NULL,
  "platformId" INTEGER NOT NULL,
  "snapshotDate" DATE NOT NULL,
  "cityId" INTEGER NOT NULL,
  "facilityId" INTEGER NOT NULL,
  "name" TEXT NOT NULL,
  "servingWarehouse" TEXT,
  "active" INTEGER NOT NULL DEFAULT 0,
  "trial" INTEGER NOT NULL DEFAULT 0,
  "inactive" INTEGER NOT NULL DEFAULT 0,
  "eligible" INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX "SellerLocationStore_snapshot_key" ON "SellerLocationStore"("brandId", "platformId", "snapshotDate", "facilityId");
CREATE INDEX "SellerLocationStore_brandId_snapshotDate_cityId_idx" ON "SellerLocationStore"("brandId", "snapshotDate", "cityId");

CREATE TABLE "SellerLocationProduct" (
  "id" BIGSERIAL PRIMARY KEY,
  "orgId" BIGINT NOT NULL,
  "brandId" BIGINT NOT NULL,
  "platformId" INTEGER NOT NULL,
  "snapshotDate" DATE NOT NULL,
  "cityId" INTEGER NOT NULL,
  "facilityId" INTEGER NOT NULL,
  "productId" TEXT NOT NULL,
  "itemId" TEXT,
  "name" TEXT NOT NULL,
  "upc" TEXT,
  "unit" TEXT,
  "imageUrl" TEXT,
  "level" TEXT,
  "status" TEXT,
  "cpd" DOUBLE PRECISION,
  "cpdTarget" DOUBLE PRECISION,
  "gmv" DOUBLE PRECISION,
  "gmvTarget" DOUBLE PRECISION,
  "complaintPct" DOUBLE PRECISION,
  "complaintTarget" DOUBLE PRECISION,
  "availabilityPct" DOUBLE PRECISION,
  "availabilityTarget" DOUBLE PRECISION,
  "periodStart" TIMESTAMP(3),
  "periodEnd" TIMESTAMP(3),
  "remarks" JSONB NOT NULL
);
CREATE UNIQUE INDEX "SellerLocationProduct_snapshot_key" ON "SellerLocationProduct"("brandId", "platformId", "snapshotDate", "facilityId", "productId");
CREATE INDEX "SellerLocationProduct_brandId_snapshotDate_productId_idx" ON "SellerLocationProduct"("brandId", "snapshotDate", "productId");
