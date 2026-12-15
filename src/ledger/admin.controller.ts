import { Controller, Get, Query } from "@nestjs/common";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { FULL_ACCESS_ROLES } from "../auth/roles.js";
import { listTenantFilter } from "../common/tenant-scope.js";
import { LedgerService } from "./ledger.service.js";

@Controller("admin")
export class LedgerAdminController {
  constructor(private readonly ledger: LedgerService) {}

  /** Balance-vs-ledger invariant check for the admin panel. */
  @Get("reconciliation")
  @Roles(...FULL_ACCESS_ROLES)
  async reconciliation(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId?: string,
  ) {
    return this.ledger.reconciliation(listTenantFilter(actor, tenantId));
  }
}
