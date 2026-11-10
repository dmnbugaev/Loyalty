import { Global, Module } from "@nestjs/common";
import { AuditLogsController } from "./audit-logs.controller.js";
import { AuditService } from "./audit.service.js";

@Global()
@Module({
  controllers: [AuditLogsController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule {}
