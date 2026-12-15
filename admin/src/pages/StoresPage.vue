<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import Drawer from '../components/ui/Drawer.vue';
import { api } from '../api.js';
import { auth, FULL_ACCESS_ROLES } from '../auth.js';

interface Store {
  id: string;
  name: string;
  address: string;
  city: string;
  status: string;
  externalId: string | null;
}

const stores = ref<Store[]>([]);
const search = ref('');
const error = ref('');
const actionError = ref('');

const createOpen = ref(false);
const name = ref('');
const address = ref('');
const city = ref('');
const busy = ref(false);

const editOpen = ref(false);
const editing = ref<Store | null>(null);
const editName = ref('');
const editAddress = ref('');
const editCity = ref('');
const editBusy = ref(false);

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return stores.value;
  return stores.value.filter((store) =>
    [store.name, store.city, store.address, store.id]
      .join(' ')
      .toLowerCase()
      .includes(q),
  );
});

async function load(): Promise<void> {
  try {
    stores.value = await api.get<Store[]>('/v1/stores?includeClosed=true');
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  }
}

onMounted(load);

async function createStore(): Promise<void> {
  actionError.value = '';
  busy.value = true;
  try {
    await api.post('/v1/stores', {
      name: name.value,
      address: address.value,
      city: city.value,
    });
    createOpen.value = false;
    name.value = '';
    address.value = '';
    city.value = '';
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка создания';
  } finally {
    busy.value = false;
  }
}

function openEdit(store: Store): void {
  actionError.value = '';
  editing.value = store;
  editName.value = store.name;
  editAddress.value = store.address;
  editCity.value = store.city ?? '';
  editOpen.value = true;
}

async function saveEdit(): Promise<void> {
  if (!editing.value) return;
  editBusy.value = true;
  actionError.value = '';
  try {
    await api.patch(`/v1/stores/${editing.value.id}`, {
      name: editName.value,
      address: editAddress.value,
      city: editCity.value,
    });
    editOpen.value = false;
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка сохранения';
  } finally {
    editBusy.value = false;
  }
}

async function toggle(store: Store): Promise<void> {
  actionError.value = '';
  try {
    await api.patch(`/v1/stores/${store.id}`, {
      status: store.status === 'active' ? 'closed' : 'active',
    });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка';
  }
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

const canManage = () =>
  auth.user !== null && FULL_ACCESS_ROLES.includes(auth.user.role);
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Точки продаж</h1>
        <p>
          {{ stores.length }} торговых точек
          <span class="muted"
            >· удаление недоступно: проводки ссылаются на точку, закрывайте
            вместо удаления</span
          >
        </p>
      </div>
      <div class="actions" v-if="canManage()">
        <button type="button" @click="createOpen = true">
          <AppIcon name="plus" :size="16" />
          Новая точка
        </button>
      </div>
    </div>

    <div class="toolbar">
      <span class="search-wrap">
        <AppIcon name="search" :size="16" />
        <input
          v-model="search"
          placeholder="Найти точку продаж"
          aria-label="Поиск точки продаж"
        />
      </span>
      <span class="grow" />
      <span class="muted count-note"
        >{{ filtered.length }} из {{ stores.length }}</span
      >
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>
    <div v-if="actionError" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ actionError }}
    </div>

    <div class="table-wrap" v-if="filtered.length">
      <table class="list">
        <thead>
          <tr>
            <th class="status-col">Статус</th>
            <th>ID точки</th>
            <th>Наименование</th>
            <th>Город</th>
            <th>Адрес</th>
            <th class="integ-col">Интеграция</th>
            <th v-if="canManage()" class="actions-head">Действия</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="store in filtered" :key="store.id">
            <td class="status-col">
              <span class="chip" :class="store.status">
                {{ store.status === 'active' ? 'работает' : 'закрыт' }}
              </span>
            </td>
            <td class="mono muted" :title="store.id">
              {{ shortId(store.id) }}…
            </td>
            <td>
              <span class="cell-name">
                <AppIcon name="pin" :size="15" />
                {{ store.name }}
              </span>
            </td>
            <td>
              <b>{{ store.city }}</b>
            </td>
            <td class="muted">{{ store.address }}</td>
            <td class="integ-col">
              <span v-if="store.externalId" class="chip active">МойСклад</span>
              <span v-else class="muted">—</span>
            </td>
            <td v-if="canManage()" class="actions-cell">
              <div class="row-actions row-actions--table">
                <button
                  type="button"
                  class="ghost row-btn"
                  @click="openEdit(store)"
                >
                  Изменить
                </button>
                <button
                  type="button"
                  class="ghost row-btn"
                  :class="{ danger: store.status === 'active' }"
                  @click="toggle(store)"
                >
                  {{ store.status === 'active' ? 'Закрыть' : 'Открыть' }}
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="pin" :size="20" /></span>
      <template v-if="search">Ничего не найдено — уточните запрос</template>
      <template v-else>Магазинов нет</template>
    </div>

    <Drawer
      :open="createOpen"
      title="Новая торговая точка"
      @close="createOpen = false"
    >
      <form id="store-form" @submit.prevent="createStore">
        <div class="grid-2">
          <div class="field">
            <label for="s-city">Город</label>
            <input id="s-city" v-model="city" required />
          </div>
          <div class="field">
            <label for="s-name">Название</label>
            <input id="s-name" v-model="name" required />
          </div>
        </div>
        <div class="field">
          <label for="s-address">Адрес</label>
          <input id="s-address" v-model="address" required />
        </div>
        <div v-if="actionError" class="error-note" role="alert">
          {{ actionError }}
        </div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="createOpen = false">
          Отмена
        </button>
        <button type="submit" form="store-form" :disabled="busy">
          {{ busy ? 'Добавляем…' : 'Добавить' }}
        </button>
      </template>
    </Drawer>

    <Drawer
      :open="editOpen"
      :title="`Точка «${editing?.name ?? ''}»`"
      subtitle="изменение данных точки продаж"
      @close="editOpen = false"
    >
      <form id="store-edit-form" @submit.prevent="saveEdit">
        <div class="grid-2">
          <div class="field">
            <label for="e-city">Город</label>
            <input id="e-city" v-model="editCity" required />
          </div>
          <div class="field">
            <label for="e-name">Название</label>
            <input id="e-name" v-model="editName" required />
          </div>
        </div>
        <div class="field">
          <label for="e-address">Адрес</label>
          <input id="e-address" v-model="editAddress" required />
        </div>
        <div v-if="actionError" class="error-note" role="alert">
          {{ actionError }}
        </div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="editOpen = false">
          Отмена
        </button>
        <button type="submit" form="store-edit-form" :disabled="editBusy">
          {{ editBusy ? 'Сохраняем…' : 'Сохранить' }}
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

/* search with a fixed icon */
.search-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.search-wrap input {
  width: 280px;
  height: 44px;
  padding-left: 38px;
}
.search-wrap svg {
  position: absolute;
  left: 13px;
  top: 50%;
  translate: 0 -50%;
  color: var(--ink-faint);
  pointer-events: none;
}
.count-note {
  font-size: 13px;
}

/* name cell: flex on an inner span keeps row separators straight */
.cell-name {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 500;
}
.cell-name svg {
  flex: 0 0 auto;
  color: var(--ink-soft);
}

/* uniform columns and chips */
.status-col,
.integ-col {
  width: 1%;
  white-space: nowrap;
}
table.list .chip {
  min-width: 96px;
  min-height: 24px;
  justify-content: center;
}

/* row actions: same-size buttons, right aligned */
.actions-head {
  text-align: right;
  width: 1%;
  white-space: nowrap;
}
.actions-cell {
  text-align: right;
  white-space: nowrap;
}
.row-actions--table {
  flex-wrap: nowrap;
  justify-content: flex-end;
  gap: 8px;
}
.row-btn {
  min-height: 36px;
  padding: 6px 14px;
  font-size: 13px;
}
.row-btn.danger:hover {
  background: var(--danger-soft);
}

@media (max-width: 639px) {
  .search-wrap,
  .search-wrap input {
    width: 100%;
  }
}
</style>
