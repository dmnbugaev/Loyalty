import { BadRequestException, Controller, Get, Query } from "@nestjs/common";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { OFFICE_ROLES } from "../auth/roles.js";
import { listTenantFilter } from "../common/tenant-scope.js";
import { AnalyticsService, type SalesGroupBy } from "./analytics.service.js";

function parseDate(value: string | undefined, fallback: Date): Date {
  if (!value) return fallback;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
}

const GROUPS: SalesGroupBy[] = ["day", "week", "month"];

@Controller("admin/analytics")
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Get()
  @Roles(...OFFICE_ROLES)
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
    return this.analytics.overview(
      listTenantFilter(actor, tenantId),
      range,
      actor.role !== "marketer" && actor.role !== "smm",
    );
  }

  /** Teyca «Продажи»: revenue, avg check, buyers, points, sales vs returns + series. */
  @Get("sales")
  @Roles(...OFFICE_ROLES)
  async sales(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("storeId") storeId?: string,
    @Query("groupBy") groupBy?: string,
  ) {
    const now = new Date();
    const range = {
      from: parseDate(from, new Date(now.getTime() - 7 * 24 * 3600 * 1000)),
      to: parseDate(to, now),
    };
    const group = (groupBy as SalesGroupBy) ?? "day";
    if (!GROUPS.includes(group)) {
      throw new BadRequestException("groupBy must be one of day, week, month");
    }
    return this.analytics.sales(listTenantFilter(actor, tenantId), range, storeId ?? null, group);
  }

  /** Teyca «Статистика»: member base, bound identities, sources, networks. */
  @Get("stats")
  @Roles(...OFFICE_ROLES)
  async stats(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId?: string,
  ) {
    return this.analytics.stats(listTenantFilter(actor, tenantId));
  }
}
