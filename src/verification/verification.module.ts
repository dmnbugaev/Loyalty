import { Module, forwardRef } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { EXOLVE_FETCH, exolveFetch } from "./exolve-transport.js";
import { AuthModule } from "../auth/auth.module.js";
import { LedgerModule } from "../ledger/ledger.module.js";
import {
  ConsoleVerificationSender,
  ExolveVoiceVerificationSender,
  MaxVerificationSender,
  TelegramVerificationSender,
  VERIFICATION_SENDERS,
  type SenderRegistry,
} from "./senders.js";
import { VerificationService } from "./verification.service.js";

@Module({
  imports: [forwardRef(() => LedgerModule), AuthModule],
  providers: [
    TelegramVerificationSender,
    MaxVerificationSender,
    ExolveVoiceVerificationSender,
    ConsoleVerificationSender,
    { provide: EXOLVE_FETCH, useValue: exolveFetch },
    {
      provide: VERIFICATION_SENDERS,
      inject: [
        TelegramVerificationSender,
        MaxVerificationSender,
        ExolveVoiceVerificationSender,
        ConsoleVerificationSender,
        ConfigService,
      ],
      useFactory: (
        telegram: TelegramVerificationSender,
        max: MaxVerificationSender,
        voice: ExolveVoiceVerificationSender,
        console_: ConsoleVerificationSender,
        config: ConfigService,
      ): SenderRegistry => {
        const devConsole =
          config.get<boolean>("devVerification.console") === true &&
          process.env.NODE_ENV !== "production";
        return devConsole
          ? { telegram: console_, max, voice: console_ }
          : { telegram, max, voice };
      },
    },
    VerificationService,
  ],
  exports: [VerificationService],
})
export class VerificationModule {}
