ALTER TABLE "members" ALTER COLUMN "phone" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "members" ADD COLUMN "anonymized_at" timestamp with time zone;