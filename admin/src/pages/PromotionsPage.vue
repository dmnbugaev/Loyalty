<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";

interface Promotion {
  id: string;
  title: string;
  description: string | null;
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  priority: number;
  version: number;
  createdAt: string;
}

interface SlotsReport {
  max: number;
  used: number;
  byTenant: { tenantId: string; tenantName: string; active: number; scheduled: number }[];
}

interface Store { id: string; name: string; city: string }

const statusLabel: Record<string, string> = {
  draft: "черновик",
  scheduled: "запланирована",
  active: "активна",
  suspended: "приостановлена",
  finished: "завершена",
  archived: "в архиве",
};

const promotions = ref<Promotion[]>([]);
const slots = ref<SlotsReport | null>(null);
const stores = ref<Store[]>([]);
const filterStatus = ref("");
const error = ref("");
const actionError = ref("");
const showForm = ref(false);

const title = ref("");
const percent = ref("10");
const startsAt = ref("");
const endsAt = ref("");
const selectedStores = ref<string[]>([]);
const busy = ref(false);

async function load(): Promise<void> {
  try {
    const params = filterStatus.value ? `?status=${filterStatus.value}` : "";
    [promotions.value, slots.value] = await Promise.all([
      api.get<Promotion[]>(`/v1/promotions${params}`),
      api.get<SlotsReport>("/v1/promotions/slots"),
    ]);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(async () => {
  await load();
  try {
    stores.value = await api.get<Store[]>("/v1/stores?includeClosed=true");
  } catch {
    // Stores list is only needed for the create form.
  }
});

async function createPromotion(): Promise<void> {
  actionError.value = "";
  busy.value = true;
  try {
    await api.post("/v1/promotions", {
      title: title.value,
      ...(startsAt.value ? { startsAt: new Date(startsAt.value).toISOString() } : {}),
      ...(endsAt.value ? { endsAt: new Date(endsAt.value).toISOString() } : {}),
      storeIds: selectedStores.value,
      rules: [{ ruleType: "accrual_percent", parameters: { percent: Number(percent.value) } }],
    });
    showForm.value = false;
    title.value = "";
    startsAt.value = "";
    endsAt.value = "";
    selectedStores.value = [];
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка создания";
  } finally {
    busy.value = false;
  }
}

async function setStatus(id: string, status: string): Promise<void> {
  actionError.value = "";
  try {
    await api.patch(`/v1/promotions/${id}/status`, { status });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка";
  }
}

async function clone(id: string): Promise<void> {
  actionError.value = "";
  try {
    await api.post(`/v1/promotions/${id}/clone`);
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка копирования";
  }
}

function fmtDate(value: string | null): string {
  return value ? new Date(value).toLocaleDateString("ru-RU") : "—";
}

const filtered = computed(() =>
  filterStatus.value ? promotions.value.filter((p) => p.status === filterStatus.value) : promotions.value,
);
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Акции</h1>
      <div v-if="slots" class="row-actions">
        <span class="muted">слоты: {{ slots.used }} из {{ slots.max }}</span>
        <div class="slots">
          <i v-for="i in slots.max" :key="i" :class="{ used: i <= slots.used }" />
        </div>
        <button type="button" @click="showForm = !showForm">
          {{ showForm ? "Отмена" : "Новая акция" }}
        </button>
      </div>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>
    <div v-if="actionError" class="error-note">{{ actionError }}</div>

    <form v-if="showForm" class="panel" style="margin-bottom: 20px;" @submit.prevent="createPromotion">
      <h2 style="margin-bottom: 12px;">Новая акция</h2>
      <div class="field">
        <label for="p-title">Название</label>
        <input id="p-title" v-model="title" placeholder="Например: Двойные баллы на выходных" required />
      </div>
      <div class="grid-2">
        <div class="field">
          <label for="p-percent">Процент начисления</label>
          <input id="p-percent" v-model="percent" inputmode="numeric" required />
        </div>
        <div class="field" style="grid-column: span 1;" />
        <div class="field">
          <label for="p-start">Начало</label>
          <input id="p-start" v-model="startsAt" type="datetime-local" />
        </div>
        <div class="field">
          <label for="p-end">Окончание</label>
          <input id="p-end" v-model="endsAt" type="datetime-local" />
        </div>
      </div>
      <div class="field">
        <label>Магазины (пусто — все магазины сети)</label>
        <div class="row-actions" style="max-height: 120px; overflow: auto; border: 1px solid var(--line); border-radius: var(--radius); padding: 10px;">
          <label v-for="store in stores" :key="store.id" style="display: flex; gap: 8px; align-items: center; font-weight: 400; font-size: 14px;">
            <input type="checkbox" :value="store.id" v-model="selectedStores" style="min-height: 0;" />
            {{ store.city }}, {{ store.name }}
          </label>
        </div>
      </div>
      <button type="submit" :disabled="busy || !title">Создать черновик</button>
    </form>

    <div class="filters">
      <select v-model="filterStatus" @change="load">
        <option value="">Все статусы</option>
        <option v-for="(label, value) in statusLabel" :key="value" :value="value">{{ label }}</option>
      </select>
    </div>

    <table class="list" v-if="filtered.length">
      <thead>
        <tr><th>Название</th><th>Статус</th><th>Период</th><th>Действия</th></tr>
      </thead>
      <tbody>
        <tr v-for="promotion in filtered" :key="promotion.id">
          <td>
            <b>{{ promotion.title }}</b>
            <div class="muted" style="font-size: 12px;">приоритет {{ promotion.priority }} · версия {{ promotion.version }}</div>
          </td>
          <td><span class="chip" :class="promotion.status">{{ statusLabel[promotion.status] }}</span></td>
          <td class="muted" style="font-size: 13px;">
            {{ fmtDate(promotion.startsAt) }} — {{ fmtDate(promotion.endsAt) }}
          </td>
          <td>
            <div class="row-actions" style="flex-wrap: nowrap;">
              <button v-if="promotion.status === 'draft' || promotion.status === 'suspended'" type="button" class="link" @click="setStatus(promotion.id, 'active')">Активировать</button>
              <button v-if="promotion.status === 'draft' && promotion.startsAt" type="button" class="link" @click="setStatus(promotion.id, 'scheduled')">Запланировать</button>
              <button v-if="promotion.status === 'active'" type="button" class="link" @click="setStatus(promotion.id, 'suspended')">Приостановить</button>
              <button v-if="promotion.status === 'active' || promotion.status === 'suspended'" type="button" class="link" @click="setStatus(promotion.id, 'finished')">Завершить</button>
              <button v-if="promotion.status !== 'archived'" type="button" class="link" @click="clone(promotion.id)">Копия</button>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty panel">
      Акций нет. Создайте первую — она появится здесь как черновик.
    </div>
  </AppLayout>
</template>
