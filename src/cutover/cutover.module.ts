import { Module } from "@nestjs/common";
import { LedgerModule } from "../ledger/ledger.module.js";
import { TeycaModule } from "../integrations/teyca/teyca.module.js";
import { MoyskladCatalogModule } from "../imports/moysklad-catalog.module.js";
import { CutoverReadinessController } from "./cutover-readiness.controller.js";
import { CutoverReadinessService } from "./cutover-readiness.service.js";
import { NightlyChecksService } from "./nightly-checks.service.js";

/** Cutover readiness (ADR 0013): пред-flight проверки дня переключения. */
@Module({
  imports: [LedgerModule, TeycaModule, MoyskladCatalogModule],
  controllers: [CutoverReadinessController],
  providers: [CutoverReadinessService, NightlyChecksService],
})
export class CutoverModule {}
