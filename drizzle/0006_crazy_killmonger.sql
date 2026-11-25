ALTER TABLE "members" ADD COLUMN "card_number" integer;--> statement-breakpoint
-- Backfill: sequential card numbers per tenant from 1000001, oldest member first (ADR 0010).
UPDATE "members" m
SET "card_number" = 1000000 + r.rn
FROM (
  SELECT "id", row_number() OVER (PARTITION BY "tenant_id" ORDER BY "created_at", "id") AS rn
  FROM "members"
  WHERE "card_number" IS NULL
) r
WHERE r."id" = m."id";--> statement-breakpoint
CREATE UNIQUE INDEX "members_tenant_card_number_key" ON "members" USING btree ("tenant_id","card_number");
