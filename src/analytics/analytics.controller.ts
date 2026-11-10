import { Controller, Get, Query } from "@nestjs/common";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { listTenantFilter } from "../common/tenant-scope.js";
import { AnalyticsService } from "./analytics.service.js";

function parseDate(value: string | undefined, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

@Controller("admin/analytics")
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get()
  @Roles("super_admin", "tenant_admin", "manager")
  async overview(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const now = new Date();
    const range = {
      from: parseDate(from, new Date(now.getTime() - 30 * 24 * 3600 * 1000)),
      to: parseDate(to, now),
    };
    return this.analytics.overview(listTenantFilter(actor, tenantId), range);
  }
}
