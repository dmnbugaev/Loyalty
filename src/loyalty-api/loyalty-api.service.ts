import { HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import {
  loyaltyRules,
  members,
  moyskladProducts,
  moyskladRetailStores,
  promotionApplications,
  purchases,
  redemptionRequests,
  stores,
  tenants,
} from "../database/schema.js";
import { normalizePhone } from "../common/phone.js";
import { isUniqueViolation, uniqueViolationConstraint } from "../common/pg-errors.js";
import { AuditService } from "../audit/audit.service.js";
import { MembersService, type MemberRow } from "../members/members.service.js";
import { insertMemberTx } from "../members/member-create-tx.js";
import {
  lockMsCounterpartyTx,
  linkMsCounterpartyAutoTx,
} from "../imports/ms-counterparty-link.js";
import { claimReturnCompensation } from "../imports/return-compensation-claim.js";
import { MAX_REDEMPTION_POINTS_PER_CHECK, minPriceCapPoints, type BasketLine, type RedemptionCapParams } from "../ledger/rules-engine.js";
import { LedgerService } from "../ledger/ledger.service.js";
import { VerificationService } from "../verification/verification.service.js";
import {
  discountPercentForTarget,
  positionFixedDiscountMinor,
  positionPercentDiscount,
  selectActiveDiscount,
  targetPositionPriceMinor,
} from "../promotions/discount-engine.js";
import { isLoyaltyDisabledTenant } from "./loyalty-api.flags.js";
import { loyaltyApiError, missingParameter } from "./loyalty-api.errors.js";
import { MS_FETCH, type MsFetchLike } from "./loyalty-api.fetch.js";
import {
  asRecord,
  asString,
  fullNameOf,
  isUuid,
  metaIdOf,
  namePartsFromPayload,
  type MsCounterpartyPayload,
  type MsMeta,
} from "./loyalty-api.types.js";

interface TenantRef {
  id: string;
  slug: string;
  name: string;
}

/** How long a МС 403 on the retailstore lookup stops further lookups. */
const RETAILSTORE_LOOKUP_COOLDOWN_MS = 5 * 60_000;

interface StoreRow {
  id: string;
  name: string;
  status: string;
}

/** Buyer row in the MoySklad search/detail shape (Loyalty API 1.0). */
export interface CounterpartyRow {
  id: string;
  msId?: string;
  name: string;
  discountCardNumber?: string;
  phone?: string;
}

/** Payload of POST /counterparty (creating a buyer from the POS). */
export interface CounterpartyCreated {
  id: string;
  msId: string;
  name: string;
  discountCardNumber?: string;
  phone?: string;
}

/**
 * The MoySklad POS side of Loyalty API 1.0: the cash register asks US for
 * buyer search, balances and (from stage B) discounts/verifications. The
 * base URL configured on the MoySklad account points at
 * /v1/ms-loyalty/<slug>, so every call is tenant-scoped by the path.
 */
@Injectable()
export class LoyaltyApiService {
  private readonly logger = new Logger(LoyaltyApiService.name);

  /** retailstore uuid (POS) → our store; per-process, keyed by tenant+id. */
  private readonly retailStoreCache = new Map<string, StoreRow>();

  /**
   * Per-token cooldown after MoySklad answered 403 to a retailstore lookup
   * (2026-12-27, error 1061: МС отключила доступ пользователю): the hot
   * register path must not hammer a blocked API — the persisted DB map
   * below covers known points while the cooldown is on.
   */
  private readonly msLookupBlockedUntil = new Map<string, number>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly members: MembersService,
    private readonly audit: AuditService,
    private readonly ledger: LedgerService,
    private readonly verification: VerificationService,
    private readonly config: ConfigService,
    @Inject(MS_FETCH) private readonly msFetch: MsFetchLike,
  ) {}

  async resolveTenant(slug: string): Promise<TenantRef> {
    const [tenant] = await this.db
      .select({ id: tenants.id, slug: tenants.slug, name: tenants.name })
      .from(tenants)
      .where(and(eq(tenants.slug, slug), eq(tenants.status, "active")))
      .limit(1);
    if (!tenant) {
      throw loyaltyApiError(
        HttpStatus.NOT_FOUND,
        999,
        "Неизвестная сеть",
        "Программа лояльности для этой точки не найдена",
      );
    }
    return tenant;
  }

  /**
   * POS retailStore id → our store, tenant-scoped. The POS sends the
   * retailstore uuid; stores.external_id holds the MoySklad WAREHOUSE uuid
   * (used by the webhook/poller intake), so an unknown id is resolved
   * through MoySklad: retailstore.store → warehouse → our row. Resolved
   * pairs are cached per process.
   */
  private async resolveStore(tenant: TenantRef, retailStoreId: string | undefined): Promise<StoreRow> {
    if (!retailStoreId) {
      throw missingParameter("retailStoreId", "Требуется указать точку продаж");
    }
    const cacheKey = `${tenant.id}:${retailStoreId}`;
    const cached = this.retailStoreCache.get(cacheKey);
    if (cached) return cached;
    const lookup = async (externalId: string) =>
      (
        await this.db
          .select({ id: stores.id, name: stores.name, status: stores.status })
          .from(stores)
          .where(and(eq(stores.tenantId, tenant.id), eq(stores.externalId, externalId)))
          .limit(1)
      )[0];
    let store = await lookup(retailStoreId);
    if (!store) {
      // The persisted retailstore→store map (written on earlier successful
      // MoySklad resolutions): the register path must resolve WITHOUT a
      // MoySklad roundtrip — 2026-12-27 (МС error 1061) this fallback 403'd
      // and every register saw «Точка продаж не найдена».
      const [mapped] = await this.db
        .select({ id: stores.id, name: stores.name, status: stores.status })
        .from(moyskladRetailStores)
        .innerJoin(stores, eq(stores.id, moyskladRetailStores.storeId))
        .where(
          and(
            eq(moyskladRetailStores.tenantId, tenant.id),
            eq(moyskladRetailStores.retailStoreMsId, retailStoreId),
          ),
        )
        .limit(1);
      if (mapped) store = mapped;
    }
    if (!store) {
      const token = process.env[`MOYSKLAD_TOKEN_${tenant.slug.toUpperCase().replace(/-/g, "_")}`];
      if (token && Date.now() >= (this.msLookupBlockedUntil.get(token) ?? 0)) {
        const response = await this.msFetch(
          `https://api.moysklad.ru/api/remap/1.2/entity/retailstore/${retailStoreId}`,
          { method: "GET", headers: { Authorization: `Bearer ${token}` } },
        );
        if (response.ok) {
          this.msLookupBlockedUntil.delete(token);
          const body = (JSON.parse(await response.text()) as {
            store?: { meta?: { href?: string } };
          }).store?.meta?.href;
          const warehouseId = body?.match(
            /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
          )?.[0];
          if (warehouseId) store = await lookup(warehouseId);
        } else if (response.status === 403) {
          // МойСклад отключила доступ к API (код 1061) — не стучаться в
          // заблокированный API из горячего пути кассы.
          this.msLookupBlockedUntil.set(token, Date.now() + RETAILSTORE_LOOKUP_COOLDOWN_MS);
        }
      }
    }
    if (!store || store.status !== "active") {
      throw missingParameter("retailStoreId", "Точка продаж не найдена в программе лояльности");
    }
    this.retailStoreCache.set(cacheKey, store);
    // Write through the persisted map (once per process per point — the
    // in-process cache above absorbs repeats). Bookkeeping must never fail
    // a checkout: a hiccup here only costs a repeat write later.
    try {
      await this.db
        .insert(moyskladRetailStores)
        .values({
          tenantId: tenant.id,
          retailStoreMsId: retailStoreId,
          storeId: store.id,
        })
        .onConflictDoUpdate({
          target: [moyskladRetailStores.tenantId, moyskladRetailStores.retailStoreMsId],
          set: { storeId: store.id, updatedAt: new Date() },
        });
    } catch (error) {
      this.logger.warn(
        `retailstore map write failed for ${tenant.slug}/${retailStoreId}: ${
          error instanceof Error ? error.message : "unknown"
        }`,
      );
    }
    return store;
  }

  /**
   * POST /counterparty — the POS created (or edited) a buyer: find the
   * member behind this counterparty id / phone, link them, or register a
   * new member. Idempotent per counterparty id under the shared advisory
   * lock (ADR 0014); a counterparty id owned by a member with a different
   * phone is a data conflict — the POS still gets the owner's member id
   * (checkout must not block), the case goes to audit for manual review.
   */
  async createCounterparty(tenant: TenantRef, body: unknown): Promise<CounterpartyCreated> {
    const payload = this.parseCounterpartyPayload(body);
    const msId = payload.meta?.id;
    if (!msId) throw missingParameter("meta", "Требуется идентификатор покупателя МойСклад");
    const retailStoreId = metaIdOf(payload, "retailStore");
    await this.resolveStore(tenant, retailStoreId);
    if (!payload.phone) {
      throw missingParameter("phone", "Требуется указать номер телефона");
    }
    let phone: string;
    try {
      phone = normalizePhone(payload.phone);
    } catch {
      throw missingParameter("phone", "Некорректный номер телефона");
    }
    const names = namePartsFromPayload(payload);
    const birthDate = /^\d{4}-\d{2}-\d{2}$/.test(payload.birthDate ?? "")
      ? (payload.birthDate as string)
      : null;

    const memberId = await this.db.transaction(async (tx) => {
      await lockMsCounterpartyTx(tx, tenant.id, msId);

      // 1. The counterparty id already has an owner — idempotent replay.
      const [owner] = await tx
        .select({ id: members.id, phone: members.phone })
        .from(members)
        .where(
          and(
            eq(members.tenantId, tenant.id),
            sql`${members.externalRefs}->>'msCounterpartyId' = ${msId}`,
          ),
        )
        .limit(1);
      if (owner) {
        if (owner.phone !== phone) {
          await this.audit.recordTx(tx, {
            tenantId: tenant.id,
            actor: { system: true },
            action: "loyaltyapi.counterparty.conflict",
            entityType: "member",
            entityId: owner.id,
            details: { msId, phone },
            eventKey: `loyaltyapi.counterparty.conflict:${tenant.id}:${msId}`,
          });
        }
        return owner.id;
      }

      // 2. Phone match — link the counterparty (primary slot or alias).
      const [found] = await tx
        .select({ id: members.id, externalRefs: members.externalRefs })
        .from(members)
        .where(and(eq(members.tenantId, tenant.id), eq(members.phone, phone)))
        .limit(1);
      if (found) {
        const refs = (found.externalRefs ?? {}) as Record<string, unknown>;
        if (typeof refs.msCounterpartyId === "string" && refs.msCounterpartyId !== msId) {
          // A member can hold only one primary counterparty id; the POS one
          // becomes an alias (ADR 0014 auto-link semantics).
          await this.audit.recordTx(tx, {
            tenantId: tenant.id,
            actor: { system: true },
            action: "loyaltyapi.counterparty.relinked",
            entityType: "member",
            entityId: found.id,
            details: { msId, primaryMsId: refs.msCounterpartyId },
            eventKey: `loyaltyapi.counterparty.relinked:${tenant.id}:${msId}`,
          });
        }
        await linkMsCounterpartyAutoTx(tx, tenant.id, found.id, msId);
        return found.id;
      }

      // 3. New member. The card draw can rarely race — retry like the
      // admin/cashier creation flows do.
      let memberId: string | null = null;
      for (let attempt = 0; attempt < 3 && memberId === null; attempt += 1) {
        try {
          const created = await insertMemberTx(
            tx,
            { phone, ...names, birthDate: birthDate ?? undefined },
            tenant.id,
            "import_moysklad",
          );
          memberId = created.member.id;
        } catch (error) {
          if (
            attempt < 2 &&
            isUniqueViolation(error) &&
            uniqueViolationConstraint(error) === "members_tenant_card_number_key"
          ) {
            continue;
          }
          throw error;
        }
      }
      await linkMsCounterpartyAutoTx(tx, tenant.id, memberId!, msId);
      await this.audit.recordTx(tx, {
        tenantId: tenant.id,
        actor: { system: true },
        action: "loyaltyapi.counterparty.created",
        entityType: "member",
        entityId: memberId,
        details: { msId, phone },
      });
      return memberId!;
    });

    return this.toCreatedRow(await this.loadMember(tenant.id, memberId), msId);
  }

  /**
   * GET /counterparty?search=&retailStoreId= — POS buyer search: 7 digits
   * is a card number, 10+ digits a phone, otherwise a name substring.
   * Blocked/anonymized members are hidden from the till.
   */
  async searchCounterparty(
    tenant: TenantRef,
    search: string,
    retailStoreId: string | undefined,
  ): Promise<{ rows: CounterpartyRow[] }> {
    await this.resolveStore(tenant, retailStoreId);
    const query = (search ?? "").trim();
    if (query === "") return { rows: [] };

    if (/^\d{7}$/.test(query)) {
      const card = await this.members.findByCardNumber(tenant.id, Number(query));
      return { rows: card && card.member.status === "active" ? [this.toRow(card.member)] : [] };
    }
    const digits = query.replace(/\D/g, "");
    if (digits.length >= 10) {
      const found = await this.members
        .findByPhone(tenant.id, digits)
        .catch(() => null);
      return { rows: found && found.member.status === "active" ? [this.toRow(found.member)] : [] };
    }

    const page = await this.members.search(tenant.id, {
      name: query,
      status: "active",
      page: 1,
      limit: 10,
    });
    return { rows: page.items.map((item) => this.toRow(item)) };
  }

  /**
   * POST /counterparty/detail — the balance the POS shows next to the
   * buyer. meta.id is our member id (from search/creation); when the POS
   * passes its own counterparty id instead, we resolve through the link,
   * then fall back to the phone.
   */
  async counterpartyDetail(
    tenant: TenantRef,
    body: unknown,
  ): Promise<{ bonusProgram: { agentBonusBalance: number } }> {
    const payload = this.parseCounterpartyPayload(body);
    const metaId = payload.meta?.id;
    if (!metaId) throw missingParameter("meta", "Требуется идентификатор покупателя");
    await this.resolveStore(tenant, metaIdOf(payload, "retailStore"));

    const member = await this.resolveMember(tenant.id, metaId, payload.phone);
    if (!member) {
      throw loyaltyApiError(
        HttpStatus.BAD_REQUEST,
        999,
        "Покупатель не найден",
        "Покупатель не найден в программе лояльности",
        "meta.id",
      );
    }
    const card = await this.members.findById(member.id);
    return { bonusProgram: { agentBonusBalance: card.account.balancePoints } };
  }

  /** member id → tenant counterparty id (primary or alias) → phone. */
  private async resolveMember(
    tenantId: string,
    metaId: string,
    phone: string | undefined,
  ): Promise<Pick<MemberRow, "id"> | null> {
    if (isUuid(metaId)) {
      const [byId] = await this.db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, metaId), eq(members.tenantId, tenantId)))
        .limit(1);
      if (byId) return byId;
    }
    const [byLink] = await this.db
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.tenantId, tenantId),
          sql`${members.externalRefs}->>'msCounterpartyId' = ${metaId}
              or ${members.externalRefs}->'msAliasCounterpartyIds' @> ${JSON.stringify([metaId])}::jsonb`,
        ),
      )
      .limit(1);
    if (byLink) return byLink;
    if (phone) {
      const normalized = normalizePhone(phone);
      const [byPhone] = await this.db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.tenantId, tenantId), eq(members.phone, normalized)))
        .limit(1);
      if (byPhone) return byPhone;
    }
    return null;
  }

  private async loadMember(tenantId: string, memberId: string): Promise<MemberRow> {
    const [row] = await this.db
      .select()
      .from(members)
      .where(and(eq(members.id, memberId), eq(members.tenantId, tenantId)))
      .limit(1);
    return row;
  }

  private toRow(member: MemberRow): CounterpartyRow {
    const refs = (member.externalRefs ?? {}) as Record<string, unknown>;
    // Incident 2026-12-24: unnamed members used to surface as their bare
    // phone ("переименованных в номер"); the loyalty card number is what the
    // cashier actually recognizes, and the phone stays available separately.
    const name =
      fullNameOf(member) ??
      (member.cardNumber !== null
        ? `Карта №${member.cardNumber}`
        : member.phone ?? "Покупатель");
    return {
      id: member.id,
      ...(typeof refs.msCounterpartyId === "string" ? { msId: refs.msCounterpartyId } : {}),
      ...(member.cardNumber !== null ? { discountCardNumber: String(member.cardNumber) } : {}),
      ...(member.phone ? { phone: member.phone } : {}),
      name,
    };
  }

  private toCreatedRow(member: MemberRow | undefined, msId: string): CounterpartyCreated {
    const row = this.toRow(member!);
    // Echo the counterparty id the POS just presented: with alias links the
    // member's primary id may be an older counterparty, and the POS works
    // with the one it knows.
    return { ...row, msId };
  }

  private parseCounterpartyPayload(body: unknown): MsCounterpartyPayload {
    const record = asRecord(body);
    if (!record) throw missingParameter("body", "Требуется JSON-тело запроса");
    return {
      retailStore: asRecord(record.retailStore)
        ? {
            meta: (asRecord(asRecord(record.retailStore)!.meta) ?? undefined) as MsMeta | undefined,
            name: asString(asRecord(record.retailStore)!.name),
          }
        : undefined,
      meta: (asRecord(record.meta) ?? undefined) as MsMeta | undefined,
      name: asString(record.name),
      discountCardNumber: asString(record.discountCardNumber),
      phone: asString(record.phone),
      email: asString(record.email),
      legalFirstName: asString(record.legalFirstName),
      legalMiddleName: asString(record.legalMiddleName),
      legalLastName: asString(record.legalLastName),
      birthDate: asString(record.birthDate),
      sex: asString(record.sex),
      syncId: asString(record.syncId),
      statusCheck: asString(record.statusCheck),
    };
  }

  /* ----------------------------------------------------------------- */
  /* Receipt money: recalc / verify / sale / return (Loyalty API 1.0)   */
  /* ----------------------------------------------------------------- */

  /** Rubles (2 decimals, spec) → kopecks; garbage counts as zero. */
  private static toMinor(rub: unknown): number {
    const value = Number(rub);
    return Number.isFinite(value) && value > 0 ? Math.round(value * 100) : 0;
  }

  /** Kopecks → rubles with the two decimals the spec promises. */
  private static toRub(minor: number): number {
    return Math.round(minor) / 100;
  }

  private get otpEnabled(): boolean {
    return this.config.get<boolean>("otp.confirmationDisabled") !== true;
  }

  private parsePositions(body: Record<string, unknown>): PosPosition[] {
    const raw = Array.isArray(body.positions) ? body.positions : [];
    return raw.flatMap((item, index) => {
      const record = asRecord(item);
      if (!record) return [];
      const assortmentMeta = asRecord(asRecord(record.assortment)?.meta) ?? {};
      const assortmentId = asString(assortmentMeta.id) ?? null;
      const quantity = Number(record.quantity ?? 0);
      const priceMinor = LoyaltyApiService.toMinor(record.price);
      if (!Number.isFinite(quantity) || quantity <= 0) return [];
      return [
        {
          index,
          assortmentId,
          quantity: Math.round(quantity * 1000) / 1000,
          priceMinor,
          raw: record,
        },
      ];
    });
  }

  /** moysklad_products rows for the receipt positions, by MoySklad uuid. */
  private async catalogFor(tenantId: string, assortmentIds: (string | null)[]) {
    const ids = [...new Set(assortmentIds.filter((id): id is string => id !== null))];
    if (ids.length === 0) return new Map<string, typeof moyskladProducts.$inferSelect>();
    const rows = await this.db
      .select()
      .from(moyskladProducts)
      .where(
        and(
          eq(moyskladProducts.tenantId, tenantId),
          isNull(moyskladProducts.archivedAt),
          inArray(moyskladProducts.externalId, ids),
        ),
      );
    return new Map(rows.map((row) => [row.externalId, row]));
  }

  private async redemptionCapParams(tenantId: string): Promise<RedemptionCapParams | undefined> {
    const [rule] = await this.db
      .select({ parameters: loyaltyRules.parameters })
      .from(loyaltyRules)
      .where(
        and(
          eq(loyaltyRules.tenantId, tenantId),
          eq(loyaltyRules.ruleType, "redemption_cap"),
          eq(loyaltyRules.status, "active"),
        ),
      )
      .limit(1);
    return (rule?.parameters ?? undefined) as RedemptionCapParams | undefined;
  }

  /**
   * POST /retaildemand/recalc — the POS asks for the discount/redemption of
   * the draft receipt. Layers, in order:
   *   1. promotion price discounts (discount_percent/fixed — «Товар недели»,
   *      «Уценка», «LostMary 1990 ₽»…) — the same engine the receipt-patch
   *      path used (ADR 0016/0023/0028), computed BEFORE the receipt exists
   *      so the cashier sees the promo price in the POS;
   *   2. SPENDING — points allocated over the promo prices down to the
   *      MoySklad minimum price, with per-unit row splits;
   *   3. EARNING — the exact accrual preview (rules + accrual promotions)
   *      on the money part; zero when the receipt spends points (ADR 0028:
   *      a redemption receipt earns nothing, the finalize will not accrue).
   * Never fails the sale: an unresolvable member or a missing accrual rule
   * yields a valid zero response, so the cashier can always complete the
   * checkout.
   */
  async recalcRetailDemand(tenant: TenantRef, body: unknown) {
    const record = asRecord(body);
    if (!record) throw missingParameter("body", "Требуется JSON-тело запроса");
    const store = await this.resolveStore(tenant, metaIdOf(record, "retailStore"));
    const positions = this.parsePositions(record);

    const agentId = metaIdOf(record, "agent");
    const agentPayload = this.parseCounterpartyPayload(asRecord(record.agent) ?? {});
    const member = agentId
      ? await this.resolveMemberFull(tenant.id, agentId, agentPayload.phone)
      : null;
    const balance = member?.account.balancePoints ?? 0;

    const catalog = await this.catalogFor(tenant.id, positions.map((p) => p.assortmentId));
    const items = positions
      .filter((p) => p.assortmentId !== null)
      .map((p) => ({ externalId: p.assortmentId!, quantity: p.quantity }));

    // Kill switch (LOYALTY_DISABLED_TENANTS): the whole program is paused
    // for this network — no discounts, no redemption, no earn preview.
    const programOn = !isLoyaltyDisabledTenant(tenant.slug);

    // ── Layer 1: promotion price discounts.
    let discountSelection: Awaited<ReturnType<typeof selectActiveDiscount>> = {
      percent: 0,
      promotions: [],
      rejected: [],
    };
    if (programOn) {
      try {
        discountSelection = await selectActiveDiscount(
          this.db,
          tenant.id,
          store.id,
          new Date(),
          { memberId: member?.member.id ?? null, items },
        );
      } catch (error) {
        this.logger.warn(
          `recalc discount selection failed for ${tenant.slug}: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        );
      }
    }
    /** Position price after promotion discounts, kopecks (base when n/a). */
    const promoPriceMinor = (position: PosPosition): number => {
      const row = position.assortmentId ? catalog.get(position.assortmentId) : undefined;
      const minPrice =
        row && row.minPriceMinor !== null && row.minPriceMinor !== undefined
          ? row.minPriceMinor
          : null;
      const target = targetPositionPriceMinor(
        position.priceMinor,
        position.priceMinor,
        minPrice,
        discountSelection.percent,
        positionFixedDiscountMinor(discountSelection.promotions, position.assortmentId),
        positionPercentDiscount(discountSelection.promotions, position.assortmentId),
      );
      return target ?? position.priceMinor;
    };
    const promoMinorByIndex = new Map<number, number>(
      positions.map((p) => [p.index, promoPriceMinor(p)]),
    );

    const bonusProgram = asRecord(record.bonusProgram) ?? {};
    const spending = asString(bonusProgram.transactionType) === "SPENDING";
    // The spec puts preferredBonusToSpend inside bonusProgram, but the real
    // register sends it at the request ROOT (observed 2026-12-27: РМК Энтузиастов 54,
    // stepper edits came through as root-level fields while bonusProgram held
    // only transactionType). Accept both.
    const preferredRaw = bonusProgram.preferredBonusToSpend ?? record.preferredBonusToSpend;
    const preferred =
      preferredRaw === undefined || preferredRaw === null
        ? null
        : Math.max(0, Math.floor(Number(preferredRaw) || 0));
    const promoGrossMinor = positions.reduce(
      (sum, position) => sum + promoMinorByIndex.get(position.index)! * position.quantity,
      0,
    );

    // ── Layer 2: SPENDING against the promo prices.
    let spendPoints = 0;
    const basketLines: BasketLine[] = [];
    const minPrices = new Map<string, number | null>();
    for (const position of positions) {
      const row = position.assortmentId ? catalog.get(position.assortmentId) : undefined;
      if (row) {
        basketLines.push({
          productId: row.id,
          qty: position.quantity,
          unitPriceMinor: promoMinorByIndex.get(position.index)!,
        });
        minPrices.set(row.id, row.minPriceMinor);
      }
    }
    if (spending && member && programOn) {
      const cap = minPriceCapPoints(basketLines, minPrices);
      let candidate = Math.min(balance, cap);
      const params = await this.redemptionCapParams(tenant.id);
      if (params?.maxPercentOfPurchase !== undefined) {
        candidate = Math.min(
          candidate,
          Math.floor((promoGrossMinor * params.maxPercentOfPurchase) / 100 / 100),
        );
      }
      if (params?.maxPointsPerPurchase !== undefined) {
        candidate = Math.min(candidate, params.maxPointsPerPurchase);
      }
      // System-wide per-receipt ceiling — holds even with no redemption rule.
      candidate = Math.min(candidate, MAX_REDEMPTION_POINTS_PER_CHECK);
      spendPoints = Math.max(0, Math.min(candidate, preferred ?? candidate));
    }

    // ── Per-unit allocation with row splits (the spec allows splitting a
    // position so serial numbers keep matching the quantity). Units run
    // from the promo price down to the MoySklad minimum price.
    const spendMinor = spendPoints * 100;
    const emitted: EmittedPosition[] = [];
    let remaining = spendMinor;
    const sorted = [...positions].sort((a, b) => {
      const headroomOf = (position: PosPosition) => {
        const row = position.assortmentId ? catalog.get(position.assortmentId) : undefined;
        if (!row || row.minPriceMinor === null || row.minPriceMinor === undefined) return 0;
        return promoMinorByIndex.get(position.index)! - row.minPriceMinor;
      };
      return headroomOf(b) - headroomOf(a);
    });
    for (const position of sorted) {
      const row = position.assortmentId ? catalog.get(position.assortmentId) : undefined;
      const minPrice =
        row && row.minPriceMinor !== null && row.minPriceMinor !== undefined
          ? row.minPriceMinor
          : null;
      const promoMinorAt = promoMinorByIndex.get(position.index)!;
      // minPrice is non-null exactly when headroom > 0.
      const floorMinor = minPrice ?? promoMinorAt;
      const headroom = promoMinorAt - floorMinor;
      if (remaining <= 0 || headroom <= 0) {
        emitted.push({ position, quantity: position.quantity, discountedMinor: promoMinorAt });
        continue;
      }
      const absorbMax = headroom * position.quantity;
      if (remaining >= absorbMax) {
        emitted.push({ position, quantity: position.quantity, discountedMinor: floorMinor });
        remaining -= absorbMax;
        continue;
      }
      const fullUnits = Math.floor(remaining / headroom);
      const rest = remaining - fullUnits * headroom;
      if (fullUnits > 0) {
        emitted.push({ position, quantity: fullUnits, discountedMinor: floorMinor });
      }
      if (rest > 0) {
        emitted.push({ position, quantity: 1, discountedMinor: promoMinorAt - rest });
      }
      const plainUnits = position.quantity - fullUnits - (rest > 0 ? 1 : 0);
      if (plainUnits > 0) {
        emitted.push({ position, quantity: plainUnits, discountedMinor: promoMinorAt });
      }
      remaining = 0;
    }

    // ── Layer 3: EARNING preview on the money part. A receipt that spends
    // points earns nothing (ADR 0028): no preview, no earn line on the
    // receipt — the finalize records the sale without an accrual.
    let earnPoints = 0;
    if (spendPoints === 0 && member && programOn) {
      try {
        const preview = await this.ledger.previewAccrual({
          tenantId: tenant.id,
          memberId: member.member.id,
          storeId: store.id,
          amountMinor: Math.max(0, Math.round(promoGrossMinor - spendMinor)),
          items,
        });
        earnPoints = preview.points;
        this.logger.warn(
          `ACC-DIAG recalc: member=${member.member.id} store=${store.id} amountMinor=${Math.round(
            promoGrossMinor - spendMinor,
          )} previewSource=${preview.source} previewPoints=${preview.points}`,
        );
      } catch (error) {
        this.logger.warn(
          `recalc earn preview unavailable for ${tenant.slug}: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        );
      }
    }
    if (!member) {
      this.logger.warn(
        `ACC-DIAG recalc: member did not resolve (agentId=${metaIdOf(record, "agent") ?? "нет"})`,
      );
    }

    const receiptExtra = [
      spendPoints > 0 ? `Списано ${spendPoints} б.` : null,
      earnPoints > 0 ? `Начислено ${earnPoints} б.` : null,
    ]
      .filter(Boolean)
      .join("\n");

    return {
      agent: asRecord(record.agent) ?? {},
      positions: emitted.map((row) => {
        // The MoySklad position discount percent scales the receipt BASE
        // price, so it must express promo + redemption combined.
        const base = row.position.priceMinor;
        const percent =
          base > 0 ? (discountPercentForTarget(base, row.discountedMinor) ?? 0) : 0;
        return {
          ...row.position.raw,
          quantity: row.quantity,
          price: LoyaltyApiService.toRub(base),
          discountPercent: Math.round(percent * 100) / 100,
          discountedPrice: LoyaltyApiService.toRub(row.discountedMinor),
        };
      }),
      bonusProgram: {
        transactionType: spending ? "SPENDING" : "EARNING",
        agentBonusBalance: balance,
        bonusValueToSpend: spendPoints,
        bonusValueToEarn: earnPoints,
        agentBonusBalanceAfter: balance - spendPoints + earnPoints,
        paidByBonusPoints: LoyaltyApiService.toRub(spendMinor),
        ...(receiptExtra !== "" ? { receiptExtraInfo: receiptExtra } : {}),
      },
      needVerification: spendPoints > 0 && this.otpEnabled,
    };
  }
  /**
   * POST /retaildemand/verify — sends the confirmation code to the buyer
   * (messenger, else a voice call) and returns it to the POS, as the spec
   * requires. The code is informational: the sale finalize does not and can
   * not check it (the POS never echoes it back).
   */
  async verifyRetailDemand(tenant: TenantRef, body: unknown) {
    const record = asRecord(body);
    if (!record) throw missingParameter("body", "Требуется JSON-тело запроса");
    await this.resolveStore(tenant, metaIdOf(record, "retailStore"));
    const counterpartyId = asString(record.counterpartyId);
    if (!counterpartyId) throw missingParameter("counterpartyId", "Требуется идентификатор покупателя");
    const member = await this.resolveMemberFull(tenant.id, counterpartyId, asString(record.phone));
    if (!member) {
      throw loyaltyApiError(
        HttpStatus.BAD_REQUEST,
        999,
        "Покупатель не найден",
        "Покупатель не найден в программе лояльности",
        "counterpartyId",
      );
    }
    if (!this.otpEnabled) {
      return {
        verificationCode: "000000",
        timeForRepeat: 30,
        messageForCashier: "Подтверждение кодом отключено — списание будет выполнено сразу",
      };
    }
    const { code, channel } = await this.verification.startPosVerification(
      tenant.slug,
      tenant.name,
      member.account.id,
    );
    return {
      verificationCode: code,
      timeForRepeat: 30,
      messageForCashier:
        channel === "voice"
          ? `Код продиктован покупателю звонком: ${code}`
          : `Код отправлен покупателю сообщением: ${code}`,
    };
  }

  /**
   * POST /retaildemand — the sale is through: burn the redeemed points and
   * record the purchase with the accrual (the ledger math is ours, the POS
   * numbers are informational). Idempotent per receipt id; replays change
   * nothing.
   */
  async createRetailDemand(tenant: TenantRef, body: unknown): Promise<void> {
    const record = asRecord(body);
    if (!record) throw missingParameter("body", "Требуется JSON-тело запроса");
    const store = await this.resolveStore(tenant, metaIdOf(record, "retailStore"));
    const receiptId = asString(asRecord(record.meta)?.id);
    if (!receiptId) throw missingParameter("meta", "Требуется идентификатор продажи");

    const agentId = metaIdOf(record, "agent");
    const agentPayload = this.parseCounterpartyPayload(asRecord(record.agent) ?? {});
    const member = agentId
      ? await this.resolveMemberFull(tenant.id, agentId, agentPayload.phone)
      : null;

    const bonusProgram = asRecord(record.bonusProgram) ?? {};
    // Kill switch (LOYALTY_DISABLED_TENANTS): the purchase is still recorded
    // (monthly-spend stats keep counting), but nothing is burned or earned —
    // the resume stays consistent because returns keep compensating.
    const programOn = !isLoyaltyDisabledTenant(tenant.slug);
    // Same root-level fallback as recalc: the register has been seen carrying
    // bonus fields outside bonusProgram.
    const spendPoints = programOn
      ? Math.max(
          0,
          Math.floor(Number(bonusProgram.bonusValueToSpend ?? record.bonusValueToSpend ?? 0) || 0),
        )
      : 0;
    const cashMinor = LoyaltyApiService.toMinor(record.cashSum);
    const noCashMinor = LoyaltyApiService.toMinor(record.noCashSum);
    const moneyMinor = cashMinor + noCashMinor;
    const momentRaw = asString(record.moment);
    const purchasedAt = momentRaw ? new Date(momentRaw.replace(" ", "T") + "Z") : undefined;

    const positions = this.parsePositions(record);
    const catalog = await this.catalogFor(tenant.id, positions.map((p) => p.assortmentId));
    const basketLines: BasketLine[] = [];
    for (const position of positions) {
      const row = position.assortmentId ? catalog.get(position.assortmentId) : undefined;
      const discounted = asString(position.raw.discountedPrice);
      const unitMinor = discounted !== undefined
        ? LoyaltyApiService.toMinor(discounted)
        : position.priceMinor;
      if (row) {
        basketLines.push({ productId: row.id, qty: position.quantity, unitPriceMinor: unitMinor });
      }
    }

    if (!member) {
      // A sale without a loyalty buyer: nothing to record, the checkout
      // must succeed silently.
      await this.audit.recordAsync({
        tenantId: tenant.id,
        actor: { system: true },
        action: "loyaltyapi.sale.unlinked",
        entityType: "purchase",
        entityId: receiptId,
        details: { receiptId, moneyMinor },
        eventKey: `loyaltyapi.sale.unlinked:${tenant.id}:${receiptId}`,
      });
      return;
    }

    // 1. The redemption: prefer the pending POS request (created by no one
    // else — we do not create pending requests), else a direct burn. A
    // pending request is adopted only when its amount matches the receipt:
    // completing a larger panel request would burn points the receipt never
    // discounted (partial redemption, ADR 0028).
    let redemptionRequestId: string | null = null;
    if (spendPoints > 0) {
      const [pending] = await this.db
        .select({
          id: redemptionRequests.id,
          pointsRequested: redemptionRequests.pointsRequested,
        })
        .from(redemptionRequests)
        .where(
          and(
            eq(redemptionRequests.tenantId, tenant.id),
            eq(redemptionRequests.accountId, member.account.id),
            eq(redemptionRequests.storeId, store.id),
            eq(redemptionRequests.status, "pending_verification"),
          ),
        )
        .orderBy(desc(redemptionRequests.createdAt))
        .limit(1);
      if (pending && pending.pointsRequested === spendPoints) {
        const confirmed = await this.ledger.completeRedemption(pending.id);
        redemptionRequestId = confirmed.id;
      } else {
        if (pending) {
          await this.audit.recordAsync({
            tenantId: tenant.id,
            actor: { system: true },
            action: "loyaltyapi.sale.pending_skipped",
            entityType: "purchase",
            entityId: receiptId,
            details: {
              receiptId,
              pendingId: pending.id,
              pendingPoints: pending.pointsRequested,
              receiptPoints: spendPoints,
            },
            eventKey: `loyaltyapi.sale.pending_skipped:${tenant.id}:${receiptId}`,
          });
        }
        const shell = await this.ledger.createRedemption({
          tenantId: tenant.id,
          accountId: member.account.id,
          storeId: store.id,
          employeeId: null,
          purchaseAmountMinor: moneyMinor + spendPoints * 100,
          pointsRequested: spendPoints,
          basket: basketLines,
        });
        const confirmed = await this.ledger.completeRedemption(shell.id);
        redemptionRequestId = confirmed.id;
      }
    }

    // 1b. Cashier-applied manual discount (register «Скидка на чек»): the POS
    // sends no bonusValueToSpend for those, but the receipt's paid total is
    // lower than the promotion-explained price. The missing money part is the
    // member's redemption in rubles — burn exactly that many points (capped
    // at the balance), so the ledger matches what the buyer actually paid.
    // Opt-out: LOYALTY_API_MANUAL_REDEMPTION=false.
    if (
      spendPoints === 0 &&
      redemptionRequestId === null &&
      programOn &&
      manualRedemptionEnabled()
    ) {
      let manualPoints = await this.manualRedemptionPoints(
        tenant,
        member.account.balancePoints,
        positions,
        moneyMinor,
        spendPoints * 100,
        purchasedAt ?? new Date(),
        store.id,
      );
      manualPoints = Math.min(manualPoints, MAX_REDEMPTION_POINTS_PER_CHECK);
      if (manualPoints > 0) {
        const shell = await this.ledger.createRedemption({
          tenantId: tenant.id,
          accountId: member.account.id,
          storeId: store.id,
          employeeId: null,
          purchaseAmountMinor: moneyMinor + manualPoints * 100,
          pointsRequested: manualPoints,
          basket: basketLines,
        });
        const confirmed = await this.ledger.completeRedemption(shell.id);
        redemptionRequestId = confirmed.id;
        await this.audit.recordAsync({
          tenantId: tenant.id,
          actor: { system: true },
          action: "loyaltyapi.sale.manual_redemption",
          entityType: "purchase",
          entityId: receiptId,
          details: {
            receiptId,
            points: manualPoints,
            balanceBefore: member.account.balancePoints,
          },
          eventKey: `loyaltyapi.sale.manual_redemption:${tenant.id}:${receiptId}`,
        });
      }
    }

    // 2. The purchase + accrual (the ledger computes the earn itself) —
    // except when the receipt redeemed points (POS spend or a manual
    // discount auto-burn): such a receipt earns nothing (ADR 0028), the
    // ledger records only the purchase and the redemption link.
    await this.ledger.accrue({
      tenantId: tenant.id,
      accountId: member.account.id,
      memberId: member.member.id,
      storeId: store.id,
      employeeId: null,
      amountMinor: moneyMinor,
      externalRef: `ms:loyaltyapi:${receiptId}`,
      skipAccrual: redemptionRequestId !== null || !programOn,
      basket: basketLines,
      items: positions
        .filter((p) => p.assortmentId !== null)
        .map((p) => ({ externalId: p.assortmentId!, quantity: p.quantity })),
      redemptionRequestId,
      purchasedAt: purchasedAt && !Number.isNaN(purchasedAt.getTime()) ? purchasedAt : undefined,
      idempotencyKey: `loyaltyapi:${tenant.id}:${receiptId}`,
      source: "system",
    });

    // 3. Discount-promotion bookkeeping (ADR 0023): the POS applied what
    // recalc returned. Record one application per stacked discount
    // promotion against the receipt key, so per-member limits keep
    // counting — the autopatch path does the same for the networks it
    // serves, and without this the LoyaltyAPI networks would have limits
    // that never fill. Bookkeeping must never fail a checkout.
    if (!programOn) return;

    try {
      await this.recordDiscountApplications(
        tenant,
        receiptId,
        member.member.id,
        store.id,
        positions,
        purchasedAt && !Number.isNaN(purchasedAt.getTime()) ? purchasedAt : new Date(),
      );
    } catch (error) {
      this.logger.warn(
        `discount application bookkeeping failed for ${tenant.slug} receipt ${receiptId}: ${
          error instanceof Error ? error.message : "unknown"
        }`,
      );
    }
  }

  /**
   * Records one promotion application per stacked discount promotion for a
   * finalized receipt (ADR 0023 bookkeeping): deduped by the receipt key so
   * replays never double-count against the per-member limits, and audited
   * the same way the autopatch path audits its applied discounts.
   */
  private async recordDiscountApplications(
    tenant: TenantRef,
    receiptId: string,
    memberId: string,
    storeId: string,
    positions: PosPosition[],
    at: Date,
  ): Promise<void> {
    const items = positions
      .filter((position) => position.assortmentId !== null)
      .map((position) => ({ externalId: position.assortmentId!, quantity: position.quantity }));
    const selection = await selectActiveDiscount(this.db, tenant.id, storeId, at, {
      memberId,
      items,
    });
    for (const promotion of selection.promotions) {
      await this.db
        .insert(promotionApplications)
        .values({
          promotionId: promotion.id,
          promotionVersion: promotion.version,
          ledgerEntryId: null,
          receiptKey: `ms:loyaltyapi:${receiptId}`,
          memberId,
        })
        .onConflictDoNothing();
      await this.audit.recordAsync({
        actor: { system: true },
        tenantId: tenant.id,
        action: "promotion.discount_applied",
        entityType: "promotion",
        entityId: promotion.id,
        eventKey: `promotion.discount_applied:loyaltyapi:${receiptId}:${promotion.id}:${promotion.version}:${promotion.kind}`,
        details: {
          promotionVersion: promotion.version,
          kind: promotion.kind,
          percent: promotion.percent,
          amountMinor: promotion.amountMinor,
          targetExternalIds: promotion.targetExternalIds,
          totalPercent: selection.percent,
          entity: "loyaltyapi",
          documentId: receiptId,
          storeId,
          memberId,
        },
      });
    }
  }

  /**
   * Kopecks of the receipt the active promotions cannot explain: the register
   * manual discount the cashier charged off the buyer's points. Detection is
   * money-based — gross base prices minus the promotion-explained price minus
   * what the buyer actually paid — so it does not depend on how the register
   * distributes its discount percent across positions. A kopeck-scale residual
   * (rounding, card fees paid as cash+card split) is ignored.
   */
  private async manualRedemptionPoints(
    tenant: TenantRef,
    balancePoints: number,
    positions: PosPosition[],
    moneyMinor: number,
    spendMinor: number,
    at: Date,
    storeId?: string,
  ): Promise<number> {
    if (balancePoints <= 0 || moneyMinor <= 0) return 0; // money guard below
    let selection: Awaited<ReturnType<typeof selectActiveDiscount>> = {
      percent: 0,
      promotions: [],
      rejected: [],
    };
    if (storeId) {
      try {
        selection = await selectActiveDiscount(this.db, tenant.id, storeId, at, {
          memberId: null,
          items: null,
        });
      } catch (error) {
        this.logger.warn(
          `manual redemption: discount selection failed for ${tenant.slug}: ${
            error instanceof Error ? error.message : "unknown"
          }`,
        );
      }
    }
    const catalog = await this.catalogFor(
      tenant.id,
      positions.map((p) => p.assortmentId),
    );
    const lines: ManualDiscountLine[] = positions.map((position) => {
      const row = position.assortmentId ? catalog.get(position.assortmentId) : undefined;
      const minPrice =
        row && row.minPriceMinor !== null && row.minPriceMinor !== undefined
          ? row.minPriceMinor
          : null;
      const promoUnit =
        targetPositionPriceMinor(
          position.priceMinor,
          position.priceMinor,
          minPrice,
          selection.percent,
          positionFixedDiscountMinor(selection.promotions, position.assortmentId),
          positionPercentDiscount(selection.promotions, position.assortmentId),
        ) ?? position.priceMinor;
      return { baseMinor: position.priceMinor, promoUnitMinor: promoUnit, qty: position.quantity };
    });
    return manualDiscountPoints(lines, moneyMinor, spendMinor, balancePoints);
  }

  /**
   * POST /retailsalesreturn — compensate the linked sale: reverse the
   * accrual proportionally and return the redeemed points. Unresolvable
   * returns are audited for the manual flow (same as the webhook intake).
   */
  async createRetailSalesReturn(tenant: TenantRef, body: unknown): Promise<void> {
    const record = asRecord(body);
    if (!record) throw missingParameter("body", "Требуется JSON-тело запроса");
    const returnId = asString(asRecord(record.meta)?.id);
    if (!returnId) throw missingParameter("meta", "Требуется идентификатор возврата");
    const demandId = metaIdOf(record, "demand");
    const moneyMinor =
      LoyaltyApiService.toMinor(record.cashSum) + LoyaltyApiService.toMinor(record.noCashSum);

    let purchaseId: string | null = null;
    if (demandId) {
      const [sale] = await this.db
        .select({ id: purchases.id })
        .from(purchases)
        .where(
          and(
            eq(purchases.tenantId, tenant.id),
            eq(purchases.externalRef, `ms:loyaltyapi:${demandId}`),
          ),
        )
        .limit(1);
      purchaseId = sale?.id ?? null;
    }
    if (!purchaseId) {
      // No demand link (the MoySklad return document does not carry one):
      // match a recent MS-source purchase of this buyer by the exact amount.
      const agentId = metaIdOf(record, "agent");
      const agentPayload = this.parseCounterpartyPayload(asRecord(record.agent) ?? {});
      const member = agentId
        ? await this.resolveMemberFull(tenant.id, agentId, agentPayload.phone)
        : null;
      if (member && moneyMinor > 0) {
        const rows = await this.db
          .select({ id: purchases.id })
          .from(purchases)
          .where(
            and(
              eq(purchases.tenantId, tenant.id),
              eq(purchases.memberId, member.member.id),
              eq(purchases.amountMinor, moneyMinor),
              sql`${purchases.externalRef} like 'ms:loyaltyapi:%'`,
              sql`${purchases.purchasedAt} > now() - interval '30 days'`,
              sql`not exists (select 1 from purchase_refunds r where r.purchase_id = ${purchases.id})`,
            ),
          )
          .limit(2);
        if (rows.length === 1) purchaseId = rows[0].id;
      }
    }

    if (!purchaseId || moneyMinor <= 0) {
      await this.audit.recordAsync({
        tenantId: tenant.id,
        actor: { system: true },
        action: "loyaltyapi.return.unhandled",
        entityType: "purchase",
        entityId: returnId,
        details: { returnId, demandId, moneyMinor },
        eventKey: `loyaltyapi.return.unhandled:${tenant.id}:${returnId}`,
      });
      return;
    }
    // The legacy webhook intake also sees this return (partially cut-over
    // networks keep it alive): whoever claims the return id first owns the
    // compensation, the loser skips — a double refund would reverse the
    // member's points twice.
    if (!(await claimReturnCompensation(this.db, tenant.id, returnId, "loyaltyapi"))) {
      this.logger.log(
        `return ${tenant.slug}: ${returnId} already claimed by the legacy webhook intake — skipping`,
      );
      return;
    }
    let refund: Awaited<ReturnType<typeof this.ledger.refundPurchase>>;
    try {
      refund = await this.ledger.refundPurchase(purchaseId, {
        employeeId: null,
        amountMinor: moneyMinor,
        reason: `MoySklad return ${returnId}`,
        source: "admin_panel",
      });
    } catch (error) {
      // The POS (or MoySklad's retry) replays the same return after a fully
      // applied compensation: answer success — the ledger is already right.
      const message = error instanceof Error ? error.message : "unknown";
      if (/уже полностью возвращён|можно вернуть ещё/i.test(message)) {
        this.logger.log(
          `return ${tenant.slug}: ${returnId} replay after full refund — ok`,
        );
        return;
      }
      throw error;
    }
    // Same trail as the webhook intake: every compensated return must be
    // findable in audit_logs (the ledger reason alone cost an investigation
    // on 2026-12-18 — a POS-side receipt mismatch traced back to this path).
    await this.audit.recordAsync({
      tenantId: tenant.id,
      actor: { system: true },
      action: "loyaltyapi.return.compensated",
      entityType: "purchase",
      entityId: returnId,
      details: {
        returnId,
        demandId,
        purchaseId,
        moneyMinor,
        refundedMinor: refund.refund.amountMinor,
        pointsReturned: refund.refund.pointsReturned,
        pointsReversed: refund.refund.pointsReversed,
      },
      eventKey: `loyaltyapi.return.compensated:${tenant.id}:${returnId}`,
    });
  }

  /** GET /giftcard — no gift certificates in this program. */
  giftcardNotFound(): never {
    throw loyaltyApiError(
      HttpStatus.NOT_FOUND,
      999,
      "Сертификат не найден",
      "Подарочные сертификаты не поддерживаются этой программой лояльности",
    );
  }

  /** member id → counterparty id (primary/alias) → phone, with account. */
  private async resolveMemberFull(
    tenantId: string,
    metaId: string,
    phone: string | undefined,
  ): Promise<{ member: MemberRow; account: { id: string; balancePoints: number; status: string } } | null> {
    const row = await this.resolveMember(tenantId, metaId, phone);
    if (!row) return null;
    const card = await this.members.findById(row.id);
    return { member: card.member, account: card.account };
  }
}

interface PosPosition {
  index: number;
  assortmentId: string | null;
  quantity: number;
  priceMinor: number;
  raw: Record<string, unknown>;
}

interface EmittedPosition {
  position: PosPosition;
  quantity: number;
  /** Kopecks per unit the buyer finally pays (promo ± redemption applied). */
  discountedMinor: number;
}

/** One receipt line reduced to what the manual-discount math needs. */
export interface ManualDiscountLine {
  /** MoySklad base unit price, kopecks. */
  baseMinor: number;
  /** Unit price the active promotions explain, kopecks (min-price clamped). */
  promoUnitMinor: number;
  qty: number;
}

/**
 * Points the receipt's unexplained money part is worth: the promotion-
 * explained price minus what the buyer actually paid (cash/card) minus what
 * was already paid in points. A sub-ruble residue (percent rounding across
 * positions) is ignored; the burn is capped at the balance.
 */
export function manualDiscountPoints(
  lines: ManualDiscountLine[],
  moneyMinor: number,
  spendMinor: number,
  balancePoints: number,
): number {
  if (balancePoints <= 0) return 0;
  let promoMinor = 0;
  for (const line of lines) {
    promoMinor += Math.round(line.promoUnitMinor * line.qty);
  }
  const manualMinor = promoMinor - moneyMinor - spendMinor;
  // Below one ruble: rounding residue, not a redemption.
  if (manualMinor < 100) return 0;
  const capMinor = Math.min(manualMinor, balancePoints * 100);
  return Math.floor(capMinor / 100);
}

/**
 * Register manual discounts burn points automatically (the day-to-day
 * redemption path of this network). LOYALTY_API_MANUAL_REDEMPTION=false opts
 * out — e.g. while auditing an incident.
 */
export function manualRedemptionEnabled(): boolean {
  const raw = (process.env.LOYALTY_API_MANUAL_REDEMPTION ?? "").trim().toLowerCase();
  return raw !== "false" && raw !== "0" && raw !== "off";
}
