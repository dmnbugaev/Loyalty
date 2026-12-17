ALTER TABLE "verification_challenges" DROP CONSTRAINT "verification_challenges_purpose";--> statement-breakpoint
ALTER TABLE "verification_challenges" DROP CONSTRAINT "verification_challenges_scope";--> statement-breakpoint
ALTER TABLE "redemption_requests" ALTER COLUMN "employee_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_purpose" CHECK ("verification_challenges"."purpose" in ('redemption', 'registration', 'pos'));--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_scope" CHECK (("verification_challenges"."purpose" = 'redemption' and "verification_challenges"."redemption_request_id" is not null and "verification_challenges"."registration_request_id" is null)
        or ("verification_challenges"."purpose" = 'registration' and "verification_challenges"."registration_request_id" is not null and "verification_challenges"."redemption_request_id" is null)
        or ("verification_challenges"."purpose" = 'pos' and "verification_challenges"."redemption_request_id" is null and "verification_challenges"."registration_request_id" is null));