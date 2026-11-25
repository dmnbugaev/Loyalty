import { Module } from "@nestjs/common";
import { RfmController } from "./rfm.controller.js";
import { RfmService } from "./rfm.service.js";

@Module({
  controllers: [RfmController],
  providers: [RfmService],
})
export class RfmModule {}
