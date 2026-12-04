import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from "@nestjs/common";
import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import {
  promotionCombinations,
  promotions,
  promotionRules,
  promotionStores,
  stores,
  systemSettings,
  tenants,
} from "../database/schema.js";
import type { CombinationMode } from "./promotion-combination.js";
import type {
  CreatePromotionDto,
  PromotionStatus,
  UpdatePromotionDto,
} from "./dto/promotion.dto.js";

export type PromotionRow = typeof promotions.$inferSelect;
/** A list row plus the size of its `selected`-mode partner list. */
export type PromotionListItem = PromotionRow & {
  combinesWithCount: number;
  /** First rule's type — "accrual_percent" (points) or "discount_percent" (receipt discount). */
  ruleType: string | null;
};
export const SLOT_SETTINGS_KEY = "promotions.max_active";
const SLOT_DEFAULT = 20;

/** Allowed status transitions (spec §10). */
const TRANSITIONS: Record<PromotionStatus, PromotionStatus[]> = {
  draft: ["scheduled", "active", "archived"],
  scheduled: ["active", "archived"],
  active: ["suspended", "finished"],
  suspended: ["active", "finished", "archived"],
  finished: ["archived"],
  archived: [],
};

export interface PromotionDetail extends PromotionRow {
  storeIds: string[];
  rules: { ruleType: string; parameters: Record<string, unknown> }[];
  /** Partner ids for the `selected` combination mode (ADR 0011). */
  combinesWith: string[];
}

@Injectable()
export class PromotionsService implements OnModuleInit {
  private readonly logger = new Logger(PromotionsService.name);

  constructor(@Inject(DB) private readonly db: Db) {}

  /** The slot limit lives in system_settings: changeable without redeploy. */
  async onModuleInit(): Promise<void> {
    await this.db
      .insert(systemSettings)
      .values({
        key: SLOT_SETTINGS_KEY,
        value: { maxActive: SLOT_DEFAULT },
        description: "Одновременный лимит активных акций на платформе",
      })
      .onConflictDoNothing();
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
    return typeof value === "number" && value > 0 ? value : SLOT_DEFAULT;
  }

  /**
   * BE-13: the slot check and the activation commit together under one
   * transaction-scoped advisory lock keyed by the settings key, so two
   * parallel activations (manual or cron) cannot both pass the check.
   */
  private async activateWithinSlotLimit(
    tx: Db,
    promotionId: string,
    updatedAt: Date,
  ): Promise<boolean> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${SLOT_SETTINGS_KEY}))`);
    const max = await this.readMaxActiveSlots(tx);
    const [row] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(promotions)
      .where(eq(promotions.status, "active"));
    if ((row?.count ?? 0) >= max) return false;
    await tx
      .update(promotions)
      .set({ status: "active", updatedAt })
      .where(eq(promotions.id, promotionId));
    return true;
  }

  /** Platform-wide active count and per-network breakdown (spec §5/§10). */
  async slotsReport(): Promise<{
    max: number;
    used: number;
    byTenant: { tenantId: string; tenantName: string; active: number; scheduled: number }[];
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
        .where(inArray(promotions.status, ["active", "scheduled"]))
        .groupBy(promotions.tenantId, tenants.name, promotions.status),
      this.maxActiveSlots(),
    ]);
    const map = new Map<string, { tenantId: string; tenantName: string; active: number; scheduled: number }>();
    for (const row of rows) {
      const entry = map.get(row.tenantId) ?? {
        tenantId: row.tenantId,
        tenantName: row.tenantName,
        active: 0,
        scheduled: 0,
      };
      if (row.status === "active") entry.active = row.count;
      if (row.status === "scheduled") entry.scheduled = row.count;
      map.set(row.tenantId, entry);
    }
    const byTenant = [...map.values()].sort((a, b) => b.active - a.active);
    return { max, used: byTenant.reduce((sum, t) => sum + t.active, 0), byTenant };
  }

  async create(
    dto: CreatePromotionDto,
    tenantId: string,
    createdBy: string,
  ): Promise<PromotionDetail> {
    const startsAt = this.parseDateBound(dto.startsAt, "startsAt");
    const endsAt = this.parseDateBound(dto.endsAt, "endsAt");
    this.validatePeriod(startsAt, endsAt);
    this.validateCombination(dto.combinationMode ?? "none", dto.combinesWith);
    this.validateRules(dto.rules);
    const promotion = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(promotions)
        .values({
          tenantId,
          title: dto.title,
          description: dto.description ?? null,
          startsAt,
          endsAt,
          timezone: dto.timezone ?? "Europe/Moscow",
          priority: dto.priority ?? 100,
          combinationMode: dto.combinationMode ?? "none",
          limits: (dto.limits ?? {}) as Record<string, unknown>,
          audience: (dto.audience ?? {}) as Record<string, unknown>,
          createdBy,
        })
        .returning();
      await this.replaceStoresAndRules(tx, tenantId, row.id, dto.storeIds ?? [], dto.rules);
      if (dto.combinesWith !== undefined && dto.combinesWith.length > 0) {
        await this.replaceCombinations(tx, tenantId, row.id, dto.combinesWith);
      }
      return row;
    });
    return this.findById(promotion.id);
  }

  async findById(id: string): Promise<PromotionDetail> {
    const [row] = await this.db.select().from(promotions).where(eq(promotions.id, id)).limit(1);
    if (!row) throw new NotFoundException("Promotion not found");
    const [storeRows, ruleRows, partnerRows] = await Promise.all([
      this.db
        .select({ storeId: promotionStores.storeId })
        .from(promotionStores)
        .where(eq(promotionStores.promotionId, id)),
      this.db
        .select({ ruleType: promotionRules.ruleType, parameters: promotionRules.parameters })
        .from(promotionRules)
        .where(eq(promotionRules.promotionId, id)),
      this.db
        .select({ allowedPromotionId: promotionCombinations.allowedPromotionId })
        .from(promotionCombinations)
        .where(eq(promotionCombinations.promotionId, id)),
    ]);
    return {
      ...row,
      storeIds: storeRows.map((s) => s.storeId),
      rules: ruleRows.map((r) => ({
        ruleType: r.ruleType,
        parameters: r.parameters as Record<string, unknown>,
      })),
      combinesWith: partnerRows.map((p) => p.allowedPromotionId),
    };
  }

  async list(tenantId: string | null, status?: string): Promise<PromotionListItem[]> {
    const rows = await this.db
      .select()
      .from(promotions)
      .where(tenantId ? eq(promotions.tenantId, tenantId) : undefined)
      .orderBy(promotions.priority, promotions.createdAt);
    const combinationRows = await this.db
      .select({ promotionId: promotionCombinations.promotionId })
      .from(promotionCombinations)
      .innerJoin(promotions, eq(promotions.id, promotionCombinations.promotionId))
      .where(tenantId ? eq(promotions.tenantId, tenantId) : undefined);
    const counts = new Map<string, number>();
    for (const row of combinationRows) {
      counts.set(row.promotionId, (counts.get(row.promotionId) ?? 0) + 1);
    }
    const ruleRows = await this.db
      .select({ promotionId: promotionRules.promotionId, ruleType: promotionRules.ruleType })
      .from(promotionRules)
      .innerJoin(promotions, eq(promotions.id, promotionRules.promotionId))
      .where(tenantId ? eq(promotions.tenantId, tenantId) : undefined)
      .orderBy(promotionRules.id);
    const ruleTypes = new Map<string, string>();
    for (const row of ruleRows) {
      if (!ruleTypes.has(row.promotionId)) ruleTypes.set(row.promotionId, row.ruleType);
    }
    const items: PromotionListItem[] = rows.map((row) => ({
      ...row,
      combinesWithCount: counts.get(row.id) ?? 0,
      ruleType: ruleTypes.get(row.id) ?? null,
    }));
    return status ? items.filter((r) => r.status === status) : items;
  }

  async update(id: string, dto: UpdatePromotionDto): Promise<PromotionDetail> {
    const current = await this.findById(id);
    if (current.status === "archived") {
      throw new ConflictException("Archived promotions cannot be edited");
    }
    // LYR-014: the period is validated against the merged result (stored
    // values + patch), so a one-sided update cannot invert the range.
    const startsAt =
      dto.startsAt !== undefined
        ? this.parseDateBound(dto.startsAt, "startsAt")
        : (current.startsAt as Date | null);
    const endsAt =
      dto.endsAt !== undefined
        ? this.parseDateBound(dto.endsAt, "endsAt")
        : (current.endsAt as Date | null);
    this.validatePeriod(startsAt, endsAt);
    // Effective combination settings: a bare mode switch to "selected" keeps
    // the current partner list; switching away clears it (ADR 0011).
    const mode = (dto.combinationMode ?? current.combinationMode) as CombinationMode;
    let partners: string[] | undefined;
    if (dto.combinesWith !== undefined) {
      partners = dto.combinesWith;
    } else if (dto.combinationMode !== undefined) {
      partners = dto.combinationMode === "selected" ? current.combinesWith : [];
    }
    this.validateCombination(mode, partners);
    if (dto.rules !== undefined) this.validateRules(dto.rules);
    await this.db.transaction(async (tx) => {
      await tx
        .update(promotions)
        .set({
          ...(dto.title !== undefined ? { title: dto.title } : {}),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.startsAt !== undefined ? { startsAt } : {}),
          ...(dto.endsAt !== undefined ? { endsAt } : {}),
          ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
          ...(dto.combinationMode !== undefined ? { combinationMode: dto.combinationMode } : {}),
          ...(dto.limits !== undefined ? { limits: dto.limits } : {}),
          ...(dto.audience !== undefined ? { audience: dto.audience } : {}),
          version: current.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(promotions.id, id));
      if (dto.storeIds !== undefined || dto.rules !== undefined) {
        await this.replaceStoresAndRules(
          tx,
          current.tenantId,
          id,
          dto.storeIds ?? current.storeIds,
          dto.rules ?? current.rules,
        );
      }
      if (partners !== undefined) {
        await this.replaceCombinations(tx, current.tenantId, id, partners);
      }
    });
    return this.findById(id);
  }

  /** Status change with slot-limit enforcement for activation. */
  async setStatus(id: string, status: PromotionStatus): Promise<PromotionDetail> {
    const current = await this.findById(id);
    if (current.status === status) return current;
    if (!TRANSITIONS[current.status as PromotionStatus].includes(status)) {
      throw new ConflictException(
        `Transition ${current.status} → ${status} is not allowed`,
      );
    }
    if (status === "scheduled" && !current.startsAt) {
      throw new ConflictException("Scheduled promotions need a start date");
    }
    if (status === "active") {
      const activated = await this.db.transaction(async (tx) =>
        this.activateWithinSlotLimit(tx, id, new Date()),
      );
      if (!activated) {
        throw new ConflictException(
          "Лимит одновременно активных акций исчерпан (освободите слот)",
        );
      }
      return this.findById(id);
    }
    await this.db
      .update(promotions)
      .set({ status, updatedAt: new Date() })
      .where(eq(promotions.id, id));
    return this.findById(id);
  }

  async clone(id: string): Promise<PromotionDetail> {
    const source = await this.findById(id);
    return this.create(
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
      source.createdBy ?? "",
    );
  }

  /** Cron: scheduled→active (slot permitting), active→finished by dates. */
  async runLifecycleSweep(): Promise<{ activated: number; finished: number; blocked: number }> {
    const now = new Date();
    let activated = 0;
    let finished = 0;
    let blocked = 0;

    const toActivate = await this.db
      .select()
      .from(promotions)
      .where(
        and(
          eq(promotions.status, "scheduled"),
          lte(promotions.startsAt, now),
        ),
      );
    for (const promotion of toActivate) {
      const hasSlot = await this.db.transaction(async (tx) =>
        this.activateWithinSlotLimit(tx, promotion.id, now),
      );
      if (!hasSlot) {
        blocked += 1;
        continue;
      }
      activated += 1;
    }

    const finishedRows = await this.db
      .update(promotions)
      .set({ status: "finished", updatedAt: now })
      .where(
        and(
          eq(promotions.status, "active"),
          sql`${promotions.endsAt} is not null and ${promotions.endsAt} <= now()`,
        ),
      )
      .returning({ id: promotions.id });
    finished = finishedRows.length;

    if (activated || finished || blocked) {
      this.logger.log(
        `lifecycle sweep: activated=${activated} finished=${finished} blockedBySlots=${blocked}`,
      );
    }
    return { activated, finished, blocked };
  }

  /**
   * BE-07: every period bound is parsed once here — an unparseable date is a
   * client error (400), never a silent NaN reaching the database.
   */
  private parseDateBound(
    value: string | null | undefined,
    field: "startsAt" | "endsAt",
  ): Date | null {
    if (value === null || value === undefined) return null;
    const date = new Date(value);
    // BIZ-11: borders are absolute instants — a naive local time depends on
    // the server timezone and is as much a client error as an unparseable date.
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
      throw new ConflictException("endsAt must be after startsAt");
    }
  }

  /**
   * Known rule types with sane parameters. accrual_percent promotions
   * change the points a sale earns; discount_percent promotions (ADR 0016)
   * change the price the customer pays in MoySklad.
   *
   * BIZ-02: every rule the engine computes from must arrive with parameters
   * it can compute — the same constraints the loyalty rules already enforce
   * (LedgerService.computeAccrualPoints / ADR 0016), so a promotion can
   * never poison accruals or discounts for its network.
   */
  private validateRules(rules: { ruleType: string; parameters: Record<string, unknown> }[]): void {
    for (const rule of rules) {
      if (rule.ruleType === "accrual_percent") {
        this.validateAccrualPercentParameters(rule.parameters ?? {});
        continue;
      }
      if (rule.ruleType === "discount_percent") {
        this.validateDiscountPercentParameters(rule.parameters ?? {});
        continue;
      }
      throw new BadRequestException(`Unknown promotion rule type: ${rule.ruleType}`);
    }
  }

  private integer(value: unknown): number | undefined {
    return typeof value === "number" && Number.isInteger(value) ? value : undefined;
  }

  /** Mirrors computeAccrualPoints inputs (accrual_percent). */
  private validateAccrualPercentParameters(params: Record<string, unknown>): void {
    const percent = this.integer(params.percent);
    if (percent === undefined || percent < 0 || percent > 100) {
      throw new BadRequestException(
        "accrual_percent: параметр percent должен быть целым числом от 0 до 100",
      );
    }
    if (
      params.rounding !== undefined &&
      (typeof params.rounding !== "string" ||
        !["floor", "round", "ceil"].includes(params.rounding))
    ) {
      throw new BadRequestException(
        "accrual_percent: параметр rounding должен быть floor, round или ceil",
      );
    }
    const cap = this.integer(params.maxPointsPerPurchase);
    if (cap !== undefined && cap < 0) {
      throw new BadRequestException(
        "accrual_percent: параметр maxPointsPerPurchase должен быть целым числом не меньше 0",
      );
    }
  }

  /** ADR 0016: receipt discount percent, integer 1..100. */
  private validateDiscountPercentParameters(params: Record<string, unknown>): void {
    const percent = this.integer(params.percent);
    if (percent === undefined || percent < 1 || percent > 100) {
      throw new BadRequestException(
        "discount_percent: параметр percent должен быть целым числом от 1 до 100",
      );
    }
  }

  /** Combination settings must be consistent (ADR 0011). */
  private validateCombination(
    mode: CombinationMode,
    partnerIds?: string[],
  ): void {
    if (partnerIds !== undefined && partnerIds.length > 0 && mode !== "selected") {
      throw new BadRequestException("combinesWith requires combinationMode 'selected'");
    }
    if (mode === "selected" && (partnerIds === undefined || partnerIds.length === 0)) {
      throw new BadRequestException("combinationMode 'selected' needs at least one partner");
    }
  }

  /** Replace the partner rows of a `selected`-mode promotion, tenant-checked. */
  private async replaceCombinations(
    tx: Db,
    tenantId: string,
    promotionId: string,
    partnerIds: string[],
  ): Promise<void> {
    if (partnerIds.includes(promotionId)) {
      throw new BadRequestException("A promotion cannot combine with itself");
    }
    await tx
      .delete(promotionCombinations)
      .where(eq(promotionCombinations.promotionId, promotionId));
    if (partnerIds.length === 0) return;
    const known = await tx
      .select({ id: promotions.id })
      .from(promotions)
      .where(and(eq(promotions.tenantId, tenantId), inArray(promotions.id, partnerIds)));
    if (known.length !== partnerIds.length) {
      throw new BadRequestException("Some combination partners do not exist in this network");
    }
    await tx
      .insert(promotionCombinations)
      .values(partnerIds.map((allowedPromotionId) => ({ promotionId, allowedPromotionId })));
  }

  private async replaceStoresAndRules(
    tx: Db,
    tenantId: string,
    promotionId: string,
    storeIds: string[],
    rules: { ruleType: string; parameters: Record<string, unknown> }[],
  ): Promise<void> {
    // BE-08: stores are looked up inside the tenant only, so a foreign store
    // id is indistinguishable from an unknown one (404 for both).
    if (storeIds.length > 0) {
      const known = await tx
        .select({ id: stores.id })
        .from(stores)
        .where(and(eq(stores.tenantId, tenantId), inArray(stores.id, storeIds)));
      if (known.length !== storeIds.length) {
        throw new NotFoundException("Some stores do not exist");
      }
    }
    await tx.delete(promotionStores).where(eq(promotionStores.promotionId, promotionId));
    if (storeIds.length > 0) {
      await tx
        .insert(promotionStores)
        .values(storeIds.map((storeId) => ({ promotionId, storeId })));
    }
    await tx.delete(promotionRules).where(eq(promotionRules.promotionId, promotionId));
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
