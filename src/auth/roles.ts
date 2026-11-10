/** Employee roles, mirroring the employees.role CHECK constraint. */
export const EMPLOYEE_ROLES = [
  "super_admin",
  "tenant_admin",
  "manager",
  "cashier",
] as const;

export type EmployeeRole = (typeof EMPLOYEE_ROLES)[number];
