CREATE TABLE "member_registrations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"store_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"phone" text NOT NULL,
	"last_name" text,
	"first_name" text,
	"middle_name" text,
	"status" text DEFAULT 'pending_verification' NOT NULL,
	"member_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"cancel_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_registrations_status" CHECK ("member_registrations"."status" in ('pending_verification', 'confirmed', 'cancelled', 'expired')),
	CONSTRAINT "member_registrations_phone_format" CHECK ("member_registrations"."phone" ~ '^7[0-9]{10}$'),
	CONSTRAINT "member_registrations_confirmed_member" CHECK ("member_registrations"."status" <> 'confirmed' or "member_registrations"."member_id" is not null)
);
--> statement-breakpoint
ALTER TABLE "members" DROP CONSTRAINT "members_source";--> statement-breakpoint
ALTER TABLE "verification_challenges" DROP CONSTRAINT "verification_challenges_channel";--> statement-breakpoint
ALTER TABLE "verification_challenges" ALTER COLUMN "redemption_request_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "verification_challenges" ALTER COLUMN "member_identity_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD COLUMN "registration_request_id" uuid;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD COLUMN "purpose" text DEFAULT 'redemption' NOT NULL;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD COLUMN "phone" text;--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD COLUMN "provider_message_id" text;--> statement-breakpoint
ALTER TABLE "member_registrations" ADD CONSTRAINT "member_registrations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_registrations" ADD CONSTRAINT "member_registrations_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_registrations" ADD CONSTRAINT "member_registrations_employee_id_employees_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employees"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_registrations" ADD CONSTRAINT "member_registrations_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "member_registrations_active_phone_key" ON "member_registrations" USING btree ("tenant_id","phone") WHERE status = 'pending_verification';--> statement-breakpoint
CREATE INDEX "member_registrations_status_expires_idx" ON "member_registrations" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "member_registrations_tenant_idx" ON "member_registrations" USING btree ("tenant_id","created_at");--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_registration_request_id_member_registrations_id_fk" FOREIGN KEY ("registration_request_id") REFERENCES "public"."member_registrations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "verification_challenges_registration_active_key" ON "verification_challenges" USING btree ("registration_request_id") WHERE consumed_at is null and registration_request_id is not null;--> statement-breakpoint
ALTER TABLE "members" ADD CONSTRAINT "members_source" CHECK ("members"."source" in ('miniapp_telegram', 'miniapp_max', 'website', 'admin_panel', 'cashier_panel', 'import_teyca', 'import_moysklad', 'manual'));--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_purpose" CHECK ("verification_challenges"."purpose" in ('redemption', 'registration'));--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_scope" CHECK (("verification_challenges"."purpose" = 'redemption' and "verification_challenges"."redemption_request_id" is not null and "verification_challenges"."registration_request_id" is null)
        or ("verification_challenges"."purpose" = 'registration' and "verification_challenges"."registration_request_id" is not null and "verification_challenges"."redemption_request_id" is null));--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_target" CHECK (("verification_challenges"."channel" = 'voice' and "verification_challenges"."member_identity_id" is null and "verification_challenges"."phone" is not null)
        or ("verification_challenges"."channel" in ('telegram', 'max') and "verification_challenges"."member_identity_id" is not null and "verification_challenges"."phone" is null));--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_phone_format" CHECK ("verification_challenges"."phone" is null or "verification_challenges"."phone" ~ '^7[0-9]{10}$');--> statement-breakpoint
ALTER TABLE "verification_challenges" ADD CONSTRAINT "verification_challenges_channel" CHECK ("verification_challenges"."channel" in ('telegram', 'max', 'voice'));