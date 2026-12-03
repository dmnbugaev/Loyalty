import { Global, Module } from "@nestjs/common";
import { DomainEventsService } from "./domain-events.service.js";
import { OutboxService } from "./outbox.service.js";

@Global()
@Module({
  providers: [OutboxService, DomainEventsService],
  exports: [OutboxService],
})
export class OutboxModule {}
