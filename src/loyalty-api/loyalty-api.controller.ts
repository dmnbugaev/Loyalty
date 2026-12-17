import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, UseGuards } from "@nestjs/common";
import { Public } from "../auth/decorators/public.decorator.js";
import { LoyaltyApiGuard } from "./loyalty-api.guard.js";
import { LoyaltyApiService } from "./loyalty-api.service.js";

/**
 * MoySklad Loyalty API 1.0 (server-side solution, <loyaltyApi/>): the POS
 * calls these endpoints while working with a buyer — buyer search, balance,
 * (stage B) discount recalculation, redemption code, sale/return.
 * Docs: dev.moysklad.ru/doc/api/loyalty/1.0.
 */
@Controller("ms-loyalty/:tenant")
@Public()
@UseGuards(LoyaltyApiGuard)
export class LoyaltyApiController {
  constructor(private readonly api: LoyaltyApiService) {}

  /** POS created/edited a buyer: find, link or register the member. */
  @Post("counterparty")
  async createCounterparty(
    @Param("tenant") tenant: string,
    @Body() body: unknown,
  ) {
    const t = await this.api.resolveTenant(tenant);
    return this.api.createCounterparty(t, body);
  }

  /** POS buyer search (phone / card number / name). */
  @Get("counterparty")
  async searchCounterparty(
    @Param("tenant") tenant: string,
    @Query("search") search: string | undefined,
    @Query("retailStoreId") retailStoreId: string | undefined,
  ) {
    const t = await this.api.resolveTenant(tenant);
    return this.api.searchCounterparty(t, search ?? "", retailStoreId);
  }

  /** Buyer balance shown next to the receipt. */
  @Post("counterparty/detail")
  @HttpCode(HttpStatus.OK)
  async counterpartyDetail(@Param("tenant") tenant: string, @Body() body: unknown) {
    const t = await this.api.resolveTenant(tenant);
    return this.api.counterpartyDetail(t, body);
  }
}
