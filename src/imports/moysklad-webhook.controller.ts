import { Body, Controller, HttpCode, HttpStatus, HttpException, Ip, Param, Post } from "@nestjs/common";
import { RateLimitService } from "../auth/rate-limit.service.js";
import { Public } from "../auth/decorators/public.decorator.js";
import { MoyskladWebhookService } from "./moysklad-webhook.service.js";

/**
 * MoySklad pushes notifications to /v1/webhooks/moysklad/:secret — the
 * secret both authenticates the call and selects the network (ADR 0008).
 * Notifications carry metadata only; the service pulls full objects.
 */
@Controller("webhooks/moysklad")
export class MoyskladWebhookController {
  constructor(
    private readonly webhooks: MoyskladWebhookService,
    private readonly rate: RateLimitService,
  ) {}

  @Public()
  @Post(":secret")
  @HttpCode(HttpStatus.OK)
  async handle(
    @Param("secret") secret: string,
    @Body() body: unknown,
    @Ip() ip: string,
  ) {
    if (!this.rate.hit(`mswebhook:${ip}`, 600, 60 * 60 * 1000)) {
      throw new HttpException("Too many webhook calls", HttpStatus.TOO_MANY_REQUESTS);
    }
    const tenant = await this.webhooks.resolveTenant(secret);
    const events = this.webhooks.parseEvents(body);
    return this.webhooks.handle(tenant, events);
  }
}
