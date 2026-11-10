<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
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
      <h1>Магазины</h1>
      <p>{{ stores.length }} точек</p>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>
    <div v-if="actionError" class="error-note">{{ actionError }}</div>

    <table class="list" v-if="stores.length" style="margin-bottom: 28px;">
      <thead>
        <tr><th>Город</th><th>Название</th><th>Адрес</th><th>Статус</th><th></th></tr>
      </thead>
      <tbody>
        <tr v-for="store in stores" :key="store.id">
          <td>{{ store.city }}</td>
          <td><b>{{ store.name }}</b></td>
          <td class="muted">{{ store.address }}</td>
          <td><span class="chip" :class="store.status">{{ store.status === "active" ? "работает" : "закрыт" }}</span></td>
          <td>
            <button v-if="canManage()" type="button" class="link" @click="toggle(store)">
              {{ store.status === "active" ? "Закрыть" : "Открыть" }}
            </button>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty panel" style="margin-bottom: 28px;">Магазинов нет.</div>

    <form v-if="canManage()" class="panel" style="max-width: 560px;" @submit.prevent="createStore">
      <h2 style="margin-bottom: 12px;">Новая торговая точка</h2>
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
      <button type="submit" :disabled="busy">Добавить</button>
    </form>
  </AppLayout>
</template>
