import { Module, forwardRef } from "@nestjs/common";
import { VerificationModule } from "../verification/verification.module.js";
import { LedgerModule } from "../ledger/ledger.module.js";
import { MemberRegistrationsService } from "./member-registrations.service.js";
import { MembersController } from "./members.controller.js";
import { MembersService } from "./members.service.js";

@Module({
  imports: [forwardRef(() => LedgerModule), forwardRef(() => VerificationModule)],
  controllers: [MembersController],
  providers: [MembersService, MemberRegistrationsService],
  exports: [MembersService, MemberRegistrationsService],
})
export class MembersModule {}
