import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { LedgerModule } from '../ledger/ledger.module.js';
import { TenantsModule } from '../tenants/tenants.module.js';
import { ImportsModule } from './imports.module.js';
import { MoyskladCatalogModule } from './moysklad-catalog.module.js';
import { MoyskladBalancePushService } from './moysklad-balance-push.service.js';
import { MoyskladCounterpartySyncService } from './moysklad-counterparty-sync.service.js';
import { MoyskladDiscountService } from './moysklad-discount.service.js';
import { MoyskladPollerService } from './moysklad-poller.service.js';
import { MoyskladRedemptionService } from './moysklad-redemption.service.js';
import { MoyskladRetryController } from './moysklad-retry.controller.js';
import { MoyskladStoreSyncService } from './moysklad-store-sync.service.js';
import { RegisterAuditAdminController } from './register-audit.controller.js';
import { RegisterAuditService } from './register-audit.service.js';
import {
  MoyskladBalancePushAdminController,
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
    MoyskladBalancePushAdminController,
    MoyskladRetryController,
    RegisterAuditAdminController,
  ],
  providers: [
    MoyskladCounterpartySyncService,
    MoyskladStoreSyncService,
    MoyskladDiscountService,
    MoyskladRedemptionService,
    MoyskladWebhookService,
    MoyskladPollerService,
    MoyskladBalancePushService,
    RegisterAuditService,
  ],
  exports: [
    MoyskladCounterpartySyncService,
    MoyskladWebhookService,
    MoyskladPollerService,
  ],
})
export class MoyskladWebhookModule {}
