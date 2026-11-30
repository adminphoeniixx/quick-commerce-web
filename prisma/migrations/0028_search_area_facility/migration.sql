-- blinkit.com search at a dark store's area (Locations "Check rank"): tag rows with the dark store.
ALTER TABLE "SearchListingObservation" ADD COLUMN "facilityId" INTEGER;
DROP INDEX "SearchListingObservation_brand_day_kw_city_product_key";
CREATE UNIQUE INDEX "SearchListingObservation_brand_day_kw_city_product_key" ON "SearchListingObservation"("brandId", "platformId", "snapshotDate", "keyword", "city", "facilityId", "productId");
CREATE INDEX "SearchListingObservation_brandId_facilityId_snapshotDate_idx" ON "SearchListingObservation"("brandId", "facilityId", "snapshotDate");
