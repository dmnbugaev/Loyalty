UPDATE "loyalty_rules"
SET "parameters" = ("parameters" #>> '{}')::jsonb,
    "updated_at" = now()
WHERE "rule_type" = 'tiered_cashback'
  AND jsonb_typeof("parameters") = 'string';
