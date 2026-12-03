CREATE TABLE "system_checks" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"kind" text NOT NULL,
	"tenant_id" uuid,
	"ok" boolean NOT NULL,
	"details" jsonb NOT NULL,
	"ran_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "system_checks" ADD CONSTRAINT "system_checks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "system_checks_kind_ran_idx" ON "system_checks" USING btree ("kind","ran_at");