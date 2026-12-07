-- Instamart Ads (partner.instamart.in) as its own ads platform: campaigns and daily performance are
-- imported by the local agent (instamart_sync) into the same AdCampaign / AdCampaignDaily tables.
-- Additive only. Rollback: DELETE FROM "Platform" WHERE slug = 'instamart-ads' (after deleting its ad rows).
INSERT INTO "Platform" ("name", "slug", "brandColor") VALUES ('Instamart Ads', 'instamart-ads', '#fc8019')
ON CONFLICT ("slug") DO NOTHING;
