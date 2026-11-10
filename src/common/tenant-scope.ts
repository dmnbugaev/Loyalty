import { NotFoundException } from "@nestjs/common";
import type { AuthenticatedEmployee } from "../auth/decorators/current-employee.decorator.js";

/**
 * Tenant isolation for single resources: non-super employees see foreign
 * resources as nonexistent (404, not 403 — uuids must not be probeable).
 */
export function assertTenantAccess(
  employee: AuthenticatedEmployee,
  tenantId: string | null,
): void {
  if (employee.role === "super_admin") return;
  if (tenantId !== null && employee.tenantId === tenantId) return;
  throw new NotFoundException("Resource not found");
}

/**
 * Resolves the tenant a new resource belongs to. Super admins must name the
 * tenant explicitly; everyone else is locked to their own network, and any
 * client-supplied tenantId that disagrees is a 403.
 */
export function resolveCreationTenant(
  employee: AuthenticatedEmployee,
  requestedTenantId: string | null | undefined,
): string {
  if (employee.role === "super_admin") {
    if (!requestedTenantId) {
      throw new NotFoundException("tenantId is required");
    }
    return requestedTenantId;
  }
  if (
    requestedTenantId !== undefined &&
    requestedTenantId !== null &&
    requestedTenantId !== employee.tenantId
  ) {
    throw new NotFoundException("Resource not found");
  }
  return employee.tenantId as string;
}

/** The tenant filter for list endpoints: null = all tenants (super only). */
export function listTenantFilter(
  employee: AuthenticatedEmployee,
  requestedTenantId?: string | null,
): string | null {
  if (employee.role === "super_admin") {
    return requestedTenantId ?? null;
  }
  return employee.tenantId;
}
