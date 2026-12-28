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
import { AuditService } from "../audit/audit.service.js";
import {
  accounts,
  loyaltyRules,
  memberIdentities,
  memberPeriodStats,
  memberRegistrations,
  members,
  purchases,
  redemptionRequests,
  verificationChallenges,
} from "../database/schema.js";
import { normalizePhone } from "../common/phone.js";
import { enqueueCounterpartySync } from "../imports/moysklad-counterparty-sync.service.js";
import { insertMemberTx } from "./member-create-tx.js";
import { LedgerService } from "../ledger/ledger.service.js";
import { periodOf } from "../ledger/period.js";
import { computeCashbackPercent, type TieredCashbackParams } from "../ledger/rules-engine.js";
import { nextCardNumber } from "./card-number.js";
import type { CreateMemberDto, UpdateMemberDto } from "./dto/member.dto.js";
import type { AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";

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

export interface TelegramContactRegistration {
  tenantId: string;
  /** Telegram user id of the contact owner, as passed by the trusted bot. */
  providerUserId: string;
  username?: string | null;
  phone: string;
}

export interface TelegramRegistrationResult {
  status: "created" | "linked_existing" | "already_bound";
  memberId: string;
  cardNumber: number | null;
}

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
  "cashier_panel",
  "import_teyca",
  "import_moysklad",
  "manual",
]);

/**
 * Manual creation sources — the only ones that grant a welcome bonus
 * (ADR 0009); cashier_panel joined in ADR 0024: a card created at the till
 * is staff-created for this purpose, the client stands right there.
 */
const WELCOME_BONUS_SOURCES = new Set(["admin_panel", "manual", "cashier_panel"]);

@Injectable()
export class MembersService {
  private readonly logger = new Logger(MembersService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(forwardRef(() => LedgerService))
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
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
          const { member, account } = await insertMemberTx(
            tx,
            {
              phone,
              lastName: dto.lastName,
              firstName: dto.firstName,
              middleName: dto.middleName,
              birthDate: dto.birthDate,
            },
            tenantId,
            source,
          );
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

  /**
   * Self-service registration from a Telegram contact shared in the bot (the
   * trusted bot server already checked that the contact belongs to the
   * sender). One Telegram account may hold one card per network: an existing
   * binding is answered idempotently, an existing member found by phone is
   * linked instead of duplicated, otherwise a new member with an account and
   * a card number is created atomically with the MoySklad counterparty
   * outbox event. No welcome bonus — that is for staff-created cards only.
   * Unique races under concurrent calls resolve to already_bound/linked
   * results or a safe conflict, never to duplicates.
   */
  async registerTelegramContact(
    input: TelegramContactRegistration,
  ): Promise<TelegramRegistrationResult> {
    const phone = normalizePhone(input.phone);
    for (let attempt = 0; attempt < 4; attempt++) {
      const outcome = await this.tryRegisterTelegramContact(
        input.tenantId,
        input.providerUserId,
        input.username ?? null,
        phone,
      );
      if (outcome !== "retry") return outcome;
    }
    throw new ConflictException("Не удалось завершить регистрацию — повторите попытку");
  }

  private async tryRegisterTelegramContact(
    tenantId: string,
    providerUserId: string,
    username: string | null,
    phone: string,
  ): Promise<TelegramRegistrationResult | "retry"> {
    // 1. This Telegram account already holds a card in this network.
    const [bound] = await this.db
      .select({ member: members })
      .from(memberIdentities)
      .innerJoin(members, eq(members.id, memberIdentities.memberId))
      .where(
        and(
          eq(memberIdentities.tenantId, tenantId),
          eq(memberIdentities.provider, "telegram"),
          eq(memberIdentities.providerUserId, providerUserId),
        ),
      )
      .limit(1);
    if (bound) {
      await this.enqueueMissingCounterpartySync(bound.member);
      return {
        status: "already_bound",
        memberId: bound.member.id,
        cardNumber: bound.member.cardNumber,
      };
    }

    // 2. A member with this phone exists — link instead of duplicating.
    const [existing] = await this.db
      .select()
      .from(members)
      .where(and(eq(members.tenantId, tenantId), eq(members.phone, phone)))
      .limit(1);
    if (existing) {
      return this.linkTelegramIdentity(existing, tenantId, providerUserId, username);
    }

    // 3. Brand-new member: account, card number, identity and the
    //    counterparty outbox event commit in one transaction.
    try {
      const created = await this.insertWithTelegramIdentity(
        tenantId,
        providerUserId,
        phone,
      );
      this.auditIdentityBound(tenantId, created.memberId, providerUserId, username, phone);
      return created;
    } catch (error) {
      const constraint = uniqueViolationConstraint(error);
      // A concurrent call won the phone or the binding — re-resolve.
      if (
        constraint === "members_tenant_phone_key" ||
        constraint === "member_identities_tenant_provider_user_key"
      ) {
        return "retry";
      }
      throw error;
    }
  }

  private hasCounterpartyLink(member: MemberRow): boolean {
    const refs = (member.externalRefs ?? {}) as Record<string, unknown>;
    return typeof refs.msCounterpartyId === "string" && refs.msCounterpartyId.length > 0;
  }

  private async enqueueMissingCounterpartySync(member: MemberRow): Promise<void> {
    if (this.hasCounterpartyLink(member)) return;
    await this.db.transaction(async (tx) => {
      await enqueueCounterpartySync(tx, member.id, member.tenantId);
    });
  }

  private async linkTelegramIdentity(
    member: MemberRow,
    tenantId: string,
    providerUserId: string,
    username: string | null,
  ): Promise<TelegramRegistrationResult | "retry"> {
    const [telegramIdentity] = await this.db
      .select()
      .from(memberIdentities)
      .where(
        and(
          eq(memberIdentities.memberId, member.id),
          eq(memberIdentities.provider, "telegram"),
        ),
      )
      .limit(1);
    if (telegramIdentity) {
      if (telegramIdentity.providerUserId === providerUserId) {
        return { status: "already_bound", memberId: member.id, cardNumber: member.cardNumber };
      }
      throw new ConflictException(
        "К этому участнику уже привязан другой Telegram-аккаунт",
      );
    }
    try {
      await this.db.transaction(async (tx) => {
        await tx.insert(memberIdentities).values({
          memberId: member.id,
          tenantId,
          provider: "telegram",
          providerUserId,
          verifiedAt: new Date(),
        });
        if (!this.hasCounterpartyLink(member)) {
          await enqueueCounterpartySync(tx, member.id, tenantId);
        }
      });
    } catch (error) {
      const constraint = uniqueViolationConstraint(error);
      // Another call bound this Telegram concurrently — re-resolve to
      // already_bound; a different Telegram won this member meanwhile.
      if (constraint === "member_identities_tenant_provider_user_key") return "retry";
      if (constraint === "member_identities_member_provider_key") {
        // The next pass distinguishes an identical retry (already_bound)
        // from a genuinely different Telegram on the same member (409).
        return "retry";
      }
      throw error;
    }
    this.auditIdentityBound(tenantId, member.id, providerUserId, username, member.phone);
    return { status: "linked_existing", memberId: member.id, cardNumber: member.cardNumber };
  }

  /** Same card-number retry policy as staff creation (ADR 0010). */
  private async insertWithTelegramIdentity(
    tenantId: string,
    providerUserId: string,
    phone: string,
  ): Promise<TelegramRegistrationResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.db.transaction(async (tx) => {
          const cardNumber = await nextCardNumber(tx, tenantId);
          const [member] = await tx
            .insert(members)
            .values({ tenantId, phone, cardNumber, source: "miniapp_telegram" })
            .returning();
          await tx.insert(accounts).values({ memberId: member.id, tenantId });
          await tx.insert(memberIdentities).values({
            memberId: member.id,
            tenantId,
            provider: "telegram",
            providerUserId,
            verifiedAt: new Date(),
          });
          // ADR 0014: the counterparty push commits with the registration.
          await enqueueCounterpartySync(tx, member.id, tenantId);
          return { status: "created" as const, memberId: member.id, cardNumber };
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

  private auditIdentityBound(
    tenantId: string,
    memberId: string,
    providerUserId: string,
    username: string | null,
    phone: string | null,
  ): void {
    this.audit.record({
      actor: { system: true },
      tenantId,
      action: "identity.bound",
      entityType: "member",
      entityId: memberId,
      details: {
        provider: "telegram",
        providerUserId,
        username,
        phone,
        channel: "telegram_contact",
      },
    });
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
        // Admin-set fixed percent wins over the tiered computation.
        cashbackPercent:
          member.fixedCashbackPercent ??
          (params ? computeCashbackPercent(monthSpend, params) : null),
        purchasesCount,
        totalSpendMinor,
        avgCheckMinor: purchasesCount > 0 ? Math.round(totalSpendMinor / purchasesCount) : null,
      };
    });
  }

  async update(id: string, dto: UpdateMemberDto): Promise<void> {
    await this.mustExist(id);
    // normalizePhone throws BadRequest on invalid input, so an unparseable
    // phone never reaches the UPDATE; the per-tenant unique index guards the
    // race-free uniqueness check below.
    const phone = dto.phone !== undefined ? normalizePhone(dto.phone) : undefined;
    try {
      await this.db
        .update(members)
        .set({
          ...(phone !== undefined ? { phone } : {}),
          ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
          ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
          ...(dto.middleName !== undefined ? { middleName: dto.middleName } : {}),
          ...(dto.birthDate !== undefined ? { birthDate: dto.birthDate } : {}),
          // null resets to the tiered percent (validated 0..30 in the DTO,
          // bounded again by members_fixed_cashback_percent_range).
          ...(dto.fixedCashbackPercent !== undefined
            ? { fixedCashbackPercent: dto.fixedCashbackPercent }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(members.id, id));
    } catch (error) {
      if (uniqueViolationConstraint(error) === "members_tenant_phone_key") {
        throw new ConflictException("Member with this phone already exists in the network");
      }
      throw error;
    }
  }

  /** Blocks/unblocks the member and their account together. */
  async setStatus(id: string, status: "active" | "blocked"): Promise<void> {
    await this.mustExist(id);
    await this.db.transaction(async (tx) => {
      await tx.update(members).set({ status, updatedAt: new Date() }).where(eq(members.id, id));
      await tx.update(accounts).set({ status, updatedAt: new Date() }).where(eq(accounts.memberId, id));
    });
  }

  /**
   * Anonymization (ADR 0025) — what the admin panel's "delete client" does.
   * The member row survives (accounts/purchases/ledger/promotion
   * applications reference it with onDelete restrict, and the ledger is
   * append-only), but every personal attribute is erased in one transaction:
   * phone, full name, birth date, messenger identities with their OTP
   * challenges (attempts carry IPs), cashier registrations (they hold
   * phone/name too) and the teyca external refs. The account is blocked, so
   * nothing accrues or redeems afterwards. The MoySklad counterparty link
   * stays on purpose: the remote counterparty cannot be deleted and keeping
   * the id stops the intake poller from re-linking a new member to it.
   */
  async anonymize(id: string, actor: AuthenticatedEmployee): Promise<MemberRow> {
    const member = await this.mustExist(id);
    if (member.anonymizedAt !== null) {
      throw new ConflictException("Участник уже анонимизирован");
    }
    const anonymizedAt = new Date();
    const refs = { ...((member.externalRefs ?? {}) as Record<string, unknown>) };
    delete refs.teycaUserId;
    delete refs.teycaUserIds;

    await this.db.transaction(async (tx) => {
      // Identity ids first: challenges reference them with onDelete restrict,
      // so the challenges (and their cascaded attempts) go before identities.
      const identities = await tx
        .select({ id: memberIdentities.id })
        .from(memberIdentities)
        .where(eq(memberIdentities.memberId, id));
      const identityIds = identities.map((row) => row.id);
      const [account] = await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(eq(accounts.memberId, id))
        .limit(1);
      const redemptionIds = account
        ? await tx
            .select({ id: redemptionRequests.id })
            .from(redemptionRequests)
            .where(eq(redemptionRequests.accountId, account.id))
        : [];
      // Voice redemption challenges carry the phone but no identity link —
      // clear them through the member's redemption requests.
      const challengeScope = or(
        identityIds.length > 0
          ? inArray(verificationChallenges.memberIdentityId, identityIds)
          : undefined,
        redemptionIds.length > 0
          ? inArray(
              verificationChallenges.redemptionRequestId,
              redemptionIds.map((row) => row.id),
            )
          : undefined,
      );
      // A scope-less delete would wipe other members' challenges — never run it.
      if (challengeScope !== undefined) {
        await tx.delete(verificationChallenges).where(challengeScope);
      }
      // Registrations reference the member with restrict; deleting the rows
      // cascades their registration OTP challenges.
      await tx.delete(memberRegistrations).where(eq(memberRegistrations.memberId, id));
      await tx.delete(memberIdentities).where(eq(memberIdentities.memberId, id));
      await tx
        .update(members)
        .set({
          phone: null,
          lastName: null,
          firstName: null,
          middleName: null,
          birthDate: null,
          status: "blocked",
          anonymizedAt,
          externalRefs: refs,
          updatedAt: anonymizedAt,
        })
        .where(eq(members.id, id));
      await tx
        .update(accounts)
        .set({ status: "blocked", updatedAt: anonymizedAt })
        .where(eq(accounts.memberId, id));
      await this.audit.recordTx(tx, {
        actor,
        tenantId: member.tenantId,
        action: "member.anonymized",
        entityType: "member",
        entityId: id,
        details: {
          hadPhone: member.phone !== null,
          identityCount: identityIds.length,
          clearedFields: ["phone", "lastName", "firstName", "middleName", "birthDate"],
        },
      });
    });
    return this.mustExist(id);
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
