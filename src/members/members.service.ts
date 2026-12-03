import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  forwardRef,
} from "@nestjs/common";
import { and, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { isUniqueViolation, uniqueViolationConstraint } from "../common/pg-errors.js";
import {
  accounts,
  loyaltyRules,
  memberIdentities,
  memberPeriodStats,
  members,
  purchases,
} from "../database/schema.js";
import { normalizePhone } from "../common/phone.js";
import { enqueueCounterpartySync } from "../imports/moysklad-counterparty-sync.service.js";
import { LedgerService } from "../ledger/ledger.service.js";
import { periodOf } from "../ledger/period.js";
import { computeCashbackPercent, type TieredCashbackParams } from "../ledger/rules-engine.js";
import { nextCardNumber } from "./card-number.js";
import type { CreateMemberDto, UpdateMemberDto } from "./dto/member.dto.js";

export type MemberRow = typeof members.$inferSelect;

/** Teyca-style list metrics attached to each member row. */
export interface MemberListStats {
  balancePoints: number;
  cashbackPercent: number | null;
  purchasesCount: number;
  totalSpendMinor: number;
  avgCheckMinor: number | null;
}

export type MemberListItem = MemberRow & MemberListStats;

export interface MemberCard {
  member: MemberRow;
  account: { id: string; balancePoints: number; status: string };
  identities: { provider: string; verifiedAt: Date }[];
}

export interface SearchQuery {
  phone?: string;
  name?: string;
  status?: "active" | "blocked";
  cardNumber?: number;
  page: number;
  limit: number;
}

const MEMBER_SOURCES = new Set([
  "miniapp_telegram",
  "miniapp_max",
  "website",
  "admin_panel",
  "import_teyca",
  "import_moysklad",
  "manual",
]);

/** Manual creation sources — the only ones that grant a welcome bonus (ADR 0009). */
const WELCOME_BONUS_SOURCES = new Set(["admin_panel", "manual"]);

@Injectable()
export class MembersService {
  private readonly logger = new Logger(MembersService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(forwardRef(() => LedgerService))
    private readonly ledger: LedgerService,
  ) {}

  /** Creates the member and its account in one transaction. */
  async create(
    dto: CreateMemberDto,
    tenantId: string,
    source: string,
  ): Promise<MemberCard> {
    if (!MEMBER_SOURCES.has(source)) {
      throw new BadRequestException("Unknown member source");
    }
    const phone = normalizePhone(dto.phone);
    try {
      const card = await this.insertWithCardNumber(dto, tenantId, source, phone);
      if (WELCOME_BONUS_SOURCES.has(source)) {
        await this.grantWelcomeBonus(tenantId, card.member.id);
      }
      return card;
    } catch (error) {
      if (uniqueViolationConstraint(error) === "members_tenant_phone_key") {
        throw new ConflictException("Member with this phone already exists in the network");
      }
      if (isUniqueViolation(error)) {
        throw new ConflictException("Member with this phone already exists in the network");
      }
      throw error;
    }
  }

  /**
   * Retries the insert when concurrent creations draw the same card number
   * (per-tenant unique index); phone conflicts propagate to the caller.
   */
  private async insertWithCardNumber(
    dto: CreateMemberDto,
    tenantId: string,
    source: string,
    phone: string,
  ): Promise<MemberCard> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction(async (tx) => {
          const cardNumber = await nextCardNumber(tx, tenantId);
          const [member] = await tx
            .insert(members)
            .values({
              tenantId,
              phone,
              cardNumber,
              lastName: dto.lastName ?? null,
              firstName: dto.firstName ?? null,
              middleName: dto.middleName ?? null,
              birthDate: dto.birthDate ?? null,
              source,
            })
            .returning();
          const [account] = await tx
            .insert(accounts)
            .values({ memberId: member.id, tenantId })
            .returning();
          // ADR 0014: the member becomes a MoySklad counterparty — the push
          // event commits atomically with the creation itself.
          await enqueueCounterpartySync(tx, member.id, tenantId);
          return { member, account: toAccountDto(account), identities: [] };
        });
      } catch (error) {
        if (
          uniqueViolationConstraint(error) === "members_tenant_card_number_key" &&
          attempt < 3
        ) {
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Best effort: the member must exist even if the bonus fails — the
   * idempotency key lets a rerun (or a manual adjustment) heal the gap.
   */
  private async grantWelcomeBonus(tenantId: string, memberId: string): Promise<void> {
    try {
      const result = await this.ledger.welcomeAccrual(tenantId, memberId);
      if (result.granted > 0) {
        this.logger.log(`welcome bonus +${result.granted} for member ${memberId}`);
      }
    } catch (error) {
      this.logger.error(
        `welcome bonus failed for member ${memberId}: ${
          error instanceof Error ? error.message : "unknown"
        }`,
      );
    }
  }

  async findById(id: string): Promise<MemberCard> {
    const [row] = await this.db
      .select({ member: members, account: accounts })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(eq(members.id, id))
      .limit(1);
    if (!row) throw new NotFoundException("Member not found");
    const identities = await this.db
      .select({ provider: memberIdentities.provider, verifiedAt: memberIdentities.verifiedAt })
      .from(memberIdentities)
      .where(eq(memberIdentities.memberId, id));
    return { member: row.member, account: toAccountDto(row.account), identities };
  }

  async findByPhone(tenantId: string, phoneInput: string): Promise<MemberCard | null> {
    const phone = normalizePhone(phoneInput);
    const [row] = await this.db
      .select({ member: members, account: accounts })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(and(eq(members.tenantId, tenantId), eq(members.phone, phone)))
      .limit(1);
    if (!row) return null;
    return { member: row.member, account: toAccountDto(row.account), identities: [] };
  }

  /** Card number is only unique per tenant — the tenant scope is mandatory. */
  async findByCardNumber(tenantId: string, cardNumber: number): Promise<MemberCard | null> {
    const [row] = await this.db
      .select({ member: members, account: accounts })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(and(eq(members.tenantId, tenantId), eq(members.cardNumber, cardNumber)))
      .limit(1);
    if (!row) return null;
    return { member: row.member, account: toAccountDto(row.account), identities: [] };
  }

  async findByAccountId(accountId: string): Promise<MemberCard> {
    const [row] = await this.db
      .select({ member: members, account: accounts })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(eq(accounts.id, accountId))
      .limit(1);
    if (!row) throw new NotFoundException("Member not found");
    return { member: row.member, account: toAccountDto(row.account), identities: [] };
  }

  async search(
    tenantId: string | null,
    query: SearchQuery,
  ): Promise<{ items: MemberListItem[]; total: number; page: number; limit: number }> {
    const conditions = [
      ...(tenantId ? [eq(members.tenantId, tenantId)] : []),
      ...(query.phone ? [eq(members.phone, normalizePhone(query.phone))] : []),
      ...(query.status ? [eq(members.status, query.status)] : []),
      ...(query.cardNumber ? [eq(members.cardNumber, query.cardNumber)] : []),
    ];
    if (query.name) {
      const pattern = `%${query.name.trim()}%`;
      const nameCondition = or(
        ilike(members.lastName, pattern),
        ilike(members.firstName, pattern),
        ilike(members.middleName, pattern),
      );
      if (nameCondition) conditions.push(nameCondition);
    }
    const where = conditions.length > 0 ? and(...conditions) : undefined;

    const [rows, countRows] = await Promise.all([
      this.db
        .select({ member: members, balancePoints: accounts.balancePoints })
        .from(members)
        .leftJoin(accounts, eq(accounts.memberId, members.id))
        .where(where)
        .orderBy(desc(members.createdAt))
        .limit(query.limit)
        .offset((query.page - 1) * query.limit),
      this.db
        .select({ count: sql<number>`count(*)::int` })
        .from(members)
        .where(where),
    ]);
    const items = await this.enrichWithStats(
      rows.map((r) => ({ ...r.member, balancePoints: r.balancePoints ?? 0 })),
    );
    return { items, total: countRows[0]?.count ?? 0, page: query.page, limit: query.limit };
  }

  /**
   * Attaches purchase aggregates and the running-month cashback percent to a
   * page of members (Teyca «Клиенты» columns). Three batched queries, never
   * per-member loops.
   */
  private async enrichWithStats<T extends MemberRow & { balancePoints: number }>(
    base: T[],
  ): Promise<(T & Omit<MemberListStats, "balancePoints">)[]> {
    if (base.length === 0) return base as (T & Omit<MemberListStats, "balancePoints">)[];
    const ids = base.map((m) => m.id);
    const period = periodOf(new Date());

    const [purchaseRows, statRows, ruleRows] = await Promise.all([
      this.db
        .select({
          memberId: purchases.memberId,
          count: sql<number>`count(*)::int`,
          total: sql<string>`coalesce(sum(${purchases.amountMinor}), 0)::bigint`,
        })
        .from(purchases)
        .where(inArray(purchases.memberId, ids))
        .groupBy(purchases.memberId),
      this.db
        .select({
          memberId: memberPeriodStats.memberId,
          spendMinor: memberPeriodStats.spendMinor,
        })
        .from(memberPeriodStats)
        .where(and(inArray(memberPeriodStats.memberId, ids), eq(memberPeriodStats.period, period))),
      this.db
        .select({ tenantId: loyaltyRules.tenantId, parameters: loyaltyRules.parameters })
        .from(loyaltyRules)
        .where(and(eq(loyaltyRules.ruleType, "tiered_cashback"), eq(loyaltyRules.status, "active"))),
    ]);

    const purchaseByMember = new Map(purchaseRows.map((r) => [r.memberId, r]));
    const spendByMember = new Map(
      statRows.map((r) => [r.memberId, Number(r.spendMinor)]),
    );
    const cashbackParams = new Map(
      ruleRows.map((r) => [r.tenantId, r.parameters as TieredCashbackParams]),
    );

    return base.map((member) => {
      const purchase = purchaseByMember.get(member.id);
      const purchasesCount = purchase?.count ?? 0;
      const totalSpendMinor = Number(purchase?.total ?? 0);
      const params = cashbackParams.get(member.tenantId);
      const monthSpend = spendByMember.get(member.id) ?? 0;
      return {
        ...member,
        cashbackPercent: params ? computeCashbackPercent(monthSpend, params) : null,
        purchasesCount,
        totalSpendMinor,
        avgCheckMinor: purchasesCount > 0 ? Math.round(totalSpendMinor / purchasesCount) : null,
      };
    });
  }

  async update(id: string, dto: UpdateMemberDto): Promise<void> {
    await this.mustExist(id);
    await this.db
      .update(members)
      .set({
        ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
        ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
        ...(dto.middleName !== undefined ? { middleName: dto.middleName } : {}),
        ...(dto.birthDate !== undefined ? { birthDate: dto.birthDate } : {}),
        updatedAt: new Date(),
      })
      .where(eq(members.id, id));
  }

  /** Blocks/unblocks the member and their account together. */
  async setStatus(id: string, status: "active" | "blocked"): Promise<void> {
    await this.mustExist(id);
    await this.db.transaction(async (tx) => {
      await tx.update(members).set({ status, updatedAt: new Date() }).where(eq(members.id, id));
      await tx.update(accounts).set({ status, updatedAt: new Date() }).where(eq(accounts.memberId, id));
    });
  }

  private async mustExist(id: string): Promise<MemberRow> {
    const [row] = await this.db.select().from(members).where(eq(members.id, id)).limit(1);
    if (!row) throw new NotFoundException("Member not found");
    return row;
  }
}

type AccountRow = typeof accounts.$inferSelect;

function toAccountDto(row: AccountRow): { id: string; balancePoints: number; status: string } {
  return { id: row.id, balancePoints: row.balancePoints, status: row.status };
}
