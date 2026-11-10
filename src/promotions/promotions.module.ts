import { Injectable, Logger, Module } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { TenantsModule } from "../tenants/tenants.module.js";
import { PromotionsController } from "./promotions.controller.js";
import { PromotionsService } from "./promotions.service.js";

/** Lifecycle: scheduled→active (while slots last), active→finished by dates. */
@Injectable()
export class PromotionSweeper {
  private readonly logger = new Logger(PromotionSweeper.name);

  constructor(private readonly promotions: PromotionsService) {}

  @Interval(60_000)
  async sweep(): Promise<void> {
    try {
      await this.promotions.runLifecycleSweep();
    } catch (error) {
      this.logger.error(
        `promotion sweep failed: ${error instanceof Error ? error.message : "unknown"}`,
      );
    }
  }
}

@Module({
  imports: [TenantsModule],
  controllers: [PromotionsController],
  providers: [PromotionsService, PromotionSweeper],
  exports: [PromotionsService],
})
export class PromotionsModule {}
