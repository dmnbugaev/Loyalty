import { Module, forwardRef } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { AuthModule } from "../auth/auth.module.js";
import { MembersModule } from "../members/members.module.js";
import { TenantsModule } from "../tenants/tenants.module.js";
import { LedgerModule } from "../ledger/ledger.module.js";
import { IdentityRequestsController } from "./identity-requests.controller.js";
import { IdentityRequestsService } from "./identity-requests.service.js";
import {
  ConsoleVerificationSender,
  MaxVerificationSender,
  TelegramVerificationSender,
  VERIFICATION_SENDERS,
  type SenderRegistry,
} from "./senders.js";
import { VerificationService } from "./verification.service.js";

@Module({
  imports: [TenantsModule, MembersModule, AuthModule, forwardRef(() => LedgerModule)],
  controllers: [IdentityRequestsController],
  providers: [
    TelegramVerificationSender,
    MaxVerificationSender,
    ConsoleVerificationSender,
    {
      provide: VERIFICATION_SENDERS,
      inject: [TelegramVerificationSender, MaxVerificationSender, ConsoleVerificationSender, ConfigService],
      useFactory: (
        telegram: TelegramVerificationSender,
        max: MaxVerificationSender,
        console_: ConsoleVerificationSender,
        config: ConfigService,
      ): SenderRegistry => {
        const devConsole =
          config.get<boolean>("devVerification.console") === true &&
          process.env.NODE_ENV !== "production";
        return devConsole
          ? { telegram: console_, max }
          : { telegram, max };
      },
    },
    IdentityRequestsService,
    VerificationService,
  ],
  exports: [VerificationService, IdentityRequestsService],
})
export class VerificationModule {}
