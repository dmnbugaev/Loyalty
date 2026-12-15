import { ConflictException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { hash } from "@node-rs/argon2";
import { and, eq, inArray } from "drizzle-orm";
import { DB, type Db } from "../database/database.module.js";
import { isUniqueViolation } from "../common/pg-errors.js";
import { employees, employeeLoginHistory, employeeStoreAccess, stores, tenants } from "../database/schema.js";
import type { CreateEmployeeDto } from "./dto/create-employee.dto.js";

/** Argon2id parameters at OWASP level (same as the retail websites). */
const ARGON2_OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export type EmployeeRow = typeof employees.$inferSelect;

export interface LoginMeta {
  ip?: string;
  userAgent?: string;
}

@Injectable()
export class EmployeesService {
  constructor(@Inject(DB) private readonly db: Db) {}

  async findByLogin(login: string): Promise<EmployeeRow | undefined> {
    const normalized = login.trim().toLowerCase();
    const [row] = await this.db
      .select()
      .from(employees)
      .where(eq(employees.login, normalized))
      .limit(1);
    return row;
  }

  async findById(id: string): Promise<EmployeeRow | undefined> {
    const [row] = await this.db.select().from(employees).where(eq(employees.id, id)).limit(1);
    return row;
  }

  /** Tenant status alongside the employee row (suspended networks block logins). */
  async findByLoginWithTenant(
    login: string,
  ): Promise<{ employee: EmployeeRow; tenantStatus: string | null } | undefined> {
    const normalized = login.trim().toLowerCase();
    const [row] = await this.db
      .select({ employee: employees, tenantStatus: tenants.status })
      .from(employees)
      .leftJoin(tenants, eq(tenants.id, employees.tenantId))
      .where(eq(employees.login, normalized))
      .limit(1);
    return row;
  }

  async create(dto: CreateEmployeeDto): Promise<Omit<EmployeeRow, "passwordHash">> {
    const passwordHash = await hash(dto.password, ARGON2_OPTIONS);
    const { passwordHash: _omit, ...created } = await this.insert(dto, passwordHash);
    return created;
  }

  async recordLogin(employeeId: string, meta: LoginMeta, success: boolean): Promise<void> {
    await this.db.insert(employeeLoginHistory).values({
      employeeId,
      ip: meta.ip,
      userAgent: meta.userAgent,
      success,
    });
  }

  /** tenantId null = all employees (super admin). Excludes password hashes. */
  async list(
    tenantId: string | null,
  ): Promise<(Omit<EmployeeRow, "passwordHash"> & { storeIds: string[] })[]> {
    const rows = tenantId
      ? await this.db.select().from(employees).where(eq(employees.tenantId, tenantId))
      : await this.db.select().from(employees);
    const ids = rows.map((row) => row.id);
    const access = ids.length
      ? await this.db
          .select()
          .from(employeeStoreAccess)
          .where(inArray(employeeStoreAccess.employeeId, ids))
      : [];
    return rows.map(({ passwordHash: _omit, ...rest }) => ({
      ...rest,
      storeIds: access.filter((row) => row.employeeId === rest.id).map((row) => row.storeId),
    }));
  }

  async updateStatus(id: string, status: "active" | "disabled"): Promise<void> {
    await this.db.update(employees).set({ status, updatedAt: new Date() }).where(eq(employees.id, id));
  }

  async setPassword(id: string, newPassword: string): Promise<void> {
    const passwordHash = await hash(newPassword, ARGON2_OPTIONS);
    await this.db
      .update(employees)
      .set({ passwordHash, updatedAt: new Date() })
      .where(eq(employees.id, id));
  }

  /** Replaces the store access list atomically with stores of the employee's network. */
  async setStoreAccess(employeeId: string, storeIds: string[]): Promise<void> {
    const employee = await this.findById(employeeId);
    if (!employee) throw new NotFoundException("Employee not found");
    if (storeIds.length > 0) {
      if (!employee.tenantId) throw new NotFoundException("Employee has no network");
      const known = await this.db
        .select({ id: stores.id })
        .from(stores)
        .where(and(eq(stores.tenantId, employee.tenantId), inArray(stores.id, storeIds)));
      if (known.length !== storeIds.length) {
        throw new NotFoundException("Some stores do not exist in this network");
      }
    }
    await this.db.transaction(async (tx) => {
      await tx.delete(employeeStoreAccess).where(eq(employeeStoreAccess.employeeId, employeeId));
      if (storeIds.length > 0) {
        await tx
          .insert(employeeStoreAccess)
          .values(storeIds.map((storeId) => ({ employeeId, storeId })));
      }
    });
  }

  /** Assigned store ids; cashiers with an empty list cannot operate. */
  async storeAccess(employeeId: string): Promise<string[]> {
    const rows = await this.db
      .select({ storeId: employeeStoreAccess.storeId })
      .from(employeeStoreAccess)
      .where(eq(employeeStoreAccess.employeeId, employeeId));
    return rows.map((r) => r.storeId);
  }

  async storeTenantId(storeId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ tenantId: stores.tenantId })
      .from(stores)
      .where(eq(stores.id, storeId))
      .limit(1);
    return row?.tenantId ?? null;
  }

  private async insert(dto: CreateEmployeeDto, passwordHash: string): Promise<EmployeeRow> {
    try {
      const [row] = await this.db
        .insert(employees)
        .values({
          tenantId: dto.tenantId ?? null,
          login: dto.login.trim().toLowerCase(),
          passwordHash,
          fullName: dto.fullName,
          role: dto.role,
        })
        .returning();
      return row;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException("Login already exists");
      }
      throw error;
    }
  }
}
