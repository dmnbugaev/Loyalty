CREATE TABLE "member_period_stats" (
	"member_id" uuid NOT NULL,
	"period" text NOT NULL,
	"tenant_id" uuid NOT NULL,
	"spend_minor" bigint DEFAULT 0 NOT NULL,
	"purchases_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "member_period_stats_member_id_period_pk" PRIMARY KEY("member_id","period"),
	CONSTRAINT "member_period_stats_period_format" CHECK ("member_period_stats"."period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "member_period_stats_spend_non_negative" CHECK ("member_period_stats"."spend_minor" >= 0),
	CONSTRAINT "member_period_stats_count_non_negative" CHECK ("member_period_stats"."purchases_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "moysklad_products" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"name" text NOT NULL,
	"article" text,
	"min_price_minor" bigint,
	"sale_price_minor" bigint,
	"data_hash" text NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "moysklad_products_prices_non_negative" CHECK (("moysklad_products"."min_price_minor" is null or "moysklad_products"."min_price_minor" >= 0) and ("moysklad_products"."sale_price_minor" is null or "moysklad_products"."sale_price_minor" >= 0))
);
--> statement-breakpoint
CREATE TABLE "point_lots" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"source_entry_id" uuid,
	"earned_period" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"original_points" integer NOT NULL,
	"remaining_points" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"expired_entry_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "point_lots_period_format" CHECK ("point_lots"."earned_period" ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
	CONSTRAINT "point_lots_points" CHECK ("point_lots"."original_points" > 0 and "point_lots"."remaining_points" between 0 and "point_lots"."original_points"),
	CONSTRAINT "point_lots_status" CHECK ("point_lots"."status" in ('active', 'expired')),
	CONSTRAINT "point_lots_expired_entry" CHECK (("point_lots"."status" = 'active' and "point_lots"."expired_entry_id" is null) or ("point_lots"."status" = 'expired' and "point_lots"."expired_entry_id" is not null and "point_lots"."remaining_points" = 0))
);
--> statement-breakpoint
ALTER TABLE "redemption_requests" ADD COLUMN "basket" jsonb;--> statement-breakpoint
ALTER TABLE "member_period_stats" ADD CONSTRAINT "member_period_stats_member_id_members_id_fk" FOREIGN KEY ("member_id") REFERENCES "public"."members"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "member_period_stats" ADD CONSTRAINT "member_period_stats_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moysklad_products" ADD CONSTRAINT "moysklad_products_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "point_lots" ADD CONSTRAINT "point_lots_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "point_lots" ADD CONSTRAINT "point_lots_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "point_lots" ADD CONSTRAINT "point_lots_source_entry_id_ledger_entries_id_fk" FOREIGN KEY ("source_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "point_lots" ADD CONSTRAINT "point_lots_expired_entry_id_ledger_entries_id_fk" FOREIGN KEY ("expired_entry_id") REFERENCES "public"."ledger_entries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "member_period_stats_tenant_period_idx" ON "member_period_stats" USING btree ("tenant_id","period");--> statement-breakpoint
CREATE UNIQUE INDEX "moysklad_products_tenant_external_key" ON "moysklad_products" USING btree ("tenant_id","external_id");--> statement-breakpoint
CREATE INDEX "moysklad_products_tenant_name_idx" ON "moysklad_products" USING btree ("tenant_id","name");--> statement-breakpoint
CREATE INDEX "point_lots_account_fifo_idx" ON "point_lots" USING btree ("account_id","expires_at") WHERE remaining_points > 0 and status = 'active';--> statement-breakpoint
CREATE INDEX "point_lots_expiry_idx" ON "point_lots" USING btree ("expires_at") WHERE remaining_points > 0 and status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "point_lots_source_entry_key" ON "point_lots" USING btree ("source_entry_id") WHERE source_entry_id is not null;