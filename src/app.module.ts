import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { ScheduleModule } from "@nestjs/schedule";
import { AnalyticsModule } from "./analytics/analytics.module.js";
import { AppController } from "./app.controller.js";
import { AppService } from "./app.service.js";
import { AuditModule } from "./audit/audit.module.js";
import { AuthModule } from "./auth/auth.module.js";
import {
  appConfig,
  authRateLimitConfig,
  databaseConfig,
  devVerificationConfig,
  jwtConfig,
  otpConfig,
} from "./config/configuration.js";
import { validateEnv } from "./config/env.validation.js";
import { DatabaseModule } from "./database/database.module.js";
import { EmployeesModule } from "./employees/employees.module.js";
import { HealthModule } from "./health/health.module.js";
import { LedgerModule } from "./ledger/ledger.module.js";
import { MembersModule } from "./members/members.module.js";
import { OutboxModule } from "./outbox/outbox.module.js";
import { PromotionsModule } from "./promotions/promotions.module.js";
import { StoresModule } from "./stores/stores.module.js";
import { TenantsModule } from "./tenants/tenants.module.js";
import { VerificationModule } from "./verification/verification.module.js";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [
        appConfig,
        databaseConfig,
        jwtConfig,
        authRateLimitConfig,
        otpConfig,
        devVerificationConfig,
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
    EmployeesModule,
    AuthModule,
    HealthModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
