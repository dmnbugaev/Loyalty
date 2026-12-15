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
import { and, eq } from "drizzle-orm";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { Public } from "../auth/decorators/public.decorator.js";
import { DB, type Db } from "../database/database.module.js";
import {
  accounts,
  memberIdentities,
  members,
} from "../database/schema.js";
import { ClientLoyaltyService } from "./client-loyalty.service.js";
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
    "Бонусный счёт не привязан. Чтобы привязать карту, нажмите «Поделиться номером» в боте — карта создастся автоматически.",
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
    private readonly clientLoyalty: ClientLoyaltyService,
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
    const snapshot = await this.clientLoyalty.snapshot(tenant.id, String(user.id));
    return snapshot ?? NOT_BOUND;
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
