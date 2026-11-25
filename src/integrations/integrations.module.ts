import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { LedgerModule } from "../ledger/ledger.module.js";
import { MembersModule } from "../members/members.module.js";
import { VerificationModule } from "../verification/verification.module.js";
import { BotLoyaltyController } from "./bot-loyalty.controller.js";
import { ClientLoyaltyService } from "./client-loyalty.service.js";
import { MiniAppLoyaltyController } from "./miniapp-loyalty.controller.js";
import { ServiceTokenGuard } from "./service-token.guard.js";
import { WebsiteLoyaltyController } from "./website-loyalty.controller.js";

@Module({
  imports: [MembersModule, AuthModule, LedgerModule, VerificationModule],
  controllers: [MiniAppLoyaltyController, BotLoyaltyController, WebsiteLoyaltyController],
  providers: [ServiceTokenGuard, ClientLoyaltyService],
})
export class IntegrationsModule {}
