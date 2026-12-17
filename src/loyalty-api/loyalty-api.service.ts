import { HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import { and, eq, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import {
  members,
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
import { loyaltyApiError, missingParameter } from "./loyalty-api.errors.js";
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
}

interface StoreRow {
  id: string;
  name: string;
  status: string;
}

/** Buyer row in the MoySklad search/detail shape (Loyalty API 1.0). */
export interface CounterpartyRow {
  id: string;
  msId?: string;
  name?: string;
  discountCardNumber?: string;
  phone?: string;
}

/** Payload of POST /counterparty (creating a buyer from the POS). */
export interface CounterpartyCreated {
  id: string;
  msId: string;
  name?: string;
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

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly members: MembersService,
    private readonly audit: AuditService,
  ) {}

  async resolveTenant(slug: string): Promise<TenantRef> {
    const [tenant] = await this.db
      .select({ id: tenants.id, slug: tenants.slug })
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

  /** POS retailStore id (MoySklad store uuid) → our store, tenant-scoped. */
  private async resolveStore(tenantId: string, retailStoreId: string | undefined): Promise<StoreRow> {
    if (!retailStoreId) {
      throw missingParameter("retailStoreId", "Требуется указать точку продаж");
    }
    const [store] = await this.db
      .select({ id: stores.id, name: stores.name, status: stores.status })
      .from(stores)
      .where(and(eq(stores.tenantId, tenantId), eq(stores.externalId, retailStoreId)))
      .limit(1);
    if (!store || store.status !== "active") {
      throw missingParameter("retailStoreId", "Точка продаж не найдена в программе лояльности");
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
    await this.resolveStore(tenant.id, retailStoreId);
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
    await this.resolveStore(tenant.id, retailStoreId);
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
    await this.resolveStore(tenant.id, metaIdOf(payload, "retailStore"));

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
    return {
      id: member.id,
      ...(typeof refs.msCounterpartyId === "string" ? { msId: refs.msCounterpartyId } : {}),
      ...(member.cardNumber !== null ? { discountCardNumber: String(member.cardNumber) } : {}),
      ...(member.phone ? { phone: member.phone } : {}),
      ...(fullNameOf(member) ? { name: fullNameOf(member)! } : {}),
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
}
