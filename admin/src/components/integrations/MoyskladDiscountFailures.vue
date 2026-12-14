<script setup lang="ts">
import { ref, watch } from 'vue';
import { api } from '../../api.js';

interface Delivery {
  id: string;
  status: 'pending' | 'processing' | 'failed';
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  payload: {
    entity?: string;
    docId?: string;
    promotionIds?: string[];
  };
}

const props = defineProps<{ tenantId?: string }>();
const items = ref<Delivery[]>([]);
const error = ref('');
const note = ref('');
const busyId = ref('');

watch(
  () => props.tenantId,
  async () => load(),
  { immediate: true },
);

async function load(): Promise<void> {
  error.value = '';
  try {
    const query = props.tenantId ? `?tenantId=${props.tenantId}` : '';
    const result = await api.get<{ items: Delivery[] }>(
      `/v1/moysklad/discount-deliveries${query}`,
    );
    items.value = result.items;
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки доставок';
  }
}

async function retry(item: Delivery): Promise<void> {
  if (busyId.value) return;
  error.value = '';
  note.value = '';
  busyId.value = item.id;
  try {
    await api.post(`/v1/moysklad/discount-deliveries/${item.id}/retry`);
    note.value = 'Повтор запущен. Список обновится после обработки.';
    await new Promise((resolve) => setTimeout(resolve, 500));
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка повтора';
  } finally {
    busyId.value = '';
  }
}

function fmtDate(value: string): string {
  return new Date(value).toLocaleString('ru-RU', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

const statusLabel: Record<Delivery['status'], string> = {
  pending: 'ожидает',
  processing: 'выполняется',
  failed: 'ошибка',
};
</script>

<template>
  <section class="panel">
    <div class="panel-head">
      <div>
        <h2 style="margin: 0">Доставка скидок</h2>
        <p class="muted">Ожидающие и неудавшиеся изменения чеков</p>
      </div>
      <button type="button" class="ghost sm" @click="load">Обновить</button>
    </div>
    <div v-if="error" class="error-note" role="alert">{{ error }}</div>
    <div v-if="note" class="ok-note" role="status">{{ note }}</div>
    <p v-if="items.length === 0" class="muted">Незавершённых доставок нет.</p>
    <div v-else class="delivery-list">
      <div v-for="item in items" :key="item.id" class="delivery">
        <div>
          <b>{{ item.payload.entity ?? 'продажа' }}</b>
          <span class="chip">{{ statusLabel[item.status] }}</span>
          <div class="mono doc">{{ item.payload.docId }}</div>
          <small class="muted">
            попыток: {{ item.attempts }} · следующая:
            {{ fmtDate(item.nextAttemptAt) }}
          </small>
          <small v-if="item.lastError" class="error-text">{{
            item.lastError
          }}</small>
        </div>
        <button
          v-if="item.status !== 'processing'"
          type="button"
          class="ghost sm"
          :disabled="Boolean(busyId)"
          @click="retry(item)"
        >
          {{ busyId === item.id ? 'Запускаем…' : 'Повторить' }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.delivery-list {
  display: grid;
  gap: 8px;
}
.delivery {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  border-top: 1px solid var(--border);
  padding-top: 10px;
}
.delivery > div {
  min-width: 0;
}
.delivery .chip {
  margin-left: 8px;
}
.doc {
  margin: 4px 0;
  overflow-wrap: anywhere;
  font-size: 11px;
}
.delivery small {
  display: block;
}
.error-text {
  color: var(--danger);
  overflow-wrap: anywhere;
}
</style>
