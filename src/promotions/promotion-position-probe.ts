/**
 * Cheap probe for the MoySklad sync (ADR 0023): does this receipt need its
 * positions fetched? Product-conditional promotions (conditions.products)
 * cannot be evaluated without the receipt lines, so when any of them is
 * active the sync fetches the document with expand=positions even when no
 * discount promotion would fire.
 */

import { and, eq, isNull, lte, gte, or, sql } from 'drizzle-orm';
import { type Db } from '../database/database.module.js';
import { promotions } from '../database/schema.js';

export async function needsReceiptPositions(
  db: Db,
  tenantId: string,
  storeId: string,
  at = new Date(),
): Promise<boolean> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(promotions)
    .where(
      and(
        eq(promotions.tenantId, tenantId),
        eq(promotions.status, 'active'),
        sql`exists (
          select 1 from promotion_rules pr
          where pr.promotion_id = ${promotions.id}
            and pr.rule_type in ('accrual_percent','accrual_fixed','discount_percent','discount_fixed')
        )`,
        sql`${promotions.conditions} -> 'products' is not null`,
        or(isNull(promotions.startsAt), lte(promotions.startsAt, at)),
        or(isNull(promotions.endsAt), gte(promotions.endsAt, at)),
        sql`(
          not exists (select 1 from promotion_stores ps where ps.promotion_id = ${promotions.id})
          or exists (
            select 1 from promotion_stores ps2
            where ps2.promotion_id = ${promotions.id} and ps2.store_id = ${storeId}
          )
        )`,
      ),
    );
  return (row?.count ?? 0) > 0;
}
