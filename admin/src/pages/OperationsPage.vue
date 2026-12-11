<script setup lang="ts">
import { onMounted, ref } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import { api, downloadFile } from '../api.js';

interface OperationsRow {
  id: string;
  memberId: string;
  cardNumber: number | null;
  phone: string;
  action: string;
  points: number | null;
  amountMinor: number | null;
  source: string | null;
  storeName: string | null;
  createdAt: string;
}

interface StoreRow {
  id: string;
  name: string;
  city: string | null;
}

const ACTION_LABELS: Record<string, string> = {
  accrual: 'Начисление баллов',
  redemption: 'Списание баллов',
  refund: 'Возврат баллов',
  adjustment: 'Корректировка',
  expire: 'Истечение срока',
  import_opening: 'Перенос баллов',
  member_created: 'Создание клиента',
};

const SOURCE_LABELS: Record<string, string> = {
  cashier_panel: 'РМК',
  admin_panel: 'панель',
  system: 'система',
  import: 'импорт',
  miniapp: 'мини-приложение',
  website: 'сайт',
};

const items = ref<OperationsRow[]>([]);
const stores = ref<StoreRow[]>([]);
const total = ref(0);
const page = ref(1);
const LIMIT = 50;

const search = ref('');
const action = ref('');
const storeId = ref('');
const from = ref('');
const to = ref('');
const error = ref('');
const busy = ref(false);
const exportBusy = ref(false);

function query(extra: URLSearchParams = new URLSearchParams()): string {
  const params = new URLSearchParams(extra);
  params.set('page', String(page.value));
  params.set('limit', String(LIMIT));
  if (search.value.trim()) params.set('q', search.value.trim());
  if (action.value) params.set('action', action.value);
  if (storeId.value) params.set('storeId', storeId.value);
  if (from.value)
    params.set('from', new Date(`${from.value}T00:00:00`).toISOString());
  if (to.value)
    params.set('to', new Date(`${to.value}T23:59:59`).toISOString());
  return params.toString();
}

async function load(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    const result = await api.get<{ items: OperationsRow[]; total: number }>(
      `/v1/admin/operations?${query()}`,
    );
    items.value = result.items;
    total.value = result.total;
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  } finally {
    busy.value = false;
  }
}

async function exportLog(): Promise<void> {
  exportBusy.value = true;
  try {
    const params = new URLSearchParams();
    if (search.value.trim()) params.set('q', search.value.trim());
    if (action.value) params.set('action', action.value);
    if (storeId.value) params.set('storeId', storeId.value);
    if (from.value)
      params.set('from', new Date(`${from.value}T00:00:00`).toISOString());
    if (to.value)
      params.set('to', new Date(`${to.value}T23:59:59`).toISOString());
    await downloadFile(
      `/v1/admin/operations/export?${params.toString()}`,
      'loya-operations-log.xlsx',
    );
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка экспорта';
  } finally {
    exportBusy.value = false;
  }
}

onMounted(async () => {
  try {
    stores.value = await api.get<StoreRow[]>('/v1/stores');
  } catch {
    stores.value = [];
  }
  await load();
});

function fmtDateTime(value: string): string {
  const date = new Date(value);
  return `${date.toLocaleDateString('ru-RU')} ${date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
}

function fmtRub(minor: number | null): string {
  if (minor === null) return '—';
  return `${Math.round(minor / 100).toLocaleString('ru-RU')} ₽`;
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

function totalPages(): number {
  return Math.max(1, Math.ceil(total.value / LIMIT));
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Операции</h1>
        <p>
          {{ total.toLocaleString('ru-RU') }} событий лояльности — начисления,
          списания, возвраты, регистрации
        </p>
      </div>
    </div>

    <form
      class="toolbar"
      aria-label="Фильтры операций"
      @submit.prevent="
        page = 1;
        load();
      "
    >
      <label class="filter-field filter-search" style="max-width: 260px">
        <span>Покупатель</span>
        <input
          v-model="search"
          type="search"
          placeholder="Телефон, карта или ID"
          autocomplete="off"
        />
      </label>
      <div class="filter-period">
        <label class="filter-field">
          <span>С даты</span>
          <input
            id="o-from"
            v-model="from"
            type="date"
            @change="
              page = 1;
              load();
            "
          />
        </label>
        <label class="filter-field">
          <span>По дату</span>
          <input
            id="o-to"
            v-model="to"
            type="date"
            @change="
              page = 1;
              load();
            "
          />
        </label>
      </div>
      <label class="filter-field" style="width: 190px">
        <span>Действие</span>
        <select
          v-model="action"
          @change="
            page = 1;
            load();
          "
        >
          <option value="">Все действия</option>
          <option
            v-for="(label, value) in ACTION_LABELS"
            :key="value"
            :value="value"
          >
            {{ label }}
          </option>
        </select>
      </label>
      <label class="filter-field" style="width: 190px">
        <span>Точка продаж</span>
        <select
          v-model="storeId"
          @change="
            page = 1;
            load();
          "
        >
          <option value="">Все магазины</option>
          <option v-for="store in stores" :key="store.id" :value="store.id">
            {{ store.city ? `${store.city} · ` : '' }}{{ store.name }}
          </option>
        </select>
      </label>
      <div class="filter-actions">
        <button type="submit" :disabled="busy">
          <AppIcon name="refresh" :size="17" />
          {{ busy ? 'Обновляем…' : 'Обновить' }}
        </button>
        <button
          type="button"
          class="ghost"
          :disabled="exportBusy"
          @click="exportLog"
        >
          <AppIcon name="file" :size="17" />
          {{ exportBusy ? 'Готовим…' : 'Экспорт' }}
        </button>
      </div>
    </form>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <div
      class="table-wrap"
      v-if="items.length"
      tabindex="0"
      role="region"
      aria-label="Журнал операций лояльности"
    >
      <table class="list">
        <thead>
          <tr>
            <th>ID покупателя</th>
            <th>№ карты</th>
            <th>Телефон</th>
            <th>Действие</th>
            <th class="num">Баллы</th>
            <th>Время</th>
            <th class="num">Сумма чека</th>
            <th>Канал</th>
            <th>Магазин</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in items" :key="`${row.id}-${row.createdAt}`">
            <td class="mono" :title="row.memberId">
              <router-link
                :to="`/members/${row.memberId}`"
                style="text-decoration: none"
              >
                {{ shortId(row.memberId) }}…
              </router-link>
            </td>
            <td class="mono muted">{{ row.cardNumber ?? '—' }}</td>
            <td class="mono">{{ row.phone }}</td>
            <td>
              <span
                class="chip"
                :class="
                  row.action === 'accrual' || row.action === 'import_opening'
                    ? 'active'
                    : row.action === 'redemption' || row.action === 'expire'
                      ? 'blocked'
                      : ''
                "
              >
                {{ ACTION_LABELS[row.action] ?? row.action }}
              </span>
            </td>
            <td
              class="num"
              :style="{
                color:
                  (row.points ?? 0) >= 0
                    ? 'var(--ok-dot)'
                    : 'var(--danger-dot)',
              }"
            >
              {{
                row.points === null
                  ? '—'
                  : (row.points > 0 ? '+' : '') +
                    row.points.toLocaleString('ru-RU')
              }}
            </td>
            <td class="muted">{{ fmtDateTime(row.createdAt) }}</td>
            <td class="num">{{ fmtRub(row.amountMinor) }}</td>
            <td class="muted">
              {{ row.source ? (SOURCE_LABELS[row.source] ?? row.source) : '—' }}
            </td>
            <td class="muted">{{ row.storeName ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="audit" :size="20" /></span>
      <template v-if="search || action || storeId || from || to"
        >Ничего не найдено — ослабьте фильтры</template
      >
      <template v-else>Событий пока нет</template>
    </div>

    <div class="pager" v-if="total > LIMIT">
      <button
        type="button"
        class="ghost sm"
        :disabled="page <= 1"
        @click="
          page -= 1;
          load();
        "
      >
        <AppIcon name="chevronLeft" :size="15" />
      </button>
      <span
        >страница <b class="num">{{ page }}</b> из
        <b class="num">{{ totalPages() }}</b></span
      >
      <button
        type="button"
        class="ghost sm"
        :disabled="page >= totalPages()"
        @click="
          page += 1;
          load();
        "
      >
        <AppIcon name="chevronRight" :size="15" />
      </button>
    </div>
  </AppLayout>
</template>
