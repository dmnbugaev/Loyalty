ALTER TABLE "promotion_applications" ALTER COLUMN "ledger_entry_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "promotion_applications" ADD COLUMN "receipt_key" text;--> statement-breakpoint
ALTER TABLE "promotions" ADD COLUMN "conditions" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "promotion_applications_receipt_key_idx" ON "promotion_applications" USING btree ("promotion_id","member_id","receipt_key") WHERE "promotion_applications"."receipt_key" is not null;--> statement-breakpoint
-- ADR 0023: the promotion_rules rule_type CHECK (introduced on the audit
-- branch, DB-05) must know the two new rule types. On databases without the
-- constraint this is a no-op; when the audit branch lands, its DB-05 list
-- must be reconciled with this one.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'promotion_rules_rule_type'
      AND conrelid = 'public.promotion_rules'::regclass
  ) THEN
    ALTER TABLE public.promotion_rules DROP CONSTRAINT promotion_rules_rule_type;
  END IF;
  ALTER TABLE public.promotion_rules
    ADD CONSTRAINT promotion_rules_rule_type
    CHECK (rule_type IN ('accrual_percent', 'accrual_fixed', 'discount_percent', 'discount_fixed')) NOT VALID;
  ALTER TABLE public.promotion_rules VALIDATE CONSTRAINT promotion_rules_rule_type;
END $$;