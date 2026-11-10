import { Module } from "@nestjs/common";
import { EmployeesModule } from "../employees/employees.module.js";
import { MembersModule } from "../members/members.module.js";
import { LedgerService } from "./ledger.service.js";
import { LoyaltyRulesService } from "./loyalty-rules.service.js";
import { LoyaltyRulesController } from "./loyalty-rules.controller.js";
import { OpsController } from "./ops.controller.js";

@Module({
  imports: [MembersModule, EmployeesModule],
  controllers: [OpsController, LoyaltyRulesController],
  providers: [LedgerService, LoyaltyRulesService],
  exports: [LedgerService],
})
export class LedgerModule {}
