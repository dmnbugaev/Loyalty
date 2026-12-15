ALTER TABLE "employees" DROP CONSTRAINT "employees_role";--> statement-breakpoint
ALTER TABLE "member_identities" ADD COLUMN "tenant_id" uuid;--> statement-breakpoint
ALTER TABLE "member_identities" ADD CONSTRAINT "member_identities_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employees_singleton_role_active_key" ON "employees" USING btree ("tenant_id","role") WHERE "employees"."status" = 'active' and "employees"."role" in ('tenant_admin', 'director', 'marketer', 'smm');--> statement-breakpoint
ALTER TABLE "employees" ADD CONSTRAINT "employees_role" CHECK ("employees"."role" in ('super_admin', 'tenant_admin', 'director', 'marketer', 'smm', 'cashier'));