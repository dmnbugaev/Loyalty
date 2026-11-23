ALTER TABLE "moysklad_products" ADD COLUMN "group_name" text;--> statement-breakpoint
ALTER TABLE "purchases" ADD COLUMN "basket" jsonb;--> statement-breakpoint
ALTER TABLE "redemption_requests" ADD COLUMN "purchase_id" uuid;--> statement-breakpoint
ALTER TABLE "redemption_requests" ADD CONSTRAINT "redemption_requests_purchase_id_purchases_id_fk" FOREIGN KEY ("purchase_id") REFERENCES "public"."purchases"("id") ON DELETE set null ON UPDATE no action;