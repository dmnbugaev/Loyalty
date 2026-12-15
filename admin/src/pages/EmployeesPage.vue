<script setup lang="ts">
import { onMounted, ref } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import Drawer from '../components/ui/Drawer.vue';
import { api } from '../api.js';
import { auth, FULL_ACCESS_ROLES } from '../auth.js';

interface Employee {
  id: string;
  login: string;
  fullName: string;
  role: string;
  status: string;
  storeIds?: string[];
}

interface Store {
  id: string;
  name: string;
  city: string;
  status: string;
}

const employees = ref<Employee[]>([]);
const stores = ref<Store[]>([]);
const error = ref('');
const actionError = ref('');
const drawerOpen = ref(false);

const login = ref('');
const fullName = ref('');
const password = ref('');
const role = ref('cashier');
const busy = ref(false);

const roleLabel: Record<string, string> = {
  super_admin: 'суперадминистратор',
  tenant_admin: 'администратор сети',
  director: 'директор',
  marketer: 'маркетолог',
  smm: 'SMM-специалист',
  cashier: 'кассир',
};

async function load(): Promise<void> {
  try {
    employees.value = await api.get<Employee[]>('/v1/employees');
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  }
}

async function loadStores(): Promise<void> {
  if (!canCreate()) return;
  try {
    stores.value = (await api.get<Store[]>('/v1/stores')).filter(
      (store) => store.status === 'active',
    );
  } catch {
    stores.value = [];
  }
}

onMounted(() => {
  void load();
  void loadStores();
});

const canCreate = () =>
  auth.user !== null && FULL_ACCESS_ROLES.includes(auth.user.role);

async function createEmployee(): Promise<void> {
  actionError.value = '';
  busy.value = true;
  try {
    await api.post('/v1/employees', {
      login: login.value,
      fullName: fullName.value,
      password: password.value,
      role: role.value,
    });
    drawerOpen.value = false;
    login.value = '';
    fullName.value = '';
    password.value = '';
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка создания';
  } finally {
    busy.value = false;
  }
}

async function toggle(employee: Employee): Promise<void> {
  actionError.value = '';
  try {
    await api.patch(`/v1/employees/${employee.id}/status`, {
      status: employee.status === 'active' ? 'disabled' : 'active',
    });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка';
  }
}

/* --- cashier store assignment --- */

const storesDrawerOpen = ref(false);
const storesEmployee = ref<Employee | null>(null);
const selectedStoreIds = ref<string[]>([]);
const storesBusy = ref(false);

function openStores(employee: Employee): void {
  actionError.value = '';
  storesEmployee.value = employee;
  selectedStoreIds.value = [...(employee.storeIds ?? [])];
  storesDrawerOpen.value = true;
}

async function saveStores(): Promise<void> {
  if (!storesEmployee.value) return;
  actionError.value = '';
  storesBusy.value = true;
  try {
    await api.patch(`/v1/employees/${storesEmployee.value.id}/stores`, {
      storeIds: selectedStoreIds.value,
    });
    storesDrawerOpen.value = false;
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка сохранения';
  } finally {
    storesBusy.value = false;
  }
}

function storeNames(employee: Employee): string {
  if (!employee.storeIds?.length) return 'магазины не назначены — операции запрещены';
  return employee.storeIds
    .map((id) => stores.value.find((store) => store.id === id)?.name ?? '—')
    .join(', ');
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Сотрудники</h1>
        <p>{{ employees.length }} учётных записей</p>
      </div>
      <div class="actions" v-if="canCreate()">
        <button type="button" @click="drawerOpen = true">
          <AppIcon name="plus" :size="16" />
          Новый сотрудник
        </button>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>
    <div v-if="actionError" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ actionError }}
    </div>

    <div class="table-wrap" v-if="employees.length">
      <table class="list">
        <thead>
          <tr>
            <th>ФИО</th>
            <th>Логин</th>
            <th>Роль</th>
            <th class="status-col">Статус</th>
            <th v-if="canCreate()" class="actions-head">Действия</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="employee in employees" :key="employee.id">
            <td>
              <span class="cell-name">
                <span class="avatar emp-avatar" aria-hidden="true">
                  {{
                    employee.fullName
                      .split(/\s+/)
                      .slice(0, 2)
                      .map((p) => p[0]?.toUpperCase() ?? '')
                      .join('') || '?'
                  }}
                </span>
                <b>{{ employee.fullName }}</b>
              </span>
            </td>
            <td class="mono">{{ employee.login }}</td>
            <td>
              {{ roleLabel[employee.role] ?? employee.role }}
              <div
                v-if="employee.role === 'cashier'"
                class="faint"
                style="font-size: 11.5px"
              >
                {{ storeNames(employee) }}
              </div>
            </td>
            <td class="status-col">
              <span class="chip" :class="employee.status">
                {{ employee.status === 'active' ? 'работает' : 'отключён' }}
              </span>
            </td>
            <td v-if="canCreate()" class="actions-cell">
              <div class="row-actions" style="flex-wrap: nowrap; justify-content: flex-end">
                <button
                  v-if="employee.role === 'cashier'"
                  type="button"
                  class="ghost row-btn"
                  @click="openStores(employee)"
                >
                  Магазины
                </button>
                <button
                  v-if="employee.id !== auth.user?.id"
                  type="button"
                  class="ghost row-btn"
                  @click="toggle(employee)"
                >
                  {{ employee.status === 'active' ? 'Отключить' : 'Включить' }}
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="briefcase" :size="20" /></span>
      Сотрудников нет
    </div>

    <Drawer
      :open="drawerOpen"
      title="Новый сотрудник"
      subtitle="логин и пароль для входа в панель"
      @close="drawerOpen = false"
    >
      <form id="employee-form" @submit.prevent="createEmployee">
        <div class="grid-2">
          <div class="field">
            <label for="e-name">ФИО</label>
            <input id="e-name" v-model="fullName" required />
          </div>
          <div class="field">
            <label for="e-login">Логин</label>
            <input id="e-login" v-model="login" required class="mono" />
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="e-password">Пароль (мин. 8 символов)</label>
            <input
              id="e-password"
              v-model="password"
              type="password"
              minlength="8"
              required
            />
          </div>
          <div class="field">
            <label for="e-role">Роль</label>
            <select id="e-role" v-model="role">
              <option value="cashier">Кассир</option>
              <option value="marketer">Маркетолог</option>
              <option value="smm">SMM-специалист</option>
              <option value="director">Директор</option>
              <option value="tenant_admin">
                Администратор сети
              </option>
            </select>
          </div>
        </div>
        <div v-if="actionError" class="error-note" role="alert">
          {{ actionError }}
        </div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="drawerOpen = false">
          Отмена
        </button>
        <button type="submit" form="employee-form" :disabled="busy">
          {{ busy ? 'Создаём…' : 'Создать' }}
        </button>
      </template>
    </Drawer>

    <Drawer
      :open="storesDrawerOpen"
      title="Магазины кассира"
      :subtitle="storesEmployee?.fullName ?? ''"
      @close="storesDrawerOpen = false"
    >
      <form id="stores-form" @submit.prevent="saveStores">
        <div class="field">
          <label>Где кассир пробивает чеки (пусто — операции запрещены)</label>
          <div
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              max-height: 260px;
              overflow: auto;
              border: 1px solid var(--border);
              border-radius: var(--radius-md);
              padding: 10px 12px;
            "
          >
            <label v-for="store in stores" :key="store.id" class="check">
              <input
                type="checkbox"
                :value="store.id"
                v-model="selectedStoreIds"
              />
              {{ store.city }}, {{ store.name }}
            </label>
            <span v-if="!stores.length" class="faint">
              активных магазинов нет
            </span>
          </div>
        </div>
        <div v-if="actionError" class="error-note" role="alert">
          {{ actionError }}
        </div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="storesDrawerOpen = false">
          Отмена
        </button>
        <button type="submit" form="stores-form" :disabled="storesBusy">
          {{ storesBusy ? 'Сохраняем…' : 'Сохранить' }}
        </button>
      </template>
    </Drawer>
  </AppLayout>
</template>

<style scoped>
/* primary controls — 44px hit area */
.page-head .actions button {
  min-height: 44px;
}

/* employee cell: avatar + name on a strict grid line */
.cell-name {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.emp-avatar {
  width: 32px;
  height: 32px;
  font-size: 11px;
  flex: 0 0 auto;
}

/* uniform status chips */
.status-col {
  width: 1%;
  white-space: nowrap;
}
table.list .chip {
  min-width: 104px;
  min-height: 24px;
  justify-content: center;
}

/* row actions: same-size button, right aligned */
.actions-head {
  text-align: right;
  width: 1%;
  white-space: nowrap;
}
.actions-cell {
  text-align: right;
  white-space: nowrap;
}
.row-btn {
  min-height: 36px;
  padding: 6px 14px;
  font-size: 13px;
}
</style>
