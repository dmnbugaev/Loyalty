import {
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
  promotions,
  promotionRules,
  promotionStores,
  stores,
  systemSettings,
  tenants,
} from "../database/schema.js";
import type {
  CreatePromotionDto,
  PromotionStatus,
  UpdatePromotionDto,
} from "./dto/promotion.dto.js";

export type PromotionRow = typeof promotions.$inferSelect;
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
    const [row] = await this.db
      .select()
      .from(systemSettings)
      .where(eq(systemSettings.key, SLOT_SETTINGS_KEY))
      .limit(1);
    const value = (row?.value as { maxActive?: number } | null)?.maxActive;
    return typeof value === "number" && value > 0 ? value : SLOT_DEFAULT;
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
    this.validatePeriod(dto.startsAt, dto.endsAt);
    const promotion = await this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(promotions)
        .values({
          tenantId,
          title: dto.title,
          description: dto.description ?? null,
          startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
          endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
          timezone: dto.timezone ?? "Europe/Moscow",
          priority: dto.priority ?? 100,
          stackable: dto.stackable ?? false,
          limits: (dto.limits ?? {}) as Record<string, unknown>,
          audience: (dto.audience ?? {}) as Record<string, unknown>,
          createdBy,
        })
        .returning();
      await this.replaceStoresAndRules(tx, row.id, dto.storeIds ?? [], dto.rules);
      return row;
    });
    return this.findById(promotion.id);
  }

  async findById(id: string): Promise<PromotionDetail> {
    const [row] = await this.db.select().from(promotions).where(eq(promotions.id, id)).limit(1);
    if (!row) throw new NotFoundException("Promotion not found");
    const [storeRows, ruleRows] = await Promise.all([
      this.db
        .select({ storeId: promotionStores.storeId })
        .from(promotionStores)
        .where(eq(promotionStores.promotionId, id)),
      this.db
        .select({ ruleType: promotionRules.ruleType, parameters: promotionRules.parameters })
        .from(promotionRules)
        .where(eq(promotionRules.promotionId, id)),
    ]);
    return {
      ...row,
      storeIds: storeRows.map((s) => s.storeId),
      rules: ruleRows.map((r) => ({
        ruleType: r.ruleType,
        parameters: r.parameters as Record<string, unknown>,
      })),
    };
  }

  async list(tenantId: string | null, status?: string): Promise<PromotionRow[]> {
    const rows = await this.db
      .select()
      .from(promotions)
      .where(tenantId ? eq(promotions.tenantId, tenantId) : undefined)
      .orderBy(promotions.priority, promotions.createdAt);
    return status ? rows.filter((r) => r.status === status) : rows;
  }

  async update(id: string, dto: UpdatePromotionDto): Promise<PromotionDetail> {
    const current = await this.findById(id);
    if (current.status === "archived") {
      throw new ConflictException("Archived promotions cannot be edited");
    }
    this.validatePeriod(
      dto.startsAt !== undefined ? (dto.startsAt ?? undefined) : undefined,
      dto.endsAt !== undefined ? (dto.endsAt ?? undefined) : undefined,
    );
    await this.db.transaction(async (tx) => {
      await tx
        .update(promotions)
        .set({
          ...(dto.title !== undefined ? { title: dto.title } : {}),
          ...(dto.description !== undefined ? { description: dto.description } : {}),
          ...(dto.startsAt !== undefined
            ? { startsAt: dto.startsAt ? new Date(dto.startsAt) : null }
            : {}),
          ...(dto.endsAt !== undefined
            ? { endsAt: dto.endsAt ? new Date(dto.endsAt) : null }
            : {}),
          ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
          ...(dto.stackable !== undefined ? { stackable: dto.stackable } : {}),
          ...(dto.limits !== undefined ? { limits: dto.limits } : {}),
          ...(dto.audience !== undefined ? { audience: dto.audience } : {}),
          version: current.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(promotions.id, id));
      if (dto.storeIds !== undefined || dto.rules !== undefined) {
        await this.replaceStoresAndRules(
          tx,
          id,
          dto.storeIds ?? current.storeIds,
          dto.rules ?? current.rules,
        );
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
      await this.assertSlotAvailable(id);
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
        stackable: source.stackable,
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
      const hasSlot = await this.slotAvailableFor(promotion.id);
      if (!hasSlot) {
        blocked += 1;
        continue;
      }
      await this.db
        .update(promotions)
        .set({ status: "active", updatedAt: now })
        .where(eq(promotions.id, promotion.id));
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

  private async slotAvailableFor(_promotionId: string): Promise<boolean> {
    void _promotionId;
    const max = await this.maxActiveSlots();
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(promotions)
      .where(eq(promotions.status, "active"));
    return (row?.count ?? 0) < max;
  }

  private async assertSlotAvailable(promotionId: string): Promise<void> {
    void promotionId;
    if (!(await this.slotAvailableFor(""))) {
      throw new ConflictException(
        "Лимит одновременно активных акций исчерпан (освободите слот)",
      );
    }
  }

  private validatePeriod(startsAt?: string, endsAt?: string): void {
    if (startsAt && endsAt && new Date(endsAt) <= new Date(startsAt)) {
      throw new ConflictException("endsAt must be after startsAt");
    }
  }

  private async replaceStoresAndRules(
    tx: Db,
    promotionId: string,
    storeIds: string[],
    rules: { ruleType: string; parameters: Record<string, unknown> }[],
  ): Promise<void> {
    if (storeIds.length > 0) {
      const known = await tx
        .select({ id: stores.id })
        .from(stores)
        .where(inArray(stores.id, storeIds));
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
