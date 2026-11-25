import { Module } from "@nestjs/common";
import { PromotionsModule } from "../promotions/promotions.module.js";
import { AnalyticsController } from "./analytics.controller.js";
import { AnalyticsService } from "./analytics.service.js";
import { OperationsLogController } from "./operations-log.controller.js";
import { OperationsLogService } from "./operations-log.service.js";

@Module({
  imports: [PromotionsModule],
  controllers: [AnalyticsController, OperationsLogController],
  providers: [AnalyticsService, OperationsLogService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
