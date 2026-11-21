import {
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Ip,
  Post,
  UnauthorizedException,
} from "@nestjs/common";
import { IsDateString, IsOptional, IsString, Length, Matches, MaxLength } from "class-validator";
import { and, desc, eq } from "drizzle-orm";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { Public } from "../auth/decorators/public.decorator.js";
import { DB, type Db } from "../database/database.module.js";
import { TierProgressService } from "../ledger/tier-progress.service.js";
import {
  accounts,
  ledgerEntries,
  memberIdentities,
  members,
  redemptionRequests,
  stores,
} from "../database/schema.js";
import { MembersService } from "../members/members.service.js";
import { parseInitData } from "./telegram/initdata.js";
import { telegramBotToken, tenantBySlug } from "./telegram-tenant.js";

const INITDATA_MAX_AGE_SECONDS = 24 * 60 * 60;

export class MiniAppRequestDto {
  @IsString()
  @Matches(/^[a-z0-9-]+$/)
  tenantSlug!: string;

  @IsString()
  @Length(100, 8192)
  initData!: string;
}

export class UpdateProfileDto extends MiniAppRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  firstName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  lastName?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  middleName?: string | null;

  @IsOptional()
  @IsDateString()
  birthDate?: string | null;
}

const NOT_BOUND = {
  status: "not_bound" as const,
  message:
    "Бонусный счёт не привязан к этому Telegram. Обратитесь на кассу, чтобы привязать карту.",
};

/**
 * Mini App integration: initData is verified against the network's own bot
 * token, so a bound Telegram account is a sufficient member credential.
 */
@Controller("integrations/miniapp")
export class MiniAppLoyaltyController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly membersService: MembersService,
    private readonly rate: RateLimitService,
    private readonly tierProgress: TierProgressService,
  ) {}

  /** Balance, recent history and any pending redemption for the member. */
  @Public()
  @Post("loyalty")
  @HttpCode(HttpStatus.OK)
  async loyalty(@Body() dto: MiniAppRequestDto, @Ip() ip: string) {
    if (!this.rate.hit(`miniapp:${ip}`, 120, 60 * 60 * 1000)) {
      throw new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS);
    }
    const tenant = await tenantBySlug(this.db, dto.tenantSlug);
    const user = this.verify(dto);
    const bound = await this.boundMember(tenant.id, String(user.id));
    if (!bound) return NOT_BOUND;

    const [entryRows, pending, progress] = await Promise.all([
      this.db
        .select()
        .from(ledgerEntries)
        .where(eq(ledgerEntries.accountId, bound.account.id))
        .orderBy(desc(ledgerEntries.createdAt))
        .limit(20),
      this.db
        .select({
          id: redemptionRequests.id,
          pointsRequested: redemptionRequests.pointsRequested,
          expiresAt: redemptionRequests.expiresAt,
          storeName: stores.name,
        })
        .from(redemptionRequests)
        .innerJoin(stores, eq(stores.id, redemptionRequests.storeId))
        .where(
          and(
            eq(redemptionRequests.accountId, bound.account.id),
            eq(redemptionRequests.status, "pending_verification"),
          ),
        )
        .orderBy(desc(redemptionRequests.createdAt))
        .limit(1),
      this.tierProgress.forAccount(tenant.id, bound.member.id, bound.account.id),
    ]);

    return {
      status: "bound" as const,
      member: {
        id: bound.member.id,
        phone: bound.member.phone,
        firstName: bound.member.firstName,
        lastName: bound.member.lastName,
        middleName: bound.member.middleName,
        birthDate: bound.member.birthDate,
        status: bound.member.status,
      },
      account: {
        balancePoints: bound.account.balancePoints,
        status: bound.account.status,
      },
      // Customer-facing progress: percents and dates only, never amounts
      // (the customer should not be told how much to spend).
      progress: TierProgressService.forClient(progress),
      history: entryRows.map((entry) => ({
        id: entry.id,
        entryType: entry.entryType,
        points: entry.points,
        balanceAfter: entry.balanceAfter,
        createdAt: entry.createdAt,
        reason: entry.reason,
      })),
      pendingRedemption: pending[0] ?? null,
    };
  }

  /** The member updates their own profile data. */
  @Public()
  @Post("profile")
  @HttpCode(HttpStatus.OK)
  async updateProfile(@Body() dto: UpdateProfileDto, @Ip() ip: string) {
    if (!this.rate.hit(`miniapp:${ip}`, 60, 60 * 60 * 1000)) {
      throw new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS);
    }
    const tenant = await tenantBySlug(this.db, dto.tenantSlug);
    const user = this.verify(dto);
    const bound = await this.boundMember(tenant.id, String(user.id));
    if (!bound) return NOT_BOUND;

    await this.membersService.update(bound.member.id, {
      ...(dto.firstName !== undefined ? { firstName: dto.firstName } : {}),
      ...(dto.lastName !== undefined ? { lastName: dto.lastName } : {}),
      ...(dto.middleName !== undefined ? { middleName: dto.middleName } : {}),
      ...(dto.birthDate !== undefined ? { birthDate: dto.birthDate } : {}),
    });
    return { status: "updated" as const };
  }

  private verify(dto: MiniAppRequestDto) {
    const parsed = parseInitData(
      dto.initData,
      telegramBotToken(dto.tenantSlug),
      INITDATA_MAX_AGE_SECONDS,
    );
    if (!parsed.user || parsed.reject) {
      throw new UnauthorizedException("Invalid Telegram initData");
    }
    return parsed.user;
  }

  private async boundMember(tenantId: string, providerUserId: string) {
    const [row] = await this.db
      .select({ member: members, account: accounts })
      .from(memberIdentities)
      .innerJoin(members, eq(members.id, memberIdentities.memberId))
      .innerJoin(accounts, eq(accounts.memberId, members.id))
      .where(
        and(
          eq(memberIdentities.provider, "telegram"),
          eq(memberIdentities.providerUserId, providerUserId),
          eq(members.tenantId, tenantId),
        ),
      )
      .limit(1);
    return row ?? null;
  }
}
