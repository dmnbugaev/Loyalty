import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpException,
  HttpStatus,
  Inject,
  Post,
  UseGuards,
} from "@nestjs/common";
import { IsInt, IsOptional, IsString, Length, Matches, Max, MaxLength, Min } from "class-validator";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { Public } from "../auth/decorators/public.decorator.js";
import { DB, type Db } from "../database/database.module.js";
import { MembersService } from "../members/members.service.js";
import { ClientLoyaltyService } from "./client-loyalty.service.js";
import { ServiceTokenGuard } from "./service-token.guard.js";
import { tenantBySlug } from "./telegram-tenant.js";

export class BotLoyaltyRequestDto {
  @IsString()
  @Matches(/^[a-z0-9-]+$/)
  tenantSlug!: string;

  /** Telegram user id from the bot update — the trusted bot server passes it. */
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  telegramUserId!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  historyLimit?: number;
}

export class BotRegisterDto {
  @IsString()
  @Matches(/^[a-z0-9-]+$/)
  tenantSlug!: string;

  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  telegramUserId!: number;

  /** User id of the shared contact — must be the sender themselves. */
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  contactUserId!: number;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  username?: string | null;

  @IsString()
  @Length(6, 20)
  phone!: string;
}

const NOT_BOUND = {
  status: "not_bound" as const,
  message:
    "Бонусный счёт не привязан. Чтобы привязать карту, нажмите «Поделиться номером» в боте — карта создастся автоматически.",
};

/**
 * Chat-side bot integration. The bot servers (@prohook_app_bot /
 * @bunker_app_bot) are trusted server-to-server callers authenticated by the
 * per-network service token (the same secret the websites use); the end user
 * is identified by their Telegram user id, which the bot takes from the
 * update itself — a chat message cannot forge initData the way a web view
 * could, but it also has no initData, hence the service token path.
 */
@Controller("integrations/bot")
@Public() // authenticated by the per-network service token instead of JWT
@UseGuards(ServiceTokenGuard)
export class BotLoyaltyController {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly rate: RateLimitService,
    private readonly clientLoyalty: ClientLoyaltyService,
    private readonly membersService: MembersService,
  ) {}

  /** Loyalty snapshot for the bot «Бонусы» screen. */
  @Post("loyalty")
  @HttpCode(HttpStatus.OK)
  async loyalty(@Body() dto: BotLoyaltyRequestDto) {
    if (!this.rate.hit(`botloyalty:${dto.telegramUserId}`, 30, 60 * 60 * 1000)) {
      throw new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS);
    }
    const tenant = await tenantBySlug(this.db, dto.tenantSlug);
    const snapshot = await this.clientLoyalty.snapshot(
      tenant.id,
      String(dto.telegramUserId),
      dto.historyLimit ?? 5,
    );
    return snapshot ?? NOT_BOUND;
  }

  /**
   * Self-service registration/binding: the member shares their own contact
   * in the bot, the bot server forwards it here. Creates the card when the
   * phone is new, links the existing member otherwise; repeats are answered
   * idempotently (already_bound).
   */
  @Post("register")
  @HttpCode(HttpStatus.OK)
  async register(@Body() dto: BotRegisterDto) {
    if (!this.rate.hit(`botregister:${dto.telegramUserId}`, 10, 60 * 60 * 1000)) {
      throw new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS);
    }
    // A contact belonging to someone else proves nothing about the sender.
    if (dto.contactUserId !== dto.telegramUserId) {
      throw new BadRequestException("The shared contact must belong to the sender");
    }
    const tenant = await tenantBySlug(this.db, dto.tenantSlug);
    return this.membersService.registerTelegramContact({
      tenantId: tenant.id,
      providerUserId: String(dto.telegramUserId),
      username: dto.username ?? null,
      phone: dto.phone,
    });
  }
}
