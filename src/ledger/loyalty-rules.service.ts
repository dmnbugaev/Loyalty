import { BadRequestException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { desc, eq } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { loyaltyRules } from "../database/schema.js";
import { MAX_CASHBACK_PERCENT, MAX_REDEMPTION_POINTS_PER_CHECK } from "./rules-engine.js";
import type {
  CreateLoyaltyRuleDto,
  RuleType,
  UpdateLoyaltyRuleDto,
} from "./dto/loyalty-rules.dto.js";

export type LoyaltyRuleRow = typeof loyaltyRules.$inferSelect;

@Injectable()
export class LoyaltyRulesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async create(dto: CreateLoyaltyRuleDto, tenantId: string, createdBy: string): Promise<LoyaltyRuleRow> {
    this.validateParameters(dto.ruleType, dto.parameters);
    const [row] = await this.db
      .insert(loyaltyRules)
      .values({
        tenantId,
        name: dto.name,
        ruleType: dto.ruleType,
        parameters: dto.parameters,
        priority: dto.priority ?? 100,
        createdBy,
      })
      .returning();
    return row;
  }

  async list(tenantId: string, status?: string): Promise<LoyaltyRuleRow[]> {
    const query = this.db.select().from(loyaltyRules).where(eq(loyaltyRules.tenantId, tenantId));
    const rows = await query.orderBy(loyaltyRules.priority, desc(loyaltyRules.createdAt));
    return status ? rows.filter((r) => r.status === status) : rows;
  }

  async findById(id: string): Promise<LoyaltyRuleRow> {
    const [row] = await this.db.select().from(loyaltyRules).where(eq(loyaltyRules.id, id)).limit(1);
    if (!row) throw new NotFoundException("Rule not found");
    return row;
  }

  /** Editing bumps the version; past snapshots live on in ledger entries. */
  async update(id: string, dto: UpdateLoyaltyRuleDto): Promise<LoyaltyRuleRow> {
    const current = await this.findById(id);
    if (dto.parameters) {
      this.validateParameters(current.ruleType as RuleType, dto.parameters);
    }
    const [row] = await this.db
      .update(loyaltyRules)
      .set({
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.parameters !== undefined ? { parameters: dto.parameters } : {}),
        ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
        version: current.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(loyaltyRules.id, id))
      .returning();
    return row;
  }

  async setStatus(id: string, status: "draft" | "active" | "archived"): Promise<LoyaltyRuleRow> {
    await this.findById(id);
    const [row] = await this.db
      .update(loyaltyRules)
      .set({ status, updatedAt: new Date() })
      .where(eq(loyaltyRules.id, id))
      .returning();
    return row;
  }

  private validateParameters(ruleType: RuleType, params: Record<string, unknown>): void {
    const int = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isInteger(value) ? value : undefined;

    if (ruleType === "accrual_percent") {
      const percent = int(params.percent);
      if (percent === undefined || percent < 0 || percent > MAX_CASHBACK_PERCENT) {
        throw new BadRequestException(
          `accrual_percent requires integer percent 0..${MAX_CASHBACK_PERCENT}`,
        );
      }
      if (
        params.rounding !== undefined &&
        (typeof params.rounding !== "string" ||
          !["floor", "round", "ceil"].includes(params.rounding))
      ) {
        throw new BadRequestException("rounding must be floor|round|ceil");
      }
      const cap = int(params.maxPointsPerPurchase);
      if (cap !== undefined && cap < 0) {
        throw new BadRequestException("maxPointsPerPurchase must be >= 0");
      }
      return;
    }

    if (ruleType === "tiered_cashback") {
      const base = int(params.basePercent);
      if (base === undefined || base < 0 || base > MAX_CASHBACK_PERCENT) {
        throw new BadRequestException(
          `tiered_cashback requires integer basePercent 0..${MAX_CASHBACK_PERCENT}`,
        );
      }
      const step = int(params.stepMinor);
      if (step === undefined || step < 1) {
        throw new BadRequestException("tiered_cashback requires integer stepMinor >= 1 (kopecks)");
      }
      const stepPercent = int(params.stepPercent);
      if (stepPercent === undefined || stepPercent < 1 || stepPercent > 100) {
        throw new BadRequestException("tiered_cashback requires integer stepPercent 1..100");
      }
      if (
        params.maxPercent !== undefined &&
        (int(params.maxPercent) === undefined ||
          int(params.maxPercent)! < base ||
          int(params.maxPercent)! > MAX_CASHBACK_PERCENT)
      ) {
        throw new BadRequestException(
          `maxPercent must be an integer between basePercent and ${MAX_CASHBACK_PERCENT}`,
        );
      }
      if (
        params.rounding !== undefined &&
        (typeof params.rounding !== "string" ||
          !["floor", "round", "ceil"].includes(params.rounding))
      ) {
        throw new BadRequestException("rounding must be floor|round|ceil");
      }
      const cap = int(params.maxPointsPerPurchase);
      if (cap !== undefined && cap < 0) {
        throw new BadRequestException("maxPointsPerPurchase must be >= 0");
      }
      if (!Array.isArray(params.tiers) || params.tiers.length < 1 || params.tiers.length > 10) {
        throw new BadRequestException("tiered_cashback requires 1..10 tiers");
      }
      const keys = new Set<string>();
      let previousThreshold = -1;
      for (const tier of params.tiers) {
        if (typeof tier !== "object" || tier === null) {
          throw new BadRequestException("each tier must be an object");
        }
        const record = tier as Record<string, unknown>;
        if (typeof record.key !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(record.key)) {
          throw new BadRequestException("tier.key must be a lowercase snake_case identifier");
        }
        if (keys.has(record.key)) {
          throw new BadRequestException(`duplicate tier key: ${record.key}`);
        }
        keys.add(record.key);
        if (typeof record.name !== "string" || record.name.length < 1 || record.name.length > 80) {
          throw new BadRequestException("tier.name must be 1..80 characters");
        }
        const threshold = int(record.thresholdMinor);
        if (threshold === undefined || threshold < 0) {
          throw new BadRequestException("tier.thresholdMinor must be an integer >= 0 (kopecks)");
        }
        if (threshold <= previousThreshold) {
          throw new BadRequestException("tier thresholds must strictly increase");
        }
        previousThreshold = threshold;
      }
      return;
    }

    if (ruleType === "redemption_cap") {
      const share = int(params.maxPercentOfPurchase);
      if (share !== undefined && (share < 1 || share > 100)) {
        throw new BadRequestException("maxPercentOfPurchase must be 1..100");
      }
      const cap = int(params.maxPointsPerPurchase);
      if (cap !== undefined && (cap < 1 || cap > MAX_REDEMPTION_POINTS_PER_CHECK)) {
        throw new BadRequestException(
          `maxPointsPerPurchase must be 1..${MAX_REDEMPTION_POINTS_PER_CHECK}`,
        );
      }
      return;
    }

    if (ruleType === "welcome_bonus") {
      const points = int(params.points);
      if (points === undefined || points < 1 || points > 1_000_000) {
        throw new BadRequestException("welcome_bonus requires integer points 1..1000000");
      }
      return;
    }

    throw new BadRequestException("Unknown rule type");
  }
}
