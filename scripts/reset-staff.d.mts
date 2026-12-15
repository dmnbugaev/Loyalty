export interface StaffTenant {
  id: string;
  slug: string;
}

export interface StaffStore {
  id: string;
  tenantId: string;
  tenantSlug: string;
  name: string;
}

export interface StaffPlanRow {
  tenantId: string;
  tenantSlug: string;
  login: string;
  fullName: string;
  role: "tenant_admin" | "director" | "marketer" | "smm" | "cashier";
  storeIds: string[];
}

export function generatePassword(): string;
export function buildStaffPlan(tenants: StaffTenant[], stores: StaffStore[]): StaffPlanRow[];
