<script setup lang="ts">
import { ref, watch } from 'vue';
import Drawer from '../ui/Drawer.vue';
import { api } from '../../api.js';

interface AuditRow {
  id: string;
  action: string;
  actorType: string;
  actor?: { fullName?: string | null; login?: string | null } | null;
  ip?: string | null;
  createdAt: string;
  details: Record<string, unknown> | null;
}

const props = defineProps<{
  open: boolean;
  promotionId: string | null;
  promotionTitle: string;
}>();
const emit = defineEmits<{ close: [] }>();

const rows = ref<AuditRow[]>([]);
const loading = ref(false);
const error = ref('');

const labels: Record<string, string> = {
  'promotion.created': 'Создана акция',
  'promotion.updated': 'Изменена акция',
  'promotion.status_changed': 'Изменён статус',
  'promotion.archived': 'Архивирована акция',
  'promotion.cloned': 'Создана копия',
  'promotion.activation_blocked': 'Запуск отложен: нет слота',
  'promotion.rule_rejected': 'Правило отклонено',
  'promotion.accrual_applied': 'Начислены баллы по акции',
  'promotion.discount_applied': 'Применена скидка',
  'promotion.discount_failed': 'Ошибка применения скидки',
  'promotion.discount_retry_requested': 'Запрошен повтор скидки',
};

watch(
  () => [props.open, props.promotionId] as const,
  async ([open, id]) => {
    if (!open || !id) return;
    loading.value = true;
    error.value = '';
    try {
      const result = await api.get<{ items: AuditRow[] }>(
        `/v1/audit-logs?entityType=promotion&entityId=${id}&limit=200`,
      );
      rows.value = result.items;
    } catch (e) {
      error.value = e instanceof Error ? e.message : 'Ошибка загрузки истории';
    } finally {
      loading.value = false;
    }
  },
  { immediate: true },
);

function fmtDate(value: string): string {
  return new Date(value).toLocaleString('ru-RU', {
    dateStyle: 'short',
    timeStyle: 'medium',
  });
}

function actor(row: AuditRow): string {
  if (row.actorType === 'system') return 'Система';
  return row.actor?.fullName || row.actor?.login || 'Сотрудник';
}

function summary(row: AuditRow): string {
  const d = row.details ?? {};
  if (typeof d.from === 'string' && typeof d.to === 'string')
    return `${d.from} → ${d.to}`;
  if (typeof d.documentId === 'string') {
    const percent =
      typeof d.totalPercent === 'number' ? `${d.totalPercent}%` : '';
    return `${percent} · ${d.entity ?? 'продажа'} · ${d.documentId}`;
  }
  if (typeof d.points === 'number') return `${d.points} баллов`;
  if (typeof d.reason === 'string') return d.reason;
  if (typeof d.error === 'string') return d.error;
  return '';
}

function changes(
  row: AuditRow,
): { field: string; before: unknown; after: unknown }[] {
  const d = row.details ?? {};
  if (!Array.isArray(d.changedFields)) return [];
  const before = (d.before ?? {}) as Record<string, unknown>;
  const after = (d.after ?? {}) as Record<string, unknown>;
  return d.changedFields.map((field) => ({
    field: String(field),
    before: before[String(field)],
    after: after[String(field)],
  }));
}

function positions(row: AuditRow): Record<string, unknown>[] {
  const value = row.details?.positions;
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

function format(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function money(value: unknown): string {
  return typeof value === 'number'
    ? `${(value / 100).toLocaleString('ru-RU')} ₽`
    : '—';
}
</script>

<template>
  <Drawer
    :open="open"
    title="История акции"
    :subtitle="promotionTitle"
    @close="emit('close')"
  >
    <p v-if="loading" class="muted">Загружаем историю…</p>
    <div v-else-if="error" class="error-note" role="alert">{{ error }}</div>
    <p v-else-if="rows.length === 0" class="muted">Событий пока нет.</p>
    <div v-else class="history">
      <article v-for="row in rows" :key="row.id" class="event">
        <div class="event-head">
          <div>
            <b>{{ labels[row.action] ?? row.action }}</b>
            <div class="muted summary">{{ summary(row) }}</div>
          </div>
          <time class="muted">{{ fmtDate(row.createdAt) }}</time>
        </div>
        <div class="meta muted">
          {{ actor(row) }}<span v-if="row.ip"> · IP {{ row.ip }}</span>
          <span class="mono"> · {{ row.action }}</span>
        </div>

        <table v-if="changes(row).length" class="diff">
          <thead>
            <tr>
              <th>Поле</th>
              <th>Было</th>
              <th>Стало</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="change in changes(row)" :key="change.field">
              <td class="mono">{{ change.field }}</td>
              <td>{{ format(change.before) }}</td>
              <td>{{ format(change.after) }}</td>
            </tr>
          </tbody>
        </table>

        <table v-if="positions(row).length" class="diff">
          <thead>
            <tr>
              <th>Позиция</th>
              <th>Было</th>
              <th>Стало</th>
              <th>Мин. цена</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="position in positions(row)"
              :key="String(position.positionId)"
            >
              <td class="mono">{{ position.positionId }}</td>
              <td>{{ money(position.beforeMinor) }}</td>
              <td>{{ money(position.afterMinor) }}</td>
              <td>{{ money(position.minPriceMinor) }}</td>
            </tr>
          </tbody>
        </table>

        <details>
          <summary class="btn link sm">Исходные данные события</summary>
          <pre class="raw">{{
            JSON.stringify(row.details ?? {}, null, 2)
          }}</pre>
        </details>
      </article>
    </div>
  </Drawer>
</template>

<style scoped>
.history {
  display: grid;
  gap: 12px;
}
.event {
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 14px;
}
.event-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}
.event-head time {
  white-space: nowrap;
  font-size: 12px;
}
.summary {
  margin-top: 4px;
  overflow-wrap: anywhere;
}
.meta {
  margin: 8px 0 12px;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.diff {
  width: 100%;
  border-collapse: collapse;
  margin: 10px 0;
  font-size: 12px;
}
.diff th,
.diff td {
  text-align: left;
  border-top: 1px solid var(--border);
  padding: 7px;
  vertical-align: top;
  overflow-wrap: anywhere;
}
.raw {
  max-height: 300px;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 11px;
}
</style>
