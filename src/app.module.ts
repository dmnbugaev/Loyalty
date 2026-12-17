import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ServeStaticModule } from '@nestjs/serve-static';
import { ScheduleModule } from '@nestjs/schedule';
import { AnalyticsModule } from './analytics/analytics.module.js';
import { RfmModule } from './rfm/rfm.module.js';
import { AuditModule } from './audit/audit.module.js';
import { CutoverModule } from './cutover/cutover.module.js';
import { AuthModule } from './auth/auth.module.js';
import {
  appConfig,
  authRateLimitConfig,
  databaseConfig,
  devVerificationConfig,
  exolveConfig,
  jwtConfig,
  otpConfig,
  serviceTokensConfig,
  msVendorAppConfig,
} from './config/configuration.js';
import { validateEnv } from './config/env.validation.js';
import { DatabaseModule } from './database/database.module.js';
import { EmployeesModule } from './employees/employees.module.js';
import { ExportsModule } from './exports/exports.module.js';
import { IntegrationsModule } from './integrations/integrations.module.js';
import { ImportsModule } from './imports/imports.module.js';
import { MoyskladWebhookModule } from './imports/moysklad-webhook.module.js';
import { LoyaltyApiModule } from './loyalty-api/loyalty-api.module.js';
import { MsVendorAppModule } from './ms-vendor-app/ms-vendor-app.module.js';
import { HealthModule } from './health/health.module.js';
import { TeycaModule } from './integrations/teyca/teyca.module.js';
import { LedgerModule } from './ledger/ledger.module.js';
import { MembersModule } from './members/members.module.js';
import { OutboxModule } from './outbox/outbox.module.js';
import { PromotionsModule } from './promotions/promotions.module.js';
import { StoresModule } from './stores/stores.module.js';
import { TenantsModule } from './tenants/tenants.module.js';
import { VerificationModule } from './verification/verification.module.js';

/** The built admin SPA is served by the API when admin/dist exists. */
const adminDist = join(process.cwd(), 'admin/dist');
const maybeServeAdmin = existsSync(join(adminDist, 'index.html'))
  ? [
      ServeStaticModule.forRoot({
        rootPath: adminDist,
        exclude: ['/v1/*path', '/health'],
      }),
    ]
  : [];

@Module({
  imports: [
    ...maybeServeAdmin,
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: process.env.NODE_ENV === 'test',
      load: [
        appConfig,
        databaseConfig,
        jwtConfig,
        authRateLimitConfig,
        otpConfig,
        devVerificationConfig,
        exolveConfig,
        serviceTokensConfig,
        msVendorAppConfig,
      ],
      validate: validateEnv,
    }),
    DatabaseModule,
    ScheduleModule.forRoot(),
    AuditModule,
    OutboxModule,
    TenantsModule,
    StoresModule,
    MembersModule,
    PromotionsModule,
    LedgerModule,
    VerificationModule,
    AnalyticsModule,
    RfmModule,
    EmployeesModule,
    AuthModule,
    IntegrationsModule,
    ExportsModule,
    ImportsModule,
    MoyskladWebhookModule,
    LoyaltyApiModule,
    MsVendorAppModule,
    TeycaModule,
    CutoverModule,
    HealthModule,
  ],
})
export class AppModule {}
