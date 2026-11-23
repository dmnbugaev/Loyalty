<script setup lang="ts">
import { useRouter } from "vue-router";
import { auth, logout } from "../auth.js";

const router = useRouter();

const links = [
  { to: "/", label: "Обзор" },
  { to: "/ops", label: "Операции" },
  { to: "/members", label: "Покупатели" },
  { to: "/identity-requests", label: "Привязки Telegram" },
  { to: "/imports", label: "Импорт данных" },
  { to: "/integrations", label: "Интеграции" },
  { to: "/promotions", label: "Акции" },
  { to: "/rules", label: "Правила" },
  { to: "/stores", label: "Магазины" },
  { to: "/employees", label: "Сотрудники" },
  { to: "/analytics", label: "Аналитика" },
  { to: "/audit", label: "Журнал действий" },
];

const roleLabel: Record<string, string> = {
  super_admin: "Суперадминистратор",
  tenant_admin: "Администратор сети",
  manager: "Менеджер",
  cashier: "Кассир",
};

function exit(): void {
  logout();
  void router.push("/login");
}
</script>

<template>
  <div class="shell">
    <aside class="side">
      <div class="brand">Ло́я<span>·</span>ProHook &amp; Бункер</div>
      <nav>
        <router-link v-for="link in links" :key="link.to" :to="link.to">
          {{ link.label }}
        </router-link>
      </nav>
      <div class="who" v-if="auth.user">
        <b>{{ auth.user.fullName }}</b>
        {{ roleLabel[auth.user.role] ?? auth.user.role }}
        <p style="margin: 8px 0 0">
          <button class="link" type="button" @click="exit">Выйти</button>
        </p>
      </div>
    </aside>
    <main class="main">
      <slot />
    </main>
  </div>
</template>
