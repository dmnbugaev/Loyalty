import { createRouter, createWebHistory } from "vue-router";
import { auth } from "./auth.js";

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: "/login", component: () => import("./pages/LoginPage.vue"), meta: { public: true } },
    { path: "/", component: () => import("./pages/DashboardPage.vue") },
    { path: "/members", component: () => import("./pages/MembersPage.vue") },
    { path: "/members/:id", component: () => import("./pages/MemberCardPage.vue"), props: true },
    { path: "/ops", component: () => import("./pages/OpsPage.vue") },
    { path: "/promotions", component: () => import("./pages/PromotionsPage.vue") },
    { path: "/rules", component: () => import("./pages/RulesPage.vue") },
    { path: "/stores", component: () => import("./pages/StoresPage.vue") },
    { path: "/employees", component: () => import("./pages/EmployeesPage.vue") },
    { path: "/identity-requests", component: () => import("./pages/IdentityRequestsPage.vue") },
    { path: "/imports", component: () => import("./pages/ImportsPage.vue") },
    { path: "/integrations", component: () => import("./pages/IntegrationsPage.vue") },
    { path: "/analytics", component: () => import("./pages/AnalyticsPage.vue") },
    { path: "/audit", component: () => import("./pages/AuditPage.vue") },
    { path: "/:pathMatch(.*)*", redirect: "/" },
  ],
});

router.beforeEach((to) => {
  if (to.meta.public) return true;
  if (!auth.user) {
    return { path: "/login", query: { back: to.fullPath } };
  }
  return true;
});
