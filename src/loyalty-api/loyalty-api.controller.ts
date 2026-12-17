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

  /** Discount/redemption calculation for the draft receipt. */
  @Post("retaildemand/recalc")
  @HttpCode(HttpStatus.OK)
  async recalcRetailDemand(@Param("tenant") tenant: string, @Body() body: unknown) {
    const t = await this.api.resolveTenant(tenant);
    return this.api.recalcRetailDemand(t, body);
  }

  /** Redemption confirmation code to the buyer. */
  @Post("retaildemand/verify")
  @HttpCode(HttpStatus.OK)
  async verifyRetailDemand(@Param("tenant") tenant: string, @Body() body: unknown) {
    const t = await this.api.resolveTenant(tenant);
    return this.api.verifyRetailDemand(t, body);
  }

  /** Sale is through: burn the redeemed points, record the accrual. */
  @Post("retaildemand")
  async createRetailDemand(@Param("tenant") tenant: string, @Body() body: unknown) {
    const t = await this.api.resolveTenant(tenant);
    await this.api.createRetailDemand(t, body);
    return {};
  }

  /** Return is through: compensate the linked sale. */
  @Post("retailsalesreturn")
  async createRetailSalesReturn(@Param("tenant") tenant: string, @Body() body: unknown) {
    const t = await this.api.resolveTenant(tenant);
    await this.api.createRetailSalesReturn(t, body);
    return {};
  }

  /** Gift certificates are not part of this program. */
  @Get("giftcard")
  async giftcard(@Param("tenant") tenant: string) {
    await this.api.resolveTenant(tenant);
    this.api.giftcardNotFound();
  }
}
