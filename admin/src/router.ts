import { createRouter, createWebHistory } from "vue-router";
import {
  auth,
  FULL_ACCESS_ROLES,
  HISTORY_ROLES,
  homePathFor,
  OFFICE_ROLES,
  RMK_ROLES,
} from "./auth.js";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/login", component: () => import("./pages/LoginPage.vue"), meta: { public: true } },
    // Cashier workstation (Teyca РМК): own login screen, own chrome.
    { path: "/rmk/login", component: () => import("./pages/rmk/RmkLoginPage.vue"), meta: { public: true, rmk: true } },
    { path: "/rmk", component: () => import("./pages/rmk/RmkPage.vue"), meta: { rmk: true, roles: RMK_ROLES } },
    { path: "/ops", redirect: "/rmk" },
    { path: "/", component: () => import("./pages/DashboardPage.vue"), meta: { roles: OFFICE_ROLES } },
    { path: "/members", component: () => import("./pages/MembersPage.vue"), meta: { roles: FULL_ACCESS_ROLES } },
    { path: "/members/:id", component: () => import("./pages/MemberCardPage.vue"), props: true, meta: { roles: FULL_ACCESS_ROLES } },
    { path: "/promotions", component: () => import("./pages/PromotionsPage.vue"), meta: { roles: OFFICE_ROLES } },
    { path: "/rules", component: () => import("./pages/RulesPage.vue"), meta: { roles: FULL_ACCESS_ROLES } },
    { path: "/stores", component: () => import("./pages/StoresPage.vue"), meta: { roles: OFFICE_ROLES } },
    { path: "/employees", component: () => import("./pages/EmployeesPage.vue"), meta: { roles: FULL_ACCESS_ROLES } },
    { path: "/imports", component: () => import("./pages/ImportsPage.vue"), meta: { roles: FULL_ACCESS_ROLES } },
    { path: "/integrations", component: () => import("./pages/IntegrationsPage.vue"), meta: { roles: FULL_ACCESS_ROLES } },
    { path: "/analytics", component: () => import("./pages/AnalyticsPage.vue"), meta: { roles: OFFICE_ROLES } },
    { path: "/stats", component: () => import("./pages/StatsPage.vue"), meta: { roles: OFFICE_ROLES } },
    { path: "/operations", component: () => import("./pages/OperationsPage.vue"), meta: { roles: FULL_ACCESS_ROLES } },
    { path: "/rfm", component: () => import("./pages/RfmPage.vue"), meta: { roles: OFFICE_ROLES } },
    { path: "/audit", component: () => import("./pages/AuditPage.vue"), meta: { roles: HISTORY_ROLES } },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});

router.beforeEach((to) => {
  if (to.meta.public) {
    // Already signed in — straight to the workstation/panel.
    if (auth.user && to.path === "/rmk/login") return { path: "/rmk" };
    if (auth.user && to.path === "/login") return { path: homePathFor(auth.user.role) };
    return true;
  }
  if (!auth.user) {
    if (to.meta.rmk) return { path: "/rmk/login", query: { back: to.fullPath } };
    return { path: "/login", query: { back: to.fullPath } };
  }
  // Cashiers live in the РМК — the cabinet redirects them there.
  if (auth.user.role === "cashier" && !to.meta.rmk) return { path: "/rmk" };
  // Role metadata: a route outside the role's scope falls back to its home.
  const allowed = to.meta.roles as string[] | undefined;
  if (allowed && !allowed.includes(auth.user.role)) {
    return { path: homePathFor(auth.user.role) };
  }
  return true;
});
