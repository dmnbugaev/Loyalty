import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { TenantsModule } from '../tenants/tenants.module.js';
import { ImportsModule } from './imports.module.js';
import { MoyskladCatalogModule } from './moysklad-catalog.module.js';
import { MoyskladCounterpartySyncService } from './moysklad-counterparty-sync.service.js';
import { MoyskladDiscountService } from './moysklad-discount.service.js';
import { MoyskladPollerService } from './moysklad-poller.service.js';
import { MoyskladRetryController } from './moysklad-retry.controller.js';
import { MoyskladStoreSyncService } from './moysklad-store-sync.service.js';
import {
  MoyskladCounterpartyAdminController,
  MoyskladDiscountDeliveryAdminController,
  MoyskladPollAdminController,
  MoyskladStoreSyncAdminController,
} from './moysklad-webhook-admin.controller.js';
import { MoyskladWebhookController } from './moysklad-webhook.controller.js';
import { MoyskladWebhookService } from './moysklad-webhook.service.js';

@Module({
  imports: [
    AuthModule,
    LedgerModule,
    TenantsModule,
    MoyskladCatalogModule,
    ImportsModule,
  ],
  controllers: [
    MoyskladWebhookController,
    MoyskladDiscountDeliveryAdminController,
    MoyskladPollAdminController,
    MoyskladCounterpartyAdminController,
    MoyskladStoreSyncAdminController,
    MoyskladRetryController,
  ],
  providers: [
    MoyskladCounterpartySyncService,
    MoyskladStoreSyncService,
    MoyskladDiscountService,
    MoyskladWebhookService,
    MoyskladPollerService,
  ],
  exports: [
    MoyskladCounterpartySyncService,
    MoyskladWebhookService,
    MoyskladPollerService,
  ],
})
export class MoyskladWebhookModule {}
