import { Module } from "@nestjs/common";
import { MoyskladCatalogController } from "./moysklad-catalog.controller.js";
import { MoyskladCatalogService } from "./moysklad-catalog.service.js";
import { MOYSKLAD_FETCH, MoySkladClient } from "./moysklad.client.js";
import { TenantsModule } from "../tenants/tenants.module.js";

/**
 * Stands apart from ImportsModule so the ledger (redemption minimum-price
 * checks) can use the catalog without a module cycle.
 */
@Module({
  imports: [TenantsModule],
  controllers: [MoyskladCatalogController],
  providers: [
    MoyskladCatalogService,
    MoySkladClient,
    {
      provide: MOYSKLAD_FETCH,
      useValue: async (
        url: string,
        init?: { headers: Record<string, string> },
      ): Promise<Response> => fetch(url, { headers: init?.headers }),
    },
  ],
  exports: [MoyskladCatalogService, MoySkladClient],
})
export class MoyskladCatalogModule {}
