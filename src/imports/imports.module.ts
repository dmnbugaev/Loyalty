import { Module } from "@nestjs/common";
import { LedgerModule } from "../ledger/ledger.module.js";
import { TenantsModule } from "../tenants/tenants.module.js";
import { ImportService } from "./import.service.js";
import { ImportsController } from "./imports.controller.js";
import { MoyskladCatalogModule } from "./moysklad-catalog.module.js";

@Module({
  imports: [TenantsModule, MoyskladCatalogModule, LedgerModule],
  controllers: [ImportsController],
  providers: [ImportService],
  exports: [ImportService],
})
export class ImportsModule {}
