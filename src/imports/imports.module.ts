import { Module } from "@nestjs/common";
import { LedgerModule } from "../ledger/ledger.module.js";
import { TenantsModule } from "../tenants/tenants.module.js";
import { ImportService } from "./import.service.js";
import { ImportsController } from "./imports.controller.js";
import { MOYSKLAD_FETCH, MoySkladClient } from "./moysklad.client.js";

@Module({
  imports: [TenantsModule, LedgerModule],
  controllers: [ImportsController],
  providers: [
    ImportService,
    MoySkladClient,
    {
      provide: MOYSKLAD_FETCH,
      useValue: async (
        url: string,
        init?: { headers: Record<string, string> },
      ): Promise<Response> => fetch(url, { headers: init?.headers }),
    },
  ],
  exports: [ImportService],
})
export class ImportsModule {}
