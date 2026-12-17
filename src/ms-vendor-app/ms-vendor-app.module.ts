import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module.js";
import { APPS_API_FETCH, MsVendorAppService } from "./ms-vendor-app.service.js";
import { MsVendorAppController } from "./ms-vendor-app.controller.js";

/**
 * MoySklad Vendor API 1.0 lifecycle for the private loyalty solution
 * (activation callbacks, settings iframe binding the account to a network).
 * Public routes behind the vendor JWT; the default fetch is the real one.
 */
@Module({
  imports: [AuthModule],
  controllers: [MsVendorAppController],
  providers: [
    MsVendorAppService,
    { provide: APPS_API_FETCH, useValue: fetch },
  ],
  exports: [MsVendorAppService],
})
export class MsVendorAppModule {}
