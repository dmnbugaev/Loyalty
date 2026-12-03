import { Module, forwardRef } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { EmployeesModule } from "../employees/employees.module.js";
import { MembersModule } from "../members/members.module.js";
import { MoyskladCatalogModule } from "../imports/moysklad-catalog.module.js";
import { VerificationModule } from "../verification/verification.module.js";
import { LedgerAdminController } from "./admin.controller.js";
import { LedgerService } from "./ledger.service.js";
import { LoyaltyRulesService } from "./loyalty-rules.service.js";
import { LoyaltyRulesController } from "./loyalty-rules.controller.js";
import { OpsController } from "./ops.controller.js";
import { SweeperService } from "./sweeper.service.js";
import { TierProgressService } from "./tier-progress.service.js";

@Module({
  imports: [
    forwardRef(() => MembersModule),
    AuthModule,
    EmployeesModule,
    MoyskladCatalogModule,
    forwardRef(() => VerificationModule),
  ],
  controllers: [OpsController, LoyaltyRulesController, LedgerAdminController],
  providers: [LedgerService, LoyaltyRulesService, SweeperService, TierProgressService],
  exports: [LedgerService, TierProgressService],
})
export class LedgerModule {}
