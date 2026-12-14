ALTER TABLE "audit_logs" ADD COLUMN "event_key" text;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "dedupe_key" text;--> statement-breakpoint
CREATE INDEX "audit_logs_entity_created_idx" ON "audit_logs" USING btree ("entity_type","entity_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "audit_logs_event_key_key" ON "audit_logs" USING btree ("event_key") WHERE "audit_logs"."event_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_events_dedupe_active_key" ON "outbox_events" USING btree ("dedupe_key") WHERE "outbox_events"."dedupe_key" is not null and "outbox_events"."status" in ('pending', 'processing', 'failed');--> statement-breakpoint
INSERT INTO "audit_logs" (
  "id", "tenant_id", "actor_type", "actor_id", "action",
  "entity_type", "entity_id", "details", "event_key", "created_at"
)
SELECT
  uuidv7(),
  le.tenant_id,
  CASE WHEN le.employee_id IS NULL THEN 'system' ELSE 'employee' END,
  le.employee_id,
  'promotion.accrual_applied',
  'promotion',
  pa.promotion_id,
  jsonb_build_object(
    'promotionVersion', pa.promotion_version,
    'ledgerEntryId', pa.ledger_entry_id,
    'purchaseId', le.purchase_id,
    'memberId', pa.member_id,
    'storeId', le.store_id,
    'amountMinor', pu.amount_minor,
    'points', COALESCE(snapshot.promotion_points, le.points),
    'totalEntryPoints', le.points,
    'parameters', snapshot.parameters
  ),
  'promotion.accrual_applied:' || pa.ledger_entry_id::text || ':' || pa.promotion_id::text,
  pa.applied_at
FROM promotion_applications pa
JOIN ledger_entries le ON le.id = pa.ledger_entry_id
LEFT JOIN purchases pu ON pu.id = le.purchase_id
LEFT JOIN LATERAL (
  SELECT
    (item.value->>'points')::integer AS promotion_points,
    item.value->'parameters' AS parameters
  FROM jsonb_array_elements(le.rule_snapshot->'promotions') AS item(value)
  WHERE item.value->>'promotionId' = pa.promotion_id::text
) snapshot ON true
ON CONFLICT ("event_key") WHERE "event_key" IS NOT NULL DO NOTHING;
