import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { AuditService, type AuditActor } from '../audit/audit.service.js';
import { DB, type Db } from '../database/database.module.js';
import {
  moyskladProducts,
  promotionCombinations,
  promotions,
  promotionRules,
  promotionStores,
  stores,
  systemSettings,
  tenants,
} from '../database/schema.js';
import type { CombinationMode } from './promotion-combination.js';
import {
  discountTargetingError,
  discountTargetOverlapConflicts,
  type TargetedDiscountLike,
} from './discount-targeting.js';
import type {
  CreatePromotionDto,
  PromotionStatus,
  UpdatePromotionDto,
} from './dto/promotion.dto.js';

export type PromotionRow = typeof promotions.$inferSelect;
export type PromotionListItem = PromotionRow & {
  combinesWithCount: number;
  ruleType: string | null;
};
export const SLOT_SETTINGS_KEY = 'promotions.max_active';
/** Per-network limit on simultaneously active promotions (28.12: 100). */
const SLOT_DEFAULT = 100;
const SYSTEM_ACTOR: AuditActor = { system: true };

const TRANSITIONS: Record<PromotionStatus, PromotionStatus[]> = {
  draft: ['scheduled', 'active', 'archived'],
  scheduled: ['active', 'archived'],
  active: ['suspended', 'finished'],
  suspended: ['active', 'finished', 'archived'],
  finished: ['archived'],
  archived: [],
};

export interface PromotionDetail extends PromotionRow {
  storeIds: string[];
  rules: { ruleType: string; parameters: Record<string, unknown> }[];
  combinesWith: string[];
}

export interface PromotionMutationContext {
  actor: AuditActor;
  ip?: string;
}

@Injectable()
export class PromotionsService implements OnModuleInit {
  private readonly logger = new Logger(PromotionsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly audit: AuditService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.db
      .insert(systemSettings)
      .values({
        key: SLOT_SETTINGS_KEY,
        value: { maxActive: SLOT_DEFAULT },
        description: 'Одновременный лимит активных акций на одну сеть',
      })
      // Апсерт (а не только конфликт-игнор): если лимит в строке уже был
      // повышен/понижен вручную, при каждом старте выравниваем его на
      // актуальный дефолт релиза (100 на сеть с 28.12, было 50 на платформу).
      .onConflictDoUpdate({
        target: systemSettings.key,
        set: { value: { maxActive: SLOT_DEFAULT } },
      });
  }

  async maxActiveSlots(): Promise<number> {
    return this.readMaxActiveSlots(this.db);
  }

  private async readMaxActiveSlots(tx: Db): Promise<number> {
    const [row] = await tx
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, SLOT_SETTINGS_KEY))
      .limit(1);
    const value = (row?.value as { maxActive?: number } | null)?.maxActive;
    return typeof value === 'number' && value > 0 ? value : SLOT_DEFAULT;
  }

  /**
   * Slot limit is per network: each tenant may run up to `maxActive`
   * promotions at once (28.12 fix — the count used to be platform-wide, so
   * one network's promotions ate the other network's slots).
   */
  private async activateWithinSlotLimit(
    tx: Db,
    tenantId: string,
    promotionId: string,
    updatedAt: Date,
  ): Promise<boolean> {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${SLOT_SETTINGS_KEY}))`,
    );
    const max = await this.readMaxActiveSlots(tx);
    const [row] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(promotions)
      .where(
        and(
          eq(promotions.status, 'active'),
          eq(promotions.tenantId, tenantId),
        ),
      );
    if ((row?.count ?? 0) >= max) return false;
    // «Акция действует с момента активации» (17.12 приёмка, решение
    // пользователя): активация заполняет startsAt = сейчас, только если даты
    // старта нет вовсе — явно заданную (в том числе в прошлом, для окон и
    // фикстур) не трогаем. Иначе движок отбирал акцию и на проведённые
    // ранее чеки (окно poller'а) — скидка ложилась задним числом.
    await tx
      .update(promotions)
      .set({
        status: 'active',
        updatedAt,
        startsAt: sql`coalesce(${promotions.startsAt}, ${updatedAt.toISOString()}::timestamptz)`,
      })
      .where(eq(promotions.id, promotionId));
    return true;
  }

  /**
   * Slot usage report. `max` is the per-network limit; `used` is the active
   * count within the requested scope (one network's count when tenantId is
   * given, the platform-wide sum otherwise — the admin UI renders per-network
   * chips when the scope covers both networks).
   */
  async slotsReport(tenantId: string | null = null): Promise<{
    max: number;
    used: number;
    byTenant: {
      tenantId: string;
      tenantName: string;
      active: number;
      scheduled: number;
    }[];
  }> {
    const [rows, max] = await Promise.all([
      this.db
        .select({
          tenantId: promotions.tenantId,
          tenantName: tenants.name,
          status: promotions.status,
          count: sql<number>`count(*)::int`,
        })
        .from(promotions)
        .innerJoin(tenants, eq(tenants.id, promotions.tenantId))
        .where(
          and(
            inArray(promotions.status, ['active', 'scheduled']),
            ...(tenantId ? [eq(promotions.tenantId, tenantId)] : []),
          ),
        )
        .groupBy(promotions.tenantId, tenants.name, promotions.status),
      this.maxActiveSlots(),
    ]);
    const map = new Map<
      string,
      {
        tenantId: string;
        tenantName: string;
        active: number;
        scheduled: number;
      }
    >();
    for (const row of rows) {
      const entry = map.get(row.tenantId) ?? {
        tenantId: row.tenantId,
        tenantName: row.tenantName,
        active: 0,
        scheduled: 0,
      };
      if (row.status === 'active') entry.active = row.count;
      if (row.status === 'scheduled') entry.scheduled = row.count;
      map.set(row.tenantId, entry);
    }
    const byTenant = [...map.values()].sort((a, b) => b.active - a.active);
    return {
      max,
      used: byTenant.reduce((sum, t) => sum + t.active, 0),
      byTenant,
    };
  }

  async create(
    dto: CreatePromotionDto,
    tenantId: string,
    createdBy: string,
    context?: PromotionMutationContext,
  ): Promise<PromotionDetail> {
    return this.createInternal(dto, tenantId, createdBy, context);
  }

  private async createInternal(
    dto: CreatePromotionDto,
    tenantId: string,
    createdBy: string,
    context?: PromotionMutationContext,
    source?: PromotionDetail,
  ): Promise<PromotionDetail> {
    const startsAt = this.parseDateBound(dto.startsAt, 'startsAt');
    const endsAt = this.parseDateBound(dto.endsAt, 'endsAt');
    this.validatePeriod(startsAt, endsAt);
    this.validateCombination(dto.combinationMode ?? 'none', dto.combinesWith);
    this.validateRules(dto.rules);
    this.validateLimits(dto.limits ?? {});
    if (dto.conditions !== undefined) this.validateConditions(dto.conditions);
    this.assertDiscountTargeting(
      dto.rules,
      (dto.conditions ?? {}) as Record<string, unknown>,
    );
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(promotions)
        .values({
          tenantId,
          title: dto.title,
          description: dto.description ?? null,
          startsAt,
          endsAt,
          timezone: dto.timezone ?? 'Europe/Moscow',
          priority: dto.priority ?? 100,
          combinationMode: dto.combinationMode ?? 'none',
          limits: (dto.limits ?? {}) as Record<string, unknown>,
          audience: (dto.audience ?? {}) as Record<string, unknown>,
          conditions: (dto.conditions ?? {}) as Record<string, unknown>,
          createdBy: createdBy || null,
        })
        .returning();
      await this.replaceStoresAndRules(
        tx,
        tenantId,
        row.id,
        dto.storeIds ?? [],
        dto.rules,
      );
      if (dto.combinesWith !== undefined && dto.combinesWith.length > 0) {
        await this.replaceCombinations(tx, tenantId, row.id, dto.combinesWith);
      }
      const detail = await this.readById(tx, row.id);
      const actor = context?.actor ?? SYSTEM_ACTOR;
      await this.audit.recordTx(tx, {
        actor,
        tenantId,
        action: source ? 'promotion.cloned' : 'promotion.created',
        entityType: 'promotion',
        entityId: row.id,
        details: source
          ? {
              sourceId: source.id,
              sourceTitle: source.title,
              after: this.snapshot(detail),
            }
          : { after: this.snapshot(detail) },
        ip: context?.ip,
      });
      return detail;
    });
  }

  async findById(id: string): Promise<PromotionDetail> {
    return this.readById(this.db, id);
  }

  private async readById(
    tx: Db,
    id: string,
    forUpdate = false,
  ): Promise<PromotionDetail> {
    const query = tx
      .select()
      .from(promotions)
      .where(eq(promotions.id, id))
      .limit(1);
    const [row] = forUpdate ? await query.for('update') : await query;
    if (!row) throw new NotFoundException('Promotion not found');
    const [storeRows, ruleRows, partnerRows] = await Promise.all([
      tx
        .select({ storeId: promotionStores.storeId })
        .from(promotionStores)
        .where(eq(promotionStores.promotionId, id)),
      tx
        .select({
          ruleType: promotionRules.ruleType,
          parameters: promotionRules.parameters,
        })
        .from(promotionRules)
        .where(eq(promotionRules.promotionId, id))
        .orderBy(promotionRules.id),
      tx
        .select({
          allowedPromotionId: promotionCombinations.allowedPromotionId,
        })
        .from(promotionCombinations)
        .where(eq(promotionCombinations.promotionId, id)),
    ]);
    return {
      ...row,
      storeIds: storeRows.map((s) => s.storeId).sort(),
      rules: ruleRows.map((r) => ({
        ruleType: r.ruleType,
        parameters: r.parameters as Record<string, unknown>,
      })),
      combinesWith: partnerRows.map((p) => p.allowedPromotionId).sort(),
    };
  }

  async list(
    tenantId: string | null,
    status?: string,
    query?: string,
  ): Promise<PromotionListItem[]> {
    const searchIds =
      query && tenantId
        ? await this.idsMatchingSearch(tenantId, query)
        : null;
    // Nothing matched (or a typo'd query): an honest empty page instead of
    // an inArray([]) which some drizzle versions refuse outright.
    if (searchIds !== null && searchIds.length === 0) return [];
    const rows = await this.db
      .select()
      .from(promotions)
      .where(
        and(
          ...(tenantId ? [eq(promotions.tenantId, tenantId)] : []),
          ...(searchIds !== null ? [inArray(promotions.id, searchIds)] : []),
        ),
      )
      .orderBy(promotions.priority, promotions.createdAt);
    const combinationRows = await this.db
      .select({ promotionId: promotionCombinations.promotionId })
      .from(promotionCombinations)
      .innerJoin(
        promotions,
        eq(promotions.id, promotionCombinations.promotionId),
      )
      .where(tenantId ? eq(promotions.tenantId, tenantId) : undefined);
    const counts = new Map<string, number>();
    for (const row of combinationRows) {
      counts.set(row.promotionId, (counts.get(row.promotionId) ?? 0) + 1);
    }
    const ruleRows = await this.db
      .select({
        promotionId: promotionRules.promotionId,
        ruleType: promotionRules.ruleType,
      })
      .from(promotionRules)
      .innerJoin(promotions, eq(promotions.id, promotionRules.promotionId))
      .where(tenantId ? eq(promotions.tenantId, tenantId) : undefined)
      .orderBy(promotionRules.id);
    const ruleTypes = new Map<string, string>();
    for (const row of ruleRows) {
      if (!ruleTypes.has(row.promotionId))
        ruleTypes.set(row.promotionId, row.ruleType);
    }
    const items: PromotionListItem[] = rows.map((row) => ({
      ...row,
      combinesWithCount: counts.get(row.id) ?? 0,
      ruleType: ruleTypes.get(row.id) ?? null,
    }));
    return status ? items.filter((r) => r.status === status) : items;
  }

  /**
   * Free-text search over promotions (28.12): by title, or by a product the
   * promotion targets or triggers on. Products are resolved by name/article/
   * external id in the tenant catalog (moysklad_products), then matched
   * against the jsonb id lists in promotion_rules.parameters.targetExternalIds
   * and promotions.conditions.products.externalIds. Returns promotion ids;
   * an empty array means "no promotion matches".
   */
  private async idsMatchingSearch(
    tenantId: string,
    rawQuery: string,
  ): Promise<string[]> {
    const query = rawQuery.trim();
    if (!query) return [];
    const like = `%${query.replace(/[\\%_]/g, '\\$&')}%`;

    // 1. Catalog products matching the text (limit keeps the id list sane).
    const productRows = await this.db
      .select({ externalId: moyskladProducts.externalId })
      .from(moyskladProducts)
      .where(
        and(
          eq(moyskladProducts.tenantId, tenantId),
          sql`(
            ${moyskladProducts.name} ilike ${like}
            or ${moyskladProducts.article} ilike ${like}
            or ${moyskladProducts.externalId} = ${query}
          )`,
        ),
      )
      .limit(200);
    // The raw query itself is a candidate id too: a pasted MoySklad UUID
    // matches the jsonb lists even when the catalog row is missing/archived.
    const targets = [
      ...new Set(productRows.map((row) => row.externalId).concat(query)),
    ];
    const idArray = sql`array[${sql.join(
      targets.map((target) => sql`${target}`),
      sql`, `,
    )}]`;

    // 2. Promotions matching by title or referencing any candidate id.
    const rows = await this.db
      .select({ id: promotions.id })
      .from(promotions)
      .where(
        and(
          eq(promotions.tenantId, tenantId),
          sql`(
            ${promotions.title} ilike ${like}
            or exists (
              select 1 from ${promotionRules} pr
              where pr.promotion_id = ${promotions.id}
                and pr.parameters -> 'targetExternalIds' ?| ${idArray}
            )
            or ${promotions.conditions} -> 'products' -> 'externalIds' ?| ${idArray}
          )`,
        ),
      );
    return rows.map((row) => row.id);
  }

  async update(
    id: string,
    dto: UpdatePromotionDto,
    context?: PromotionMutationContext,
  ): Promise<PromotionDetail> {    return this.db.transaction(async (tx) => {
      const current = await this.readById(tx, id, true);
      if (current.status === 'archived') {
        throw new ConflictException('Archived promotions cannot be edited');
      }
      const startsAt =
        dto.startsAt !== undefined
          ? this.parseDateBound(dto.startsAt, 'startsAt')
          : current.startsAt;
      const endsAt =
        dto.endsAt !== undefined
          ? this.parseDateBound(dto.endsAt, 'endsAt')
          : current.endsAt;
      this.validatePeriod(startsAt, endsAt);
      const mode = (dto.combinationMode ??
        current.combinationMode) as CombinationMode;
      let partners: string[] | undefined;
      if (dto.combinesWith !== undefined) {
        partners = dto.combinesWith;
      } else if (dto.combinationMode !== undefined) {
        partners =
          dto.combinationMode === 'selected' ? current.combinesWith : [];
      }
      this.validateCombination(mode, partners);
      if (dto.rules !== undefined) this.validateRules(dto.rules);
      if (dto.limits !== undefined) this.validateLimits(dto.limits);
      if (dto.conditions !== undefined) this.validateConditions(dto.conditions);

      const candidate: PromotionDetail = {
        ...current,
        title: dto.title ?? current.title,
        description:
          dto.description !== undefined ? dto.description : current.description,
        startsAt,
        endsAt,
        priority: dto.priority ?? current.priority,
        combinationMode: mode,
        limits: (dto.limits ?? current.limits) as Record<string, unknown>,
        audience: (dto.audience ?? current.audience) as Record<string, unknown>,
        conditions: (dto.conditions ?? current.conditions) as Record<
          string,
          unknown
        >,
        storeIds: [...(dto.storeIds ?? current.storeIds)].sort(),
        rules: dto.rules ?? current.rules,
        combinesWith: [...(partners ?? current.combinesWith)].sort(),
      };
      this.assertDiscountTargeting(
        candidate.rules,
        candidate.conditions as Record<string, unknown>,
      );
      if (current.status === 'active' || current.status === 'scheduled') {
        await this.assertNoTargetOverlap(tx, current.tenantId, {
          id: current.id,
          startsAt: candidate.startsAt,
          endsAt: candidate.endsAt,
          rules: candidate.rules,
          storeIds: candidate.storeIds,
        });
      }
      const changedFields = this.changedFields(current, candidate);
      if (changedFields.length === 0) return current;

      const [updated] = await tx
        .update(promotions)
        .set({
          title: candidate.title,
          description: candidate.description,
          startsAt: candidate.startsAt,
          endsAt: candidate.endsAt,
          priority: candidate.priority,
          combinationMode: candidate.combinationMode,
          limits: candidate.limits,
          audience: candidate.audience,
          conditions: candidate.conditions,
          version: current.version + 1,
          updatedAt: new Date(),
        })
        .where(
          and(eq(promotions.id, id), eq(promotions.version, current.version)),
        )
        .returning({ id: promotions.id });
      if (!updated)
        throw new ConflictException('Promotion was changed concurrently');

      if (dto.storeIds !== undefined || dto.rules !== undefined) {
        await this.replaceStoresAndRules(
          tx,
          current.tenantId,
          id,
          candidate.storeIds,
          candidate.rules,
        );
      }
      if (partners !== undefined) {
        await this.replaceCombinations(
          tx,
          current.tenantId,
          id,
          candidate.combinesWith,
        );
      }
      const after = await this.readById(tx, id);
      const actor = context?.actor ?? SYSTEM_ACTOR;
      await this.audit.recordTx(tx, {
        actor,
        tenantId: current.tenantId,
        action: 'promotion.updated',
        entityType: 'promotion',
        entityId: id,
        details: {
          before: this.snapshot(current),
          after: this.snapshot(after),
          changedFields,
        },
        ip: context?.ip,
      });
      return after;
    });
  }

  async setStatus(
    id: string,
    status: PromotionStatus,
    context?: PromotionMutationContext,
  ): Promise<PromotionDetail> {
    return this.db.transaction(async (tx) => {
      const current = await this.readById(tx, id, true);
      if (current.status === status) return current;
      if (!TRANSITIONS[current.status as PromotionStatus].includes(status)) {
        throw new ConflictException(
          `Transition ${current.status} → ${status} is not allowed`,
        );
      }
      if (status === 'scheduled' && !current.startsAt) {
        throw new ConflictException('Scheduled promotions need a start date');
      }
      if (status === 'active') {
        const activated = await this.activateWithinSlotLimit(
          tx,
          current.tenantId,
          id,
          new Date(),
        );
        if (!activated) {
          throw new ConflictException(
            'Лимит одновременно активных акций исчерпан (освободите слот)',
          );
        }
        await this.assertNoTargetOverlap(tx, current.tenantId, {
          id: current.id,
          startsAt: current.startsAt,
          endsAt: current.endsAt,
          rules: current.rules,
          storeIds: current.storeIds,
        });
      } else {
        await tx
          .update(promotions)
          .set({ status, updatedAt: new Date() })
          .where(eq(promotions.id, id));
      }
      const after = await this.readById(tx, id);
      const actor = context?.actor ?? SYSTEM_ACTOR;
      await this.audit.recordTx(tx, {
        actor,
        tenantId: current.tenantId,
        action:
          status === 'archived'
            ? 'promotion.archived'
            : 'promotion.status_changed',
        entityType: 'promotion',
        entityId: id,
        details: {
          from: current.status,
          to: status,
          reason: 'manual',
          version: after.version,
        },
        ip: context?.ip,
      });
      return after;
    });
  }

  async clone(
    id: string,
    context?: PromotionMutationContext,
  ): Promise<PromotionDetail> {
    const source = await this.findById(id);
    const actor = context?.actor ?? SYSTEM_ACTOR;
    return this.createInternal(
      {
        title: `${source.title} (копия)`,
        description: source.description ?? undefined,
        startsAt: source.startsAt?.toISOString(),
        endsAt: source.endsAt?.toISOString(),
        priority: source.priority,
        combinationMode: source.combinationMode as CombinationMode,
        combinesWith: source.combinesWith,
        limits: source.limits as Record<string, unknown>,
        audience: source.audience as Record<string, unknown>,
        storeIds: source.storeIds,
        rules: source.rules,
      },
      source.tenantId,
      'system' in actor ? (source.createdBy ?? '') : actor.id,
      context,
      source,
    );
  }

  async runLifecycleSweep(): Promise<{
    activated: number;
    finished: number;
    blocked: number;
  }> {
    const now = new Date();
    let activated = 0;
    let finished = 0;
    let blocked = 0;

    const toActivate = await this.db
      .select({ id: promotions.id })
      .from(promotions)
      .where(
        and(eq(promotions.status, 'scheduled'), lte(promotions.startsAt, now)),
      );
    for (const candidate of toActivate) {
      const outcome = await this.db.transaction(async (tx) => {
        const current = await this.readById(tx, candidate.id, true);
        if (
          current.status !== 'scheduled' ||
          !current.startsAt ||
          current.startsAt > now
        ) {
          return 'unchanged' as const;
        }
        const hasSlot = await this.activateWithinSlotLimit(
          tx,
          current.tenantId,
          current.id,
          now,
        );
        if (!hasSlot) {
          await this.audit.recordTx(tx, {
            actor: SYSTEM_ACTOR,
            tenantId: current.tenantId,
            action: 'promotion.activation_blocked',
            entityType: 'promotion',
            entityId: current.id,
            eventKey: `promotion.activation_blocked:${current.id}:${current.updatedAt.toISOString()}`,
            details: {
              from: current.status,
              to: 'active',
              reason: 'active_slot_limit',
              version: current.version,
            },
          });
          return 'blocked' as const;
        }
        const overlapMessage = await this.targetOverlapMessage(
          tx,
          current.tenantId,
          {
            id: current.id,
            startsAt: current.startsAt,
            endsAt: current.endsAt,
            rules: current.rules,
            storeIds: current.storeIds,
          },
        );
        if (overlapMessage !== null) {
          await this.audit.recordTx(tx, {
            actor: SYSTEM_ACTOR,
            tenantId: current.tenantId,
            action: 'promotion.activation_blocked',
            entityType: 'promotion',
            entityId: current.id,
            eventKey: `promotion.activation_blocked:${current.id}:${current.updatedAt.toISOString()}`,
            details: {
              from: current.status,
              to: 'active',
              reason: 'target_overlap',
              message: overlapMessage,
              version: current.version,
            },
          });
          return 'blocked' as const;
        }
        const after = await this.readById(tx, current.id);
        await this.audit.recordTx(tx, {
          actor: SYSTEM_ACTOR,
          tenantId: current.tenantId,
          action: 'promotion.status_changed',
          entityType: 'promotion',
          entityId: current.id,
          details: {
            from: current.status,
            to: 'active',
            reason: 'start_date_reached',
            version: after.version,
          },
        });
        return 'activated' as const;
      });
      if (outcome === 'activated') activated += 1;
      if (outcome === 'blocked') blocked += 1;
    }

    const toFinish = await this.db
      .select({ id: promotions.id })
      .from(promotions)
      .where(
        and(
          eq(promotions.status, 'active'),
          sql`${promotions.endsAt} is not null and ${promotions.endsAt} <= now()`,
        ),
      );
    for (const candidate of toFinish) {
      const didFinish = await this.db.transaction(async (tx) => {
        const current = await this.readById(tx, candidate.id, true);
        if (
          current.status !== 'active' ||
          !current.endsAt ||
          current.endsAt > now
        )
          return false;
        await tx
          .update(promotions)
          .set({ status: 'finished', updatedAt: now })
          .where(eq(promotions.id, current.id));
        await this.audit.recordTx(tx, {
          actor: SYSTEM_ACTOR,
          tenantId: current.tenantId,
          action: 'promotion.status_changed',
          entityType: 'promotion',
          entityId: current.id,
          details: {
            from: current.status,
            to: 'finished',
            reason: 'end_date_reached',
            version: current.version,
          },
        });
        return true;
      });
      if (didFinish) finished += 1;
    }

    if (activated || finished || blocked) {
      this.logger.log(
        `lifecycle sweep: activated=${activated} finished=${finished} blockedBySlots=${blocked}`,
      );
    }
    return { activated, finished, blocked };
  }

  private snapshot(detail: PromotionDetail) {
    return {
      id: detail.id,
      tenantId: detail.tenantId,
      title: detail.title,
      description: detail.description,
      status: detail.status,
      startsAt: detail.startsAt?.toISOString() ?? null,
      endsAt: detail.endsAt?.toISOString() ?? null,
      timezone: detail.timezone,
      priority: detail.priority,
      combinationMode: detail.combinationMode,
      limits: detail.limits,
      audience: detail.audience,
      conditions: detail.conditions,
      version: detail.version,
      createdBy: detail.createdBy,
      createdAt: detail.createdAt.toISOString(),
      updatedAt: detail.updatedAt.toISOString(),
      storeIds: [...detail.storeIds].sort(),
      rules: detail.rules,
      combinesWith: [...detail.combinesWith].sort(),
    };
  }

  private changedFields(
    before: PromotionDetail,
    after: PromotionDetail,
  ): string[] {
    const left = this.snapshot(before) as unknown as Record<string, unknown>;
    const right = this.snapshot(after) as unknown as Record<string, unknown>;
    return [
      'title',
      'description',
      'startsAt',
      'endsAt',
      'timezone',
      'priority',
      'combinationMode',
      'limits',
      'audience',
      'conditions',
      'storeIds',
      'rules',
      'combinesWith',
    ].filter(
      (field) => JSON.stringify(left[field]) !== JSON.stringify(right[field]),
    );
  }

  private parseDateBound(
    value: string | null | undefined,
    field: 'startsAt' | 'endsAt',
  ): Date | null {
    if (value === null || value === undefined) return null;
    const date = new Date(value);
    const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
    const HAS_OFFSET = /(Z|[+-]\d{2}:?\d{2})$/i;
    if (
      Number.isNaN(date.getTime()) ||
      (!ISO_DATE_ONLY.test(value) && !HAS_OFFSET.test(value.trim()))
    ) {
      throw new BadRequestException(
        `${field}: некорректная дата — ожидается ISO 8601 с указанием смещения (например 2026-12-31T23:59:59Z) или дата в формате YYYY-MM-DD`,
      );
    }
    return date;
  }

  private validatePeriod(startsAt: Date | null, endsAt: Date | null): void {
    if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
      throw new ConflictException('endsAt must be after startsAt');
    }
  }

  /** Cross-field guard: see discount-targeting.ts (incident 2026-12-24). */
  private assertDiscountTargeting(
    rules: { ruleType: string; parameters: Record<string, unknown> }[],
    conditions: Record<string, unknown>,
  ): void {
    const message = discountTargetingError(rules, conditions);
    if (message !== null) throw new BadRequestException(message);
  }

  /**
   * Stacked-target guard (incident 2026-12-30): targeted percents of
   * different promotions add per position, so two active rules covering the
   * same product in the same store discount it at the SUM — a Sprite can was
   * punched at −80% (50% + 30%). Blocking, not a warning: the panel is
   * shared by admins, marketers and SMM, and such a stack is never
   * intentional.
   */
  /** Human-readable conflict message, or null when the targets are clean. */
  private async targetOverlapMessage(
    tx: Db,
    tenantId: string,
    self: {
      id: string;
      startsAt: Date | null;
      endsAt: Date | null;
      rules: PromotionDetail['rules'];
      storeIds: string[];
    },
  ): Promise<string | null> {
    const selfTargets = [
      ...new Set(
        self.rules.flatMap((rule) =>
          rule.ruleType === 'discount_percent' &&
          Array.isArray(rule.parameters?.targetExternalIds)
            ? (rule.parameters.targetExternalIds as unknown[]).filter(
                (target): target is string => typeof target === 'string',
              )
            : [],
        ),
      ),
    ];
    if (selfTargets.length === 0) return null;

    const ruleRows = await tx
      .select({
        id: promotions.id,
        title: promotions.title,
        startsAt: promotions.startsAt,
        endsAt: promotions.endsAt,
        targets: sql<string[]>`${promotionRules.parameters} -> 'targetExternalIds'`,
      })
      .from(promotions)
      .innerJoin(promotionRules, eq(promotionRules.promotionId, promotions.id))
      .where(
        and(
          eq(promotions.tenantId, tenantId),
          inArray(promotions.status, ['active', 'scheduled']),
          eq(promotionRules.ruleType, 'discount_percent'),
        ),
      );
    // One row per rule; keep the first discount row per promotion.
    const byId = new Map<string, (typeof ruleRows)[number]>();
    for (const row of ruleRows) if (!byId.has(row.id)) byId.set(row.id, row);

    const promoIds = [...byId.keys(), self.id];
    const storeRows = await tx
      .select({
        promotionId: promotionStores.promotionId,
        storeId: promotionStores.storeId,
      })
      .from(promotionStores)
      .where(inArray(promotionStores.promotionId, promoIds));
    const storesByPromo = new Map<string, string[]>();
    for (const row of storeRows) {
      const list = storesByPromo.get(row.promotionId) ?? [];
      list.push(row.storeId);
      storesByPromo.set(row.promotionId, list);
    }
    const toLike = (row: (typeof ruleRows)[number]): TargetedDiscountLike => ({
      id: row.id,
      title: row.title,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      targets: row.targets,
      storeIds: storesByPromo.get(row.id) ?? [],
    });

    const conflicts = discountTargetOverlapConflicts(
      {
        id: self.id,
        title: '',
        startsAt: self.startsAt,
        endsAt: self.endsAt,
        targets: selfTargets,
        storeIds: self.storeIds,
      },
      [...byId.values()].map(toLike),
    );
    if (conflicts.length === 0) return null;

    const sharedIds = [
      ...new Set(
        conflicts.flatMap((other) =>
          other.targets!.filter((target) => selfTargets.includes(target)),
        ),
      ),
    ];
    const productRows = await tx
      .select({
        externalId: moyskladProducts.externalId,
        name: moyskladProducts.name,
      })
      .from(moyskladProducts)
      .where(
        and(
          eq(moyskladProducts.tenantId, tenantId),
          inArray(moyskladProducts.externalId, sharedIds),
        ),
      );
    const nameById = new Map(productRows.map((p) => [p.externalId, p.name]));
    const lines = conflicts.map((other) => {
      const shared = other
        .targets!.filter((target) => selfTargets.includes(target))
        .map((target) => nameById.get(target) ?? target.slice(0, 8))
        .join(', ');
      return `«${other.title}» — товары: ${shared}`;
    });
    return (
      'Таргетная скидка пересекается с другой активной/запланированной акцией, ' +
      'и проценты СКЛАДЫВАЮТСЯ на позиции (инцидент 2026-12-30: Sprite ' +
      'списали −80% как 50%+30%): ' +
      lines.join('; ') +
      '. Уберите товар из таргетов одной из акций или сузьте её точки/сроки.'
    );
  }

  private async assertNoTargetOverlap(
    tx: Db,
    tenantId: string,
    self: {
      id: string;
      startsAt: Date | null;
      endsAt: Date | null;
      rules: PromotionDetail['rules'];
      storeIds: string[];
    },
  ): Promise<void> {
    const message = await this.targetOverlapMessage(tx, tenantId, self);
    if (message !== null) throw new ConflictException(message);
  }

  private validateRules(
    rules: { ruleType: string; parameters: Record<string, unknown> }[],
  ): void {    for (const rule of rules) {
      if (rule.ruleType === 'accrual_percent') {
        this.validateAccrualPercentParameters(rule.parameters ?? {});
        continue;
      }
      if (rule.ruleType === 'accrual_fixed') {
        this.validateAccrualFixedParameters(rule.parameters ?? {});
        continue;
      }
      if (rule.ruleType === 'discount_percent') {
        this.validateDiscountPercentParameters(rule.parameters ?? {});
        continue;
      }
      if (rule.ruleType === 'discount_fixed') {
        this.validateDiscountFixedParameters(rule.parameters ?? {});
        continue;
      }
      throw new BadRequestException(
        `Unknown promotion rule type: ${rule.ruleType}`,
      );
    }
  }

  private integer(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isInteger(value)
      ? value
      : undefined;
  }

  private stringList(value: unknown, max: number): string[] | undefined {
    if (value === undefined) return undefined;
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      value.length > max ||
      !value.every((item) => typeof item === 'string' && item.length > 0)
    ) {
      return undefined;
    }
    return value as string[];
  }

  private validateAccrualFixedParameters(
    params: Record<string, unknown>,
  ): void {
    const points = this.integer(params.points);
    if (points === undefined || points < 1 || points > 1_000_000) {
      throw new BadRequestException(
        'accrual_fixed: параметр points должен быть целым числом от 1 до 1 000 000',
      );
    }
    const expiresAfterDays = this.integer(params.expiresAfterDays);
    if (expiresAfterDays !== undefined && expiresAfterDays < 1) {
      throw new BadRequestException(
        'accrual_fixed: параметр expiresAfterDays должен быть целым числом не меньше 1',
      );
    }
  }

  private validateDiscountFixedParameters(
    params: Record<string, unknown>,
  ): void {
    const amountMinor = this.integer(params.amountMinor);
    if (amountMinor === undefined || amountMinor < 1 || amountMinor > 10_000_000) {
      throw new BadRequestException(
        'discount_fixed: параметр amountMinor должен быть целым числом от 1 до 10 000 000 (копейки)',
      );
    }
    const targets = this.stringList(params.targetExternalIds, 200);
    if (params.targetExternalIds !== undefined && targets === undefined) {
      throw new BadRequestException(
        'discount_fixed: targetExternalIds должен быть непустым массивом строк (до 200 позиций)',
      );
    }
  }

  /**
   * Per-member usage limits (ADR 0023). Unknown keys are rejected so a typo
   * like "perMenber" never silently disables the limit.
   */
  private validateLimits(limits: Record<string, unknown>): void {
    const keys = Object.keys(limits ?? {});
    for (const key of keys) {
      if (key !== 'perMember') {
        throw new BadRequestException(
          `limits: неизвестный ключ ${key} (допустимо perMember)`,
        );
      }
    }
    if (limits?.perMember === undefined) return;
    const perMember = limits.perMember as Record<string, unknown> | null;
    if (perMember === null || typeof perMember !== 'object') {
      throw new BadRequestException('limits.perMember должен быть объектом');
    }
    for (const key of Object.keys(perMember)) {
      if (key !== 'count' && key !== 'period') {
        throw new BadRequestException(
          `limits.perMember: неизвестный ключ ${key} (допустимы count, period)`,
        );
      }
    }
    const count = this.integer(perMember.count);
    if (count === undefined || count < 1) {
      throw new BadRequestException(
        'limits.perMember.count должен быть целым числом не меньше 1',
      );
    }
    if (
      perMember.period !== undefined &&
      (typeof perMember.period !== 'string' ||
        !['all_time', 'per_day', 'per_week', 'per_month'].includes(
          perMember.period,
        ))
    ) {
      throw new BadRequestException(
        'limits.perMember.period должен быть all_time, per_day, per_week или per_month',
      );
    }
  }

  /**
   * Receipt-level trigger conditions (ADR 0023): product presence with a
   * per-item quantity threshold and purchase weekdays. Unknown keys are
   * rejected the same way as limits.
   */
  private validateConditions(conditions: Record<string, unknown>): void {
    const keys = Object.keys(conditions ?? {});
    for (const key of keys) {
      if (key !== 'products' && key !== 'daysOfWeek' && key !== 'birthday') {
        throw new BadRequestException(
          `conditions: неизвестный ключ ${key} (допустимы products, daysOfWeek, birthday)`,
        );
      }
    }
    if (conditions?.birthday !== undefined && conditions.birthday !== true) {
      throw new BadRequestException(
        'conditions.birthday должен быть true (условие «в день рождения участника»)',
      );
    }
    if (conditions?.products !== undefined) {
      const products = conditions.products as Record<string, unknown> | null;
      if (products === null || typeof products !== 'object') {
        throw new BadRequestException('conditions.products должен быть объектом');
      }
      for (const key of Object.keys(products)) {
        if (key !== 'externalIds' && key !== 'minQtyPerItem' && key !== 'minQtyTotal') {
          throw new BadRequestException(
            `conditions.products: неизвестный ключ ${key} (допустимы externalIds, minQtyPerItem, minQtyTotal)`,
          );
        }
      }
      const externalIds = this.stringList(products.externalIds, 200);
      if (externalIds === undefined) {
        throw new BadRequestException(
          'conditions.products.externalIds должен быть непустым массивом строк (до 200 позиций)',
        );
      }
      const minQtyPerItem = this.integer(products.minQtyPerItem);
      const minQtyTotal = this.integer(products.minQtyTotal);
      if (
        minQtyPerItem !== undefined &&
        minQtyTotal !== undefined
      ) {
        throw new BadRequestException(
          'conditions.products: укажите minQtyPerItem ИЛИ minQtyTotal, но не оба сразу',
        );
      }
      if (
        minQtyPerItem === undefined &&
        minQtyTotal === undefined
      ) {
        throw new BadRequestException(
          'conditions.products: укажите порог minQtyPerItem (каждый вид отдельно) или minQtyTotal (суммарно по списку)',
        );
      }
      if (minQtyPerItem !== undefined && minQtyPerItem < 1) {
        throw new BadRequestException(
          'conditions.products.minQtyPerItem должен быть целым числом не меньше 1',
        );
      }
      if (minQtyTotal !== undefined && minQtyTotal < 1) {
        throw new BadRequestException(
          'conditions.products.minQtyTotal должен быть целым числом не меньше 1',
        );
      }
    }
    if (conditions?.daysOfWeek !== undefined) {
      const days = conditions.daysOfWeek;
      const valid =
        Array.isArray(days) &&
        days.length > 0 &&
        days.length <= 7 &&
        days.every((day) => this.integer(day) !== undefined && day >= 1 && day <= 7);
      if (!valid) {
        throw new BadRequestException(
          'conditions.daysOfWeek должен быть непустым массивом чисел 1..7 (ISO: 1 = понедельник)',
        );
      }
    }
  }

  private validateAccrualPercentParameters(
    params: Record<string, unknown>,
  ): void {
    const percent = this.integer(params.percent);
    if (percent === undefined || percent < 0 || percent > 100) {
      throw new BadRequestException(
        'accrual_percent: параметр percent должен быть целым числом от 0 до 100',
      );
    }
    if (
      params.rounding !== undefined &&
      (typeof params.rounding !== 'string' ||
        !['floor', 'round', 'ceil'].includes(params.rounding))
    ) {
      throw new BadRequestException(
        'accrual_percent: параметр rounding должен быть floor, round или ceil',
      );
    }
    const cap = this.integer(params.maxPointsPerPurchase);
    if (cap !== undefined && cap < 0) {
      throw new BadRequestException(
        'accrual_percent: параметр maxPointsPerPurchase должен быть целым числом не меньше 0',
      );
    }
  }

  private validateDiscountPercentParameters(
    params: Record<string, unknown>,
  ): void {
    const percent = this.integer(params.percent);
    if (percent === undefined || percent < 1 || percent > 100) {
      throw new BadRequestException(
        'discount_percent: параметр percent должен быть целым числом от 1 до 100',
      );
    }
    if (params.targetExternalIds !== undefined) {
      const targets = this.stringList(params.targetExternalIds, 200);
      if (targets === undefined) {
        throw new BadRequestException(
          'discount_percent.targetExternalIds должен быть непустым массивом строк (до 200 позиций); без него скидка действует на весь чек',
        );
      }
    }
  }

  private validateCombination(
    mode: CombinationMode,
    partnerIds?: string[],
  ): void {
    if (
      partnerIds !== undefined &&
      partnerIds.length > 0 &&
      mode !== 'selected'
    ) {
      throw new BadRequestException(
        "combinesWith requires combinationMode 'selected'",
      );
    }
    if (
      mode === 'selected' &&
      (partnerIds === undefined || partnerIds.length === 0)
    ) {
      throw new BadRequestException(
        "combinationMode 'selected' needs at least one partner",
      );
    }
  }

  private async replaceCombinations(
    tx: Db,
    tenantId: string,
    promotionId: string,
    partnerIds: string[],
  ): Promise<void> {
    if (partnerIds.includes(promotionId)) {
      throw new BadRequestException('A promotion cannot combine with itself');
    }
    await tx
      .delete(promotionCombinations)
      .where(eq(promotionCombinations.promotionId, promotionId));
    if (partnerIds.length === 0) return;
    const known = await tx
      .select({ id: promotions.id })
      .from(promotions)
      .where(
        and(
          eq(promotions.tenantId, tenantId),
          inArray(promotions.id, partnerIds),
        ),
      );
    if (known.length !== partnerIds.length) {
      throw new BadRequestException(
        'Some combination partners do not exist in this network',
      );
    }
    await tx
      .insert(promotionCombinations)
      .values(
        partnerIds.map((allowedPromotionId) => ({
          promotionId,
          allowedPromotionId,
        })),
      );
  }

  private async replaceStoresAndRules(
    tx: Db,
    tenantId: string,
    promotionId: string,
    storeIds: string[],
    rules: { ruleType: string; parameters: Record<string, unknown> }[],
  ): Promise<void> {
    if (storeIds.length > 0) {
      const known = await tx
        .select({ id: stores.id })
        .from(stores)
        .where(
          and(eq(stores.tenantId, tenantId), inArray(stores.id, storeIds)),
        );
      if (known.length !== storeIds.length) {
        throw new NotFoundException('Some stores do not exist');
      }
    }
    await tx
      .delete(promotionStores)
      .where(eq(promotionStores.promotionId, promotionId));
    if (storeIds.length > 0) {
      await tx
        .insert(promotionStores)
        .values(storeIds.map((storeId) => ({ promotionId, storeId })));
    }
    await tx
      .delete(promotionRules)
      .where(eq(promotionRules.promotionId, promotionId));
    if (rules.length > 0) {
      await tx.insert(promotionRules).values(
        rules.map((rule) => ({
          promotionId,
          ruleType: rule.ruleType,
          parameters: rule.parameters,
        })),
      );
    }
  }
}
