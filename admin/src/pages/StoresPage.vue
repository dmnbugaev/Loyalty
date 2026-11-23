<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import Drawer from "../components/ui/Drawer.vue";
import { api } from "../api.js";
import { auth } from "../auth.js";

interface Store {
  id: string;
  name: string;
  address: string;
  city: string;
  status: string;
  externalId: string | null;
}

const stores = ref<Store[]>([]);
const error = ref("");
const actionError = ref("");
const drawerOpen = ref(false);
const name = ref("");
const address = ref("");
const city = ref("");
const busy = ref(false);

async function load(): Promise<void> {
  try {
    stores.value = await api.get<Store[]>("/v1/stores?includeClosed=true");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

async function createStore(): Promise<void> {
  actionError.value = "";
  busy.value = true;
  try {
    await api.post("/v1/stores", { name: name.value, address: address.value, city: city.value });
    drawerOpen.value = false;
    name.value = "";
    address.value = "";
    city.value = "";
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка создания";
  } finally {
    busy.value = false;
  }
}

async function toggle(store: Store): Promise<void> {
  actionError.value = "";
  try {
    await api.patch(`/v1/stores/${store.id}`, {
      status: store.status === "active" ? "closed" : "active",
    });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка";
  }
}

const canManage = () => auth.user?.role === "super_admin" || auth.user?.role === "tenant_admin";
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Магазины</h1>
        <p>{{ stores.length }} торговых точек сети</p>
      </div>
      <div class="actions" v-if="canManage()">
        <button type="button" @click="drawerOpen = true">
          <AppIcon name="plus" :size="16" />
          Новая точка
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

    <div class="table-wrap" v-if="stores.length">
      <table class="list">
        <thead>
          <tr>
            <th>Город</th>
            <th>Название</th>
            <th>Адрес</th>
            <th>Статус</th>
            <th v-if="canManage()"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="store in stores" :key="store.id">
            <td><b>{{ store.city }}</b></td>
            <td style="display: flex; align-items: center; gap: 8px;">
              <AppIcon name="pin" :size="15" />
              {{ store.name }}
            </td>
            <td class="muted">{{ store.address }}</td>
            <td>
              <span class="chip" :class="store.status">
                {{ store.status === "active" ? "работает" : "закрыт" }}
              </span>
            </td>
            <td v-if="canManage()" style="text-align: right;">
              <button type="button" class="link" @click="toggle(store)">
                {{ store.status === "active" ? "Закрыть" : "Открыть" }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="pin" :size="20" /></span>
      Магазинов нет
    </div>

    <Drawer :open="drawerOpen" title="Новая торговая точка" @close="drawerOpen = false">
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
        <div v-if="actionError" class="error-note" role="alert">{{ actionError }}</div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="drawerOpen = false">Отмена</button>
        <button type="submit" form="store-form" :disabled="busy">{{ busy ? "Добавляем…" : "Добавить" }}</button>
      </template>
    </Drawer>
  </AppLayout>
</template>
