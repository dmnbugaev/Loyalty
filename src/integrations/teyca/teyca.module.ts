import { Module } from "@nestjs/common";
import { LedgerModule } from "../../ledger/ledger.module.js";
import { TEYCA_FETCH, TeycaClient } from "./teyca.client.js";
import { TeycaSyncService } from "./teyca-sync.service.js";
import { TeycaSyncAdminController } from "./teyca-sync-admin.controller.js";
import { TeycaRemediationAdminController } from "./teyca-remediation-admin.controller.js";
import { TeycaRemediationService } from "./teyca-remediation.service.js";

@Module({
  imports: [LedgerModule],
  controllers: [TeycaSyncAdminController, TeycaRemediationAdminController],
  providers: [
    TeycaClient,
    TeycaSyncService,
    TeycaRemediationService,
    {
      provide: TEYCA_FETCH,
      useValue: async (
        url: string,
        init?: { method?: string; headers?: Record<string, string>; body?: string },
      ): Promise<{ ok: boolean; status: number; text: () => Promise<string> }> => {
        const response = await fetch(url, {
          method: init?.method ?? "GET",
          headers: init?.headers,
          body: init?.body,
        } as RequestInit);
        return { ok: response.ok, status: response.status, text: () => response.text() };
      },
    },
  ],
  exports: [TeycaSyncService],
})
export class TeycaModule {}
