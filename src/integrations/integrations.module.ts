import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { MembersModule } from "../members/members.module.js";
import { MiniAppLoyaltyController } from "./miniapp-loyalty.controller.js";
import { ServiceTokenGuard } from "./service-token.guard.js";
import { WebsiteLoyaltyController } from "./website-loyalty.controller.js";

@Module({
  imports: [MembersModule, AuthModule],
  controllers: [MiniAppLoyaltyController, WebsiteLoyaltyController],
  providers: [ServiceTokenGuard],
})
export class IntegrationsModule {}
