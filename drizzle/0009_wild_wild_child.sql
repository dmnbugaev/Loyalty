ALTER TABLE "verification_challenges" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD COLUMN "delivery_error" text;