import { Module, forwardRef } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { LedgerModule } from "../ledger/ledger.module.js";
import {
  ConsoleVerificationSender,
  MaxVerificationSender,
  TelegramVerificationSender,
  VERIFICATION_SENDERS,
  type SenderRegistry,
} from "./senders.js";
import { VerificationService } from "./verification.service.js";

@Module({
  imports: [forwardRef(() => LedgerModule)],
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
    VerificationService,
  ],
  exports: [VerificationService],
})
export class VerificationModule {}
