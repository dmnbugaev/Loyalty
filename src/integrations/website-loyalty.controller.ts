import {
  Controller,
  DefaultValuePipe,
  Get,
  HttpException,
  HttpStatus,
  Inject,
  NotFoundException,
  ParseIntPipe,
  Query,
  UseGuards,
} from "@nestjs/common";
import { and, desc, eq } from "drizzle-orm";
import { Public } from "../auth/decorators/public.decorator.js";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { DB, type Db } from "../database/database.module.js";
import { accounts, ledgerEntries, members } from "../database/schema.js";
import { normalizePhone } from "../common/phone.js";
import { TierProgressService } from "../ledger/tier-progress.service.js";
import { ServiceTokenGuard } from "./service-token.guard.js";
import { tenantBySlug } from "./telegram-tenant.js";

/**
 * Client-facing program terms shown in the website cabinets (Bunker's
 * «Программа» block): the marketing copy of the accrual/spend rules. Lives in
 * tenants.settings.programTerms (editable by admins, set by the seed from the
 * active rule); absent → the websites hide the terms block.
 */
export interface ProgramTerms {
  name: string;
  /** X ₽ of purchase = 1 point (1 point = 1 ₽ of discount). */
  earnRateRoublesToPoint: number;
  /** X points = 1 ₽ of discount (1 by design: a point is worth a rouble). */
  spendRatePointsToRouble: number;
  /** Max share of a purchase payable with points, percent. */
  maxPaidRatePercents: number;
  /** Whether points are earned on the points-paid part (they are not). */
  earnWhileRedeeming: boolean;
}

/**
 * Website personal-cabinet integration. The website backend calls these for
 * ITS authenticated user only; the phone must never be the sole public
 * credential — the service token is the server-side secret.
 */
@Controller("integrations/website")
@Public() // authenticated by the per-network service token instead of JWT
@UseGuards(ServiceTokenGuard)
export class WebsiteLoyaltyController {
  /** Per-network throttle: the token alone must not allow unbounded DB load. */
  private static readonly RATE_LIMIT_PER_MINUTE = 600;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly tierProgress: TierProgressService,
    private readonly rate: RateLimitService,
  ) {}

  @Get("balance")
  async balance(@Query("tenantSlug") tenantSlug: string, @Query("phone") phone: string) {
    this.throttle(tenantSlug);
    const tenant = await tenantBySlug(this.db, tenantSlug);
    const member = await this.findMember(tenantSlug, phone);
    const progress = await this.tierProgress.forAccount(
      tenant.id,
      member.member.id,
      member.account.id,
    );
    const settings = (tenant.settings ?? {}) as {
      programTerms?: ProgramTerms;
    };
    return {
      balancePoints: member.account.balancePoints,
      status: member.account.status,
      memberStatus: member.member.status,
      member: {
        phone: member.member.phone,
        firstName: member.member.firstName,
        lastName: member.member.lastName,
        middleName: member.member.middleName,
      },
      // Client-facing progress: percents only, never amounts (ADR 0006).
      progress: TierProgressService.forClient(progress),
      program: settings.programTerms ?? null,
      updatedAt: member.account.updatedAt,
    };
  }

  @Get("history")
  async history(
    @Query("tenantSlug") tenantSlug: string,
    @Query("phone") phone: string,
    @Query("limit", new DefaultValuePipe(20), ParseIntPipe) limit = 20,
  ) {
    this.throttle(tenantSlug);
    const member = await this.findMember(tenantSlug, phone);
    const rows = await this.db
      .select()
      .from(ledgerEntries)
      .where(eq(ledgerEntries.accountId, member.account.id))
      .orderBy(desc(ledgerEntries.createdAt))
      .limit(Math.min(100, Math.max(1, limit)));
    return {
      items: rows.map((entry) => ({
        id: entry.id,
        entryType: entry.entryType,
        points: entry.points,
        balanceAfter: entry.balanceAfter,
        createdAt: entry.createdAt,
        reason: entry.reason,
      })),
    };
  }

  private throttle(tenantSlug: string): void {
    if (
      !this.rate.hit(
        `website:${tenantSlug}`,
        WebsiteLoyaltyController.RATE_LIMIT_PER_MINUTE,
        60 * 1000,
      )
    ) {
      throw new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async findMember(tenantSlug: string, phoneInput: string) {
    const tenant = await tenantBySlug(this.db, tenantSlug);
    const phone = normalizePhone(phoneInput);
    // Filter by the network explicitly: one phone can be a member of both
    // ProHook and Bunker (ADR 0004), the bare phone lookup would randomly
    // resolve the other network's member and 404.
    const [row] = await this.db
      .select({ member: members, account: accounts })
      .from(members)
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(and(eq(members.phone, phone), eq(members.tenantId, tenant.id)))
      .limit(1);
    if (!row) {
      throw new NotFoundException("Member not found");
    }
    return row;
  }
}
