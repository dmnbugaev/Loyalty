/** Employee roles, mirroring the employees.role CHECK constraint. */
export const EMPLOYEE_ROLES = [
  "super_admin",
  "tenant_admin",
  "director",
  "marketer",
  "smm",
  "cashier",
] as const;

export type EmployeeRole = (typeof EMPLOYEE_ROLES)[number];

/**
 * Roles with panel-wide access: everything except the staff action history.
 * The marketer needs day-to-day operations (clients, adjustments, exports),
 * so every non-history route opens to this set.
 */
export const FULL_ACCESS_ROLES = [
  "super_admin",
  "tenant_admin",
  "director",
  "marketer",
] as const;

/** Staff action history (audit log) — visible only to the top rank. */
export const HISTORY_ROLES = ["super_admin", "tenant_admin", "director"] as const;

export const MARKETING_ROLES = ["smm"] as const;
export const OFFICE_ROLES = [...FULL_ACCESS_ROLES, ...MARKETING_ROLES] as const;
export const RMK_ROLES = [...FULL_ACCESS_ROLES, "cashier"] as const;
