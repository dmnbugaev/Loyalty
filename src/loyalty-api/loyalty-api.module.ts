import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { LedgerModule } from "../ledger/ledger.module.js";
import { MembersModule } from "../members/members.module.js";
import { VerificationModule } from "../verification/verification.module.js";
import { LoyaltyApiController } from "./loyalty-api.controller.js";
import { LoyaltyApiGuard } from "./loyalty-api.guard.js";
import { LoyaltyApiService } from "./loyalty-api.service.js";
import { MS_FETCH } from "./loyalty-api.fetch.js";

/**
 * Loyalty API 1.0 — the endpoints the MoySklad POS calls (balance, buyer
 * search, redemption/earn, return). Public routes behind the LoyaltyApiGuard
 * token.
 */
@Module({
  imports: [AuthModule, MembersModule, LedgerModule, VerificationModule],
  controllers: [LoyaltyApiController],
  providers: [
    LoyaltyApiGuard,
    LoyaltyApiService,
    { provide: MS_FETCH, useValue: fetch },
  ],
})
export class LoyaltyApiModule {}
