UPDATE "member_identities" AS "mi"
SET "tenant_id" = "m"."tenant_id"
FROM "members" AS "m"
WHERE "m"."id" = "mi"."member_id" AND "mi"."tenant_id" IS NULL;--> statement-breakpoint
ALTER TABLE "member_identities" ALTER COLUMN "tenant_id" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "member_identities_tenant_provider_user_key" ON "member_identities" USING btree ("tenant_id","provider","provider_user_id");