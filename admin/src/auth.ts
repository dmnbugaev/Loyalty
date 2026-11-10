import { reactive } from "vue";
import { api, getToken, setToken } from "./api.js";

export interface CurrentUser {
  id: string;
  login: string;
  fullName: string;
  role: "super_admin" | "tenant_admin" | "manager" | "cashier";
  tenantId: string | null;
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
