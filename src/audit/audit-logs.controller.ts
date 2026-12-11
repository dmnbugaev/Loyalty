import {
  Controller,
  DefaultValuePipe,
  Get,
  ParseIntPipe,
  Query,
} from '@nestjs/common';
import { Inject } from '@nestjs/common';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  CurrentEmployee,
  type AuthenticatedEmployee,
} from '../auth/decorators/current-employee.decorator.js';
import { Roles } from '../auth/decorators/roles.decorator.js';
import { listTenantFilter } from '../common/tenant-scope.js';
import { DB, type Db } from '../database/database.module.js';
import { auditLogs, employees } from '../database/schema.js';

/**
 * Substring match on the action name — the admin UI searches by a fragment
 * ("member.cre"). `%`, `_` and the escape char itself are escaped so user
 * input stays literal; the pattern is bound as a parameter, never inlined.
 */
function actionSubstring(action: string) {
  const escaped = action.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  return sql`${auditLogs.action} ilike ${'%' + escaped + '%'} escape '\\'`;
}

/**
 * Actor details are joined from employees for UI readability ("who exactly").
 * The audit row itself keeps only actorType/actorId — the join is a read-side
 * enrichment, additive to the API contract; null for system entries and for
 * employees removed from the directory.
 */
@Controller('audit-logs')
export class AuditLogsController {
  constructor(@Inject(DB) private readonly db: Db) {}

  @Get()
  @Roles('super_admin', 'tenant_admin')
  async list(
    @CurrentEmployee() actor: AuthenticatedEmployee,
    @Query('tenantId') tenantId?: string,
    @Query('entityType') entityType?: string,
    @Query('action') action?: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page = 1,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit = 50,
  ) {
    const tenant = listTenantFilter(actor, tenantId);
    const conditions = [
      ...(tenant ? [eq(auditLogs.tenantId, tenant)] : []),
      ...(entityType ? [eq(auditLogs.entityType, entityType)] : []),
      ...(action ? [actionSubstring(action)] : []),
    ];
    const where = conditions.length > 0 ? and(...conditions) : undefined;
    const safeLimit = Math.min(200, Math.max(1, limit));
    const safePage = Math.max(1, page);

    const baseRows = () =>
      this.db
        .select({
          log: auditLogs,
          actorLogin: employees.login,
          actorFullName: employees.fullName,
        })
        .from(auditLogs)
        .leftJoin(employees, eq(auditLogs.actorId, employees.id));

    const [rows, counted] = await Promise.all([
      where === undefined
        ? baseRows()
            .orderBy(desc(auditLogs.createdAt))
            .limit(safeLimit)
            .offset((safePage - 1) * safeLimit)
        : baseRows()
            .where(where)
            .orderBy(desc(auditLogs.createdAt))
            .limit(safeLimit)
            .offset((safePage - 1) * safeLimit),
      where === undefined
        ? this.db.select({ count: sql<number>`count(*)::int` }).from(auditLogs)
        : this.db
            .select({ count: sql<number>`count(*)::int` })
            .from(auditLogs)
            .where(where),
    ]);

    const items = rows.map(({ log, actorLogin, actorFullName }) => ({
      ...log,
      actor:
        log.actorType === 'employee' &&
        log.actorId !== null &&
        actorLogin !== null
          ? { id: log.actorId, login: actorLogin, fullName: actorFullName }
          : null,
    }));
    return {
      items,
      total: counted[0]?.count ?? 0,
      page: safePage,
      limit: safeLimit,
    };
  }
}
