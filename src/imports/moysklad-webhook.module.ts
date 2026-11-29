import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { LedgerModule } from "../ledger/ledger.module.js";
import { ImportsModule } from "./imports.module.js";
import { MoyskladCatalogModule } from "./moysklad-catalog.module.js";
import { MoyskladPollerService } from "./moysklad-poller.service.js";
import { MoyskladPollAdminController } from "./moysklad-webhook-admin.controller.js";
import { MoyskladWebhookController } from "./moysklad-webhook.controller.js";
import { MoyskladWebhookService } from "./moysklad-webhook.service.js";

@Module({
  imports: [AuthModule, LedgerModule, MoyskladCatalogModule, ImportsModule],
  controllers: [MoyskladWebhookController, MoyskladPollAdminController],
  providers: [MoyskladWebhookService, MoyskladPollerService],
  exports: [MoyskladWebhookService, MoyskladPollerService],
})
export class MoyskladWebhookModule {}
