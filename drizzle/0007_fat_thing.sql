CREATE TABLE "promotion_combinations" (
	"promotion_id" uuid NOT NULL,
	"allowed_promotion_id" uuid NOT NULL,
	CONSTRAINT "promotion_combinations_promotion_id_allowed_promotion_id_pk" PRIMARY KEY("promotion_id","allowed_promotion_id")
);
--> statement-breakpoint
DROP INDEX "promotion_applications_entry_key";--> statement-breakpoint
ALTER TABLE "promotion_combinations" ADD CONSTRAINT "promotion_combinations_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promotion_combinations" ADD CONSTRAINT "promotion_combinations_allowed_promotion_id_promotions_id_fk" FOREIGN KEY ("allowed_promotion_id") REFERENCES "public"."promotions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "promotion_combinations_allowed_idx" ON "promotion_combinations" USING btree ("allowed_promotion_id");--> statement-breakpoint
CREATE INDEX "promotion_applications_entry_idx" ON "promotion_applications" USING btree ("ledger_entry_id");--> statement-breakpoint
ALTER TABLE "promotions" DROP COLUMN "stackable";