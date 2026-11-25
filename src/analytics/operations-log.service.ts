import { Inject, Injectable } from "@nestjs/common";
import { sql, type SQL } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";

export interface OperationsLogQuery {
  tenantId: string | null;
  from?: Date;
  to?: Date;
  storeId?: string;
  action?: string;
  /** Phone fragment, card number or member UUID. */
  q?: string;
  page: number;
  limit: number;
}

export interface OperationsLogRow {
  id: string;
  memberId: string;
  cardNumber: number | null;
  phone: string;
  action: string;
  points: number | null;
  amountMinor: number | null;
  source: string | null;
  storeName: string | null;
  createdAt: string;
}

export type OperationsLogAction =
  | "accrual"
  | "redemption"
  | "refund"
  | "adjustment"
  | "expire"
  | "import_opening"
  | "member_created";

export const OPERATIONS_ACTIONS: OperationsLogAction[] = [
  "accrual",
  "redemption",
  "refund",
  "adjustment",
  "expire",
  "import_opening",
  "member_created",
];

/**
 * Teyca «Операции» journal: the client-facing loyalty event feed — ledger
 * entries (accruals, redemptions, refunds, expiries) plus client creation,
 * each with the receipt amount when the entry belongs to a purchase.
 */
@Injectable()
export class OperationsLogService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async list(query: OperationsLogQuery): Promise<{
    items: OperationsLogRow[];
    total: number;
    page: number;
    limit: number;
  }> {
    const where = this.buildFilters(query);
    const offset = (query.page - 1) * query.limit;

    const rows = await this.db.execute(sql`
      with events as (
        select le.id, m.id as member_id, m.card_number, m.phone,
               le.entry_type as action, le.points,
               p.amount_minor, le.source, s.name as store_name, le.created_at
        from ledger_entries le
        join accounts a on a.id = le.account_id
        join members m on m.id = a.member_id
        left join purchases p on p.id = le.purchase_id
        left join stores s on s.id = le.store_id
        where le.entry_type in ('accrual', 'redemption', 'refund', 'adjustment', 'expire', 'import_opening')
          ${where}
        union all
        select m.id, m.id as member_id, m.card_number, m.phone,
               'member_created' as action, null::int as points,
               null::bigint as amount_minor, null::text as source, null::text as store_name, m.created_at
        from members m
        where 1=1 ${this.memberOnlyWhere(query)}
      )
      select id, member_id, card_number, phone, action, points, amount_minor, source, store_name,
             created_at::text as created_at
      from events
      ${query.action ? sql`where action = ${query.action}` : sql``}
      order by created_at desc
      limit ${query.limit} offset ${offset}
    `);

    const counted = await this.db.execute(sql`
      with events as (
        select le.id, le.entry_type as action, le.created_at
        from ledger_entries le
        join accounts a on a.id = le.account_id
        join members m on m.id = a.member_id
        where le.entry_type in ('accrual', 'redemption', 'refund', 'adjustment', 'expire', 'import_opening')
          ${where}
        union all
        select m.id, 'member_created' as action, m.created_at
        from members m
        where 1=1 ${this.memberOnlyWhere(query)}
      )
      select count(*)::int as total from events
      ${query.action ? sql`where action = ${query.action}` : sql``}
    `);

    const list = this.unwrap<Record<string, unknown>>(rows).map((r) => ({
      id: String(r.id),
      memberId: String(r.member_id),
      cardNumber: r.card_number === null ? null : Number(r.card_number),
      phone: String(r.phone),
      action: String(r.action),
      points: r.points === null ? null : Number(r.points),
      amountMinor: r.amount_minor === null ? null : Number(r.amount_minor),
      source: r.source as string | null,
      storeName: r.store_name as string | null,
      createdAt: String(r.created_at),
    }));
    const total = this.unwrap<{ total: number }>(counted)[0]?.total ?? 0;
    return { items: list, total, page: query.page, limit: query.limit };
  }

  private buildFilters(query: OperationsLogQuery): SQL {
    const parts: SQL[] = [];
    if (query.tenantId) parts.push(sql`and le.tenant_id = ${query.tenantId}`);
    if (query.from) parts.push(sql`and le.created_at >= ${query.from.toISOString()}`);
    if (query.to) parts.push(sql`and le.created_at <= ${query.to.toISOString()}`);
    if (query.storeId) parts.push(sql`and le.store_id = ${query.storeId}`);
    if (query.q) parts.push(...this.qConditions(query.q));
    return sql.join(parts, sql` `);
  }

  /** Search fragment applies to the ledger branch (member fields known). */
  private qConditions(q: string): SQL[] {
    const trimmed = q.trim();
    if (!trimmed) return [];
    const uuidLike = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed);
    const card = /^\d{1,9}$/.test(trimmed) ? Number.parseInt(trimmed, 10) : null;
    const digits = trimmed.replace(/\D/g, "");
    return [
      sql`and (
        m.phone like ${`%${digits || trimmed}%`}
        ${uuidLike ? sql`or m.id = ${trimmed}::uuid` : sql``}
        ${card !== null ? sql`or m.card_number = ${card}` : sql``}
      )`,
    ];
  }

  private memberOnlyWhere(query: OperationsLogQuery): SQL {
    const parts: SQL[] = [];
    if (query.tenantId) parts.push(sql`and m.tenant_id = ${query.tenantId}`);
    if (query.from) parts.push(sql`and m.created_at >= ${query.from.toISOString()}`);
    if (query.to) parts.push(sql`and m.created_at <= ${query.to.toISOString()}`);
    // Client creation has no store; a store filter keeps the feed comparable.
    if (query.storeId) parts.push(sql`and false`);
    if (query.q) parts.push(...this.qConditions(query.q));
    return sql.join(parts, sql` `);
  }

  /** postgres.js wraps execute() results in { rows } — normalize both shapes. */
  private unwrap<T>(rows: unknown): T[] {
    const list = (rows as unknown as { rows?: unknown[] }).rows ?? (rows as unknown as unknown[]);
    return list as T[];
  }
}
