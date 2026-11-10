import { Module } from "@nestjs/common";
import { EmployeesService } from "./employees.service.js";

@Module({
  providers: [EmployeesService],
  exports: [EmployeesService],
})
export class EmployeesModule {}
