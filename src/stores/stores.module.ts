import { Module } from "@nestjs/common";
import { TenantsModule } from "../tenants/tenants.module.js";
import { StoresController } from "./stores.controller.js";
import { StoresService } from "./stores.service.js";

@Module({
  imports: [TenantsModule],
  controllers: [StoresController],
  providers: [StoresService],
  exports: [StoresService],
})
export class StoresModule {}
