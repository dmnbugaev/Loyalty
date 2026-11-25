import { createRouter, createWebHistory } from "vue-router";
import { auth } from "./auth.js";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/login", component: () => import("./pages/LoginPage.vue"), meta: { public: true } },
    // Cashier workstation (Teyca РМК): own login screen, own chrome.
    { path: "/rmk/login", component: () => import("./pages/rmk/RmkLoginPage.vue"), meta: { public: true, rmk: true } },
    { path: "/rmk", component: () => import("./pages/rmk/RmkPage.vue"), meta: { rmk: true } },
    { path: "/ops", redirect: "/rmk" },
    { path: "/", component: () => import("./pages/DashboardPage.vue") },
    { path: "/members", component: () => import("./pages/MembersPage.vue") },
    { path: "/members/:id", component: () => import("./pages/MemberCardPage.vue"), props: true },
    { path: "/promotions", component: () => import("./pages/PromotionsPage.vue") },
    { path: "/rules", component: () => import("./pages/RulesPage.vue") },
    { path: "/stores", component: () => import("./pages/StoresPage.vue") },
    { path: "/employees", component: () => import("./pages/EmployeesPage.vue") },
    { path: "/identity-requests", component: () => import("./pages/IdentityRequestsPage.vue") },
    { path: "/imports", component: () => import("./pages/ImportsPage.vue") },
    { path: "/integrations", component: () => import("./pages/IntegrationsPage.vue") },
    { path: "/analytics", component: () => import("./pages/AnalyticsPage.vue") },
    { path: "/stats", component: () => import("./pages/StatsPage.vue") },
    { path: "/operations", component: () => import("./pages/OperationsPage.vue") },
    { path: "/rfm", component: () => import("./pages/RfmPage.vue") },
    { path: "/audit", component: () => import("./pages/AuditPage.vue") },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});

router.beforeEach((to) => {
  if (to.meta.public) {
    // Already signed in — straight to the workstation/panel.
    if (auth.user && to.path === "/rmk/login") return { path: "/rmk" };
    if (auth.user && to.path === "/login") return { path: "/" };
    return true;
  }
  if (!auth.user) {
    if (to.meta.rmk) return { path: "/rmk/login", query: { back: to.fullPath } };
    return { path: "/login", query: { back: to.fullPath } };
  }
  // Cashiers live in the РМК — the cabinet redirects them there.
  if (auth.user.role === "cashier" && !to.meta.rmk) return { path: "/rmk" };
  return true;
});
