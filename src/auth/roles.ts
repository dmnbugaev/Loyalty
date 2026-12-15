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

export const FULL_ACCESS_ROLES = ["super_admin", "tenant_admin", "director"] as const;
export const MARKETING_ROLES = ["marketer", "smm"] as const;
export const OFFICE_ROLES = [...FULL_ACCESS_ROLES, ...MARKETING_ROLES] as const;
export const RMK_ROLES = ["super_admin", "tenant_admin", "director", "cashier"] as const;
