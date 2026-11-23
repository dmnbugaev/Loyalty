import { Module, forwardRef } from "@nestjs/common";
import { LedgerModule } from "../ledger/ledger.module.js";
import { MembersController } from "./members.controller.js";
import { MembersService } from "./members.service.js";

@Module({
  imports: [forwardRef(() => LedgerModule)],
  controllers: [MembersController],
  providers: [MembersService],
  exports: [MembersService],
})
export class MembersModule {}
