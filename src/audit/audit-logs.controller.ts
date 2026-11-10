import {
  Controller,
  DefaultValuePipe,
  Get,
  ParseIntPipe,
  Query,
} from "@nestjs/common";
import { Inject } from "@nestjs/common";
import { and, desc, eq, sql } from "drizzle-orm";
import { CurrentEmployee, type AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";
import { Roles } from "../auth/decorators/roles.decorator.js";
import { listTenantFilter } from "../common/tenant-scope.js";
import { DB, type Db } from "../database/database.module.js";
import { auditLogs } from "../database/schema.js";

@Controller("audit-logs")
export class AuditLogsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get()
  @Roles("super_admin", "tenant_admin")
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query("tenantId") tenantId?: string,
    @Query("entityType") entityType?: string,
    @Query("action") action?: string,
    @Query("page", new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query("limit", new DefaultValuePipe(50), ParseIntPipe) limit = 50,
  ) {
    const tenant = listTenantFilter(actor, tenantId);
    const conditions = [
      ...(tenant ? [eq(auditLogs.tenantId, tenant)] : []),
      ...(entityType ? [eq(auditLogs.entityType, entityType)] : []),
      ...(action ? [eq(auditLogs.action, action)] : []),
    ];
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const safeLimit = Math.min(200, Math.max(1, limit));
    const safePage = Math.max(1, page);

    const [items, counted] = await Promise.all([
      where === undefined
        ? this.db.select().from(auditLogs).orderBy(desc(auditLogs.createdAt)).limit(safeLimit).offset((safePage - 1) * safeLimit)
        : this.db.select().from(auditLogs).where(where).orderBy(desc(auditLogs.createdAt)).limit(safeLimit).offset((safePage - 1) * safeLimit),
      where === undefined
        ? this.db.select({ count: sql<number>`count(*)::int` }).from(auditLogs)
        : this.db.select({ count: sql<number>`count(*)::int` }).from(auditLogs).where(where),
    ]);
    return { items, total: counted[0]?.count ?? 0, page: safePage, limit: safeLimit };
  }
}
