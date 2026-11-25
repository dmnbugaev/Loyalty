import {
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
import { ClientLoyaltyService } from "./client-loyalty.service.js";
import { ServiceTokenGuard } from "./service-token.guard.js";
import { IdentityRequestsService } from "../verification/identity-requests.service.js";
import { tenantBySlug } from "./telegram-tenant.js";

export class BotLoyaltyRequestDto {
  @IsString()
  @Matches(/^[a-z0-9-]+$/)
  tenantSlug!: string;

  /** Telegram user id from the bot update — the trusted bot server passes it. */
  @IsInt()
  @Min(1)
  @Max(2147483647)
  telegramUserId!: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(20)
  historyLimit?: number;
}

export class BotIdentityRequestDto {
  @IsString()
  @Matches(/^[a-z0-9-]+$/)
  tenantSlug!: string;

  @IsInt()
  @Min(1)
  @Max(2147483647)
  telegramUserId!: number;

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
    "Бонусный счёт не привязан к этому Telegram. Нажмите «Привязать карту» и отправьте номер телефона.",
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
    private readonly identityRequests: IdentityRequestsService,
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

  /** Member-initiated card binding from the chat: request → staff approves in store. */
  @Post("identity-requests")
  @HttpCode(HttpStatus.OK)
  async createIdentityRequest(@Body() dto: BotIdentityRequestDto) {
    if (!this.rate.hit(`botbind:${dto.telegramUserId}`, 5, 60 * 60 * 1000)) {
      throw new HttpException("Too many requests", HttpStatus.TOO_MANY_REQUESTS);
    }
    return this.identityRequests.createFromBot({
      tenantSlug: dto.tenantSlug,
      telegramUserId: dto.telegramUserId,
      username: dto.username ?? null,
      phone: dto.phone,
    });
  }
}
