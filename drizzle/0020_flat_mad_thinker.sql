CREATE TABLE "moysklad_retail_stores" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"retail_store_ms_id" text NOT NULL,
	"store_id" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "moysklad_retail_stores" ADD CONSTRAINT "moysklad_retail_stores_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moysklad_retail_stores" ADD CONSTRAINT "moysklad_retail_stores_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "moysklad_retail_stores_tenant_ms_unique" ON "moysklad_retail_stores" USING btree ("tenant_id","retail_store_ms_id");--> statement-breakpoint
CREATE INDEX "moysklad_retail_stores_store_idx" ON "moysklad_retail_stores" USING btree ("store_id");