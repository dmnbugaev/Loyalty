<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";
import { auth } from "../auth.js";

interface Employee {
  id: string;
  login: string;
  fullName: string;
  role: string;
  status: string;
}

const employees = ref<Employee[]>([]);
const error = ref("");
const actionError = ref("");

const login = ref("");
const fullName = ref("");
const password = ref("");
const role = ref("cashier");
const busy = ref(false);

const roleLabel: Record<string, string> = {
  super_admin: "суперадминистратор",
  tenant_admin: "администратор сети",
  manager: "менеджер",
  cashier: "кассир",
};

async function load(): Promise<void> {
  try {
    employees.value = await api.get<Employee[]>("/v1/employees");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

const canCreate = () => auth.user?.role === "super_admin" || auth.user?.role === "tenant_admin";

async function createEmployee(): Promise<void> {
  actionError.value = "";
  busy.value = true;
  try {
    await api.post("/v1/employees", {
      login: login.value,
      fullName: fullName.value,
      password: password.value,
      role: auth.user?.role === "super_admin" ? role.value : role.value,
    });
    login.value = "";
    fullName.value = "";
    password.value = "";
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка создания";
  } finally {
    busy.value = false;
  }
}

async function toggle(employee: Employee): Promise<void> {
  actionError.value = "";
  try {
    await api.patch(`/v1/employees/${employee.id}/status`, {
      status: employee.status === "active" ? "disabled" : "active",
    });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка";
  }
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Сотрудники</h1>
      <p>{{ employees.length }} учётных записей</p>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>
    <div v-if="actionError" class="error-note">{{ actionError }}</div>

    <table class="list" v-if="employees.length" style="margin-bottom: 28px;">
      <thead>
        <tr><th>ФИО</th><th>Логин</th><th>Роль</th><th>Статус</th><th></th></tr>
      </thead>
      <tbody>
        <tr v-for="employee in employees" :key="employee.id">
          <td><b>{{ employee.fullName }}</b></td>
          <td class="mono">{{ employee.login }}</td>
          <td>{{ roleLabel[employee.role] ?? employee.role }}</td>
          <td><span class="chip" :class="employee.status">{{ employee.status === "active" ? "работает" : "отключён" }}</span></td>
          <td>
            <button v-if="canCreate() && employee.id !== auth.user?.id" type="button" class="link" @click="toggle(employee)">
              {{ employee.status === "active" ? "Отключить" : "Включить" }}
            </button>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty panel" style="margin-bottom: 28px;">Сотрудников нет.</div>

    <form v-if="canCreate()" class="panel" style="max-width: 560px;" @submit.prevent="createEmployee">
      <h2 style="margin-bottom: 12px;">Новый сотрудник</h2>
      <div class="grid-2">
        <div class="field">
          <label for="e-name">ФИО</label>
          <input id="e-name" v-model="fullName" required />
        </div>
        <div class="field">
          <label for="e-login">Логин</label>
          <input id="e-login" v-model="login" required />
        </div>
      </div>
      <div class="grid-2">
        <div class="field">
          <label for="e-password">Пароль (мин. 8 символов)</label>
          <input id="e-password" v-model="password" type="password" minlength="8" required />
        </div>
        <div class="field">
          <label for="e-role">Роль</label>
          <select id="e-role" v-model="role">
            <option value="cashier">Кассир</option>
            <option value="manager">Менеджер</option>
            <option v-if="auth.user?.role === 'super_admin'" value="tenant_admin">Администратор сети</option>
          </select>
        </div>
      </div>
      <button type="submit" :disabled="busy">Создать</button>
    </form>
  </AppLayout>
</template>
