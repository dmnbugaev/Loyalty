import { reactive } from "vue";
import { api, getToken, setToken } from "./api.js";

export type Role =
  | "super_admin"
  | "tenant_admin"
  | "director"
  | "marketer"
  | "smm"
  | "cashier";

export interface CurrentUser {
  id: string;
  login: string;
  fullName: string;
  role: Role;
  tenantId: string | null;
}

/** Full access inside the network: everything except the action history. */
export const FULL_ACCESS_ROLES: Role[] = [
  "super_admin",
  "tenant_admin",
  "director",
  "marketer",
];

/** Staff action history (audit log) — visible only to the top rank. */
export const HISTORY_ROLES: Role[] = ["super_admin", "tenant_admin", "director"];

/**
 * Cabinet roles: full access plus smm, who see overview, sales/stats,
 * aggregated RFM and manage promotions. Cashiers are not here — they live
 * in the РМК.
 */
export const OFFICE_ROLES: Role[] = [...FULL_ACCESS_ROLES, "smm"];
export const RMK_ROLES: Role[] = [...FULL_ACCESS_ROLES, "cashier"];

/** Home route for a role: cashiers land in the РМК, everyone else in the cabinet. */
export function homePathFor(role: Role): string {
  return role === "cashier" ? "/rmk" : "/";
}

export const auth = reactive({
  user: null as CurrentUser | null,
  ready: false,
});

export async function initAuth(): Promise<void> {
  if (!getToken()) {
    auth.ready = true;
    return;
  }
  try {
    auth.user = await api.get<CurrentUser>("/v1/auth/me");
  } catch {
    auth.user = null;
  } finally {
    auth.ready = true;
  }
}

export async function login(loginName: string, password: string): Promise<void> {
  const result = await api.post<{ accessToken: string; employee: CurrentUser }>(
    "/v1/auth/login",
    { login: loginName, password },
  );
  setToken(result.accessToken);
  auth.user = result.employee;
}

export function logout(): void {
  setToken(null);
  auth.user = null;
}
