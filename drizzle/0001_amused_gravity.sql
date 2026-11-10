CREATE TABLE "identity_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"provider_user_id" text NOT NULL,
	"provider_username" text,
	"phone" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"pairing_code" text NOT NULL,
	"member_id" uuid,
	"reviewed_by" uuid,
	"review_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewed_at" timestamp with time zone,
	CONSTRAINT "identity_requests_provider" CHECK ("identity_requests"."provider" in ('telegram', 'max')),
	CONSTRAINT "identity_requests_status" CHECK ("identity_requests"."status" in ('pending', 'approved', 'rejected')),
	CONSTRAINT "identity_requests_phone_format" CHECK ("identity_requests"."phone" ~ '^7[0-9]{10}$')
);
--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD COLUMN "code_encrypted" text;--> statement-breakpoint
ALTER TABLE "identity_requests" ADD CONSTRAINT "identity_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_requests" ADD CONSTRAINT "identity_requests_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "identity_requests" ADD CONSTRAINT "identity_requests_reviewed_by_employees_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."employees"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "identity_requests_tenant_status_idx" ON "identity_requests" USING btree ("tenant_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "identity_requests_pairing_key" ON "identity_requests" USING btree ("pairing_code");