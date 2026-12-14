<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import { api } from '../api.js';

interface AuditActor {
  id?: string | null;
  type?: string;
  fullName?: string | null;
  name?: string | null;
  login?: string | null;
}

interface AuditRow {
  id: string;
  actorType: string;
  actorId?: string | null;
  actor?: AuditActor | null;
  actorName?: string | null;
  actorLogin?: string | null;
  action: string;
  entityType: string | null;
  entityId: string | null;
  details: Record<string, unknown> | null;
  createdAt: string;
}

const ACTION_LABELS: Record<string, string> = {
  'promotion.created': 'Создана акция',
  'promotion.updated': 'Изменена акция',
  'promotion.status_changed': 'Изменён статус акции',
  'promotion.cloned': 'Создана копия акции',
  'promotion.archived': 'Архивирована акция',
  'promotion.activation_blocked': 'Запуск акции отложен',
  'promotion.rule_rejected': 'Правило акции отклонено',
  'promotion.accrual_applied': 'Начисление по акции',
  'promotion.discount_applied': 'Скидка по акции применена',
  'promotion.discount_failed': 'Ошибка скидки по акции',
  'promotion.discount_retry_requested': 'Повтор скидки по акции',
  'moysklad.discount_failed': 'Ошибка скидки в МойСклад',
  'moysklad.discount_retry_requested': 'Повтор скидки в МойСклад',
  'member.created': 'Зарегистрирован покупатель',
  'member.updated': 'Изменён покупатель',
  'member.status_changed': 'Изменён статус покупателя',
  'card.created': 'Зарегистрирована карта',
  'card.assigned': 'Карта привязана к покупателю',
  'employee.created': 'Добавлен сотрудник',
  'employee.updated': 'Изменён сотрудник',
  'employee.disabled': 'Отключён сотрудник',
  'store.created': 'Добавлена точка продаж',
  'store.updated': 'Изменена точка продаж',
  'store.closed': 'Закрыта точка продаж',
  'ops.accrual': 'Начислены баллы',
  'ops.redemption': 'Списаны баллы',
  'ops.purchase_refund': 'Оформлен возврат',
  'ledger.accrual': 'Проводка начисления',
  'ledger.redemption': 'Проводка списания',
  'ledger.refund': 'Проводка возврата',
  'ledger.adjustment': 'Корректировка баланса',
  'moysklad.products_sync': 'Синхронизация товаров',
};

const ENTITY_LABELS: Record<string, string> = {
  promotion: 'Акция',
  member: 'Покупатель',
  card: 'Карта',
  employee: 'Сотрудник',
  store: 'Точка продаж',
  purchase: 'Покупка',
  ledger_entry: 'Проводка',
  tenant: 'Сеть',
};

const DETAIL_LABELS: Record<string, string> = {
  title: 'Название',
  name: 'Имя',
  phone: 'Телефон',
  cardNumber: 'Номер карты',
  memberId: 'ID покупателя',
  promotionId: 'ID акции',
  storeId: 'ID точки продаж',
  employeeId: 'ID сотрудника',
  login: 'Логин',
  role: 'Роль',
  source: 'Источник',
  points: 'Баллы',
  pointsReturned: 'Возвращено баллов',
  pointsReversed: 'Сторнировано баллов',
  amountMinor: 'Сумма',
  balanceAfter: 'Баланс после',
  reason: 'Причина',
  from: 'Было',
  to: 'Стало',
  status: 'Статус',
  version: 'Версия',
  created: 'Создано',
  updated: 'Изменено',
  archived: 'Архивировано',
  unchanged: 'Без изменений',
  dryRun: 'Проверка без записи',
  tenantId: 'ID сети',
  before: 'Было',
  after: 'Стало',
  changedFields: 'Изменённые поля',
  promotionVersion: 'Версия акции',
  ledgerEntryId: 'ID проводки',
  documentId: 'ID документа МойСклад',
  totalPercent: 'Общий процент',
  percent: 'Процент',
  positions: 'Позиции',
  patchedCount: 'Изменено позиций',
  updatedSumMinor: 'Итог после скидки',
  error: 'Ошибка',
  attempt: 'Попытка',
  retryScheduled: 'Запланирован повтор',
  previousStatus: 'Прежний статус доставки',
  outboxId: 'ID доставки',
};

const items = ref<AuditRow[]>([]);
const total = shallowRef(0);
const page = shallowRef(1);
const actionFilter = shallowRef('');
const entityIdFilter = shallowRef('');
const actorIdFilter = shallowRef('');
const fromFilter = shallowRef('');
const toFilter = shallowRef('');
const error = shallowRef('');
const busy = shallowRef(false);
const expanded = ref<Set<string>>(new Set());
const LIMIT = 50;

const totalPages = computed(() => Math.max(1, Math.ceil(total.value / LIMIT)));

async function load(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    const params = new URLSearchParams({
      page: String(page.value),
      limit: String(LIMIT),
    });
    if (actionFilter.value.trim())
      params.set('action', actionFilter.value.trim());
    if (entityIdFilter.value.trim())
      params.set('entityId', entityIdFilter.value.trim());
    if (actorIdFilter.value.trim())
      params.set('actorId', actorIdFilter.value.trim());
    if (fromFilter.value)
      params.set('from', new Date(fromFilter.value).toISOString());
    if (toFilter.value)
      params.set('to', new Date(toFilter.value).toISOString());
    const result = await api.get<{ items: AuditRow[]; total: number }>(
      `/v1/audit-logs?${params.toString()}`,
    );
    items.value = result.items;
    total.value = result.total;
    expanded.value = new Set();
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  } finally {
    busy.value = false;
  }
}

onMounted(load);

function fmtDate(value: string): string {
  return new Date(value).toLocaleString('ru-RU', {
    dateStyle: 'short',
    timeStyle: 'medium',
  });
}

function actionLabel(row: AuditRow): string {
  return (
    ACTION_LABELS[row.action] ??
    row.action.replaceAll('.', ' · ').replaceAll('_', ' ')
  );
}

function actorName(row: AuditRow): string {
  if (row.actor?.fullName) return row.actor.fullName;
  if (row.actor?.name) return row.actor.name;
  if (row.actorName) return row.actorName;
  if (row.actor?.login) return row.actor.login;
  if (row.actorLogin) return row.actorLogin;
  return row.actorType === 'system'
    ? 'Система'
    : row.actorType === 'member'
      ? 'Покупатель'
      : 'Не указан';
}

function actorMeta(row: AuditRow): string {
  const login = row.actor?.login ?? row.actorLogin;
  if (login && login !== actorName(row)) return login;
  const labels: Record<string, string> = {
    employee: 'Сотрудник',
    system: 'Автоматическое действие',
    member: 'Участник программы',
    integration: 'Интеграция',
  };
  return labels[row.actorType] ?? row.actorType;
}

function actorInitials(row: AuditRow): string {
  if (row.actorType === 'system') return 'SYS';
  return (
    actorName(row)
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase())
      .join('') || '?'
  );
}

function summary(row: AuditRow): string {
  const d = row.details ?? {};
  const parts: string[] = [];
  const after = d.after as Record<string, unknown> | undefined;
  if (typeof d.title === 'string') parts.push(`«${d.title}»`);
  else if (typeof after?.title === 'string') parts.push(`«${after.title}»`);
  if (typeof d.phone === 'string') parts.push(d.phone);
  if (typeof d.cardNumber === 'string' || typeof d.cardNumber === 'number')
    parts.push(`карта ${d.cardNumber}`);
  if (typeof d.login === 'string' && !parts.includes(d.login))
    parts.push(d.login);
  if (typeof d.points === 'number')
    parts.push(
      `${d.points > 0 ? '+' : ''}${d.points.toLocaleString('ru-RU')} баллов`,
    );
  if (typeof d.amountMinor === 'number') parts.push(formatMoney(d.amountMinor));
  if (typeof d.from === 'string' && typeof d.to === 'string')
    parts.push(`${d.from} → ${d.to}`);
  if (typeof d.reason === 'string') parts.push(d.reason);
  return parts.join(' · ') || 'Дополнительные сведения доступны в подробностях';
}

function resetFilters(): void {
  actionFilter.value = '';
  entityIdFilter.value = '';
  actorIdFilter.value = '';
  fromFilter.value = '';
  toFilter.value = '';
  page.value = 1;
  void load();
}

function toggleDetails(id: string): void {
  const next = new Set(expanded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expanded.value = next;
}

function detailEntries(row: AuditRow): [string, unknown][] {
  return Object.entries(row.details ?? {});
}

function detailLabel(key: string): string {
  return DETAIL_LABELS[key] ?? key;
}

function formatMoney(minor: number): string {
  return `${(minor / 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} ₽`;
}

function formatDetail(key: string, value: unknown): string {
  if (value === null || value === undefined || value === '') return '—';
  if (key.toLowerCase().includes('amountminor') && typeof value === 'number')
    return formatMoney(value);
  if (typeof value === 'boolean') return value ? 'Да' : 'Нет';
  if (typeof value === 'object') return JSON.stringify(value, null, 2);
  return String(value);
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Журнал действий</h1>
        <p>
          {{ total.toLocaleString('ru-RU') }} записей — кто, когда и что изменил
          в системе
        </p>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="17" />
      {{ error }}
    </div>

    <form
      class="toolbar audit-filters"
      aria-label="Фильтр журнала"
      @submit.prevent="
        page = 1;
        load();
      "
    >
      <label class="filter-field filter-search">
        <span>Действие или его часть</span>
        <input
          v-model="actionFilter"
          type="search"
          placeholder="Например: promotion или member.created"
          class="mono"
          autocomplete="off"
        />
      </label>
      <label class="filter-field">
        <span>UUID объекта</span>
        <input v-model="entityIdFilter" class="mono" placeholder="entityId" />
      </label>
      <label class="filter-field">
        <span>UUID сотрудника</span>
        <input v-model="actorIdFilter" class="mono" placeholder="actorId" />
      </label>
      <label class="filter-field">
        <span>С даты</span>
        <input v-model="fromFilter" type="datetime-local" />
      </label>
      <label class="filter-field">
        <span>По дату</span>
        <input v-model="toFilter" type="datetime-local" />
      </label>
      <div class="filter-actions">
        <button type="submit" class="ghost" :disabled="busy">
          <AppIcon name="search" :size="17" />
          {{ busy ? 'Загружаем…' : 'Найти' }}
        </button>
        <button
          v-if="
            actionFilter ||
            entityIdFilter ||
            actorIdFilter ||
            fromFilter ||
            toFilter
          "
          type="button"
          class="link"
          @click="resetFilters"
        >
          Сбросить
        </button>
      </div>
    </form>

    <div
      v-if="items.length"
      class="table-wrap"
      tabindex="0"
      role="region"
      aria-label="Журнал действий сотрудников и системы"
    >
      <table class="list audit-table">
        <thead>
          <tr>
            <th scope="col">Когда</th>
            <th scope="col">Кто</th>
            <th scope="col">Что произошло</th>
            <th scope="col">Объект</th>
            <th scope="col">
              <span class="visually-hidden">Подробности</span>
            </th>
          </tr>
        </thead>
        <tbody v-for="row in items" :key="row.id">
          <tr>
            <td class="muted" style="white-space: nowrap">
              {{ fmtDate(row.createdAt) }}
            </td>
            <td>
              <div class="audit-actor">
                <span class="avatar" aria-hidden="true">{{
                  actorInitials(row)
                }}</span>
                <span
                  ><b>{{ actorName(row) }}</b
                  ><small>{{ actorMeta(row) }}</small></span
                >
              </div>
            </td>
            <td>
              <div class="audit-summary">
                <b>{{ actionLabel(row) }}</b>
                <span>{{ summary(row) }}</span>
                <small class="faint mono">{{ row.action }}</small>
              </div>
            </td>
            <td>
              <span>{{
                ENTITY_LABELS[row.entityType ?? ''] ?? row.entityType ?? '—'
              }}</span>
              <small
                v-if="row.entityId"
                class="table-secondary mono"
                :title="row.entityId"
                >{{ row.entityId.slice(0, 8) }}…</small
              >
            </td>
            <td>
              <button
                type="button"
                class="ghost sm"
                :aria-expanded="expanded.has(row.id)"
                :aria-controls="`audit-${row.id}`"
                @click="toggleDetails(row.id)"
              >
                {{ expanded.has(row.id) ? 'Скрыть' : 'Подробно' }}
                <AppIcon
                  name="chevronDown"
                  :size="15"
                  :style="{ rotate: expanded.has(row.id) ? '180deg' : '0deg' }"
                />
              </button>
            </td>
          </tr>
          <tr
            v-if="expanded.has(row.id)"
            :id="`audit-${row.id}`"
            class="audit-expanded-row"
          >
            <td colspan="5">
              <div class="audit-detail-body">
                <dl v-if="detailEntries(row).length">
                  <template
                    v-for="[key, value] in detailEntries(row)"
                    :key="key"
                  >
                    <dt>{{ detailLabel(key) }}</dt>
                    <dd>{{ formatDetail(key, value) }}</dd>
                  </template>
                </dl>
                <p v-else class="muted">
                  Дополнительные поля для этого события не записаны.
                </p>
                <details>
                  <summary class="btn link sm">Исходные данные события</summary>
                  <pre class="audit-json">{{
                    JSON.stringify(row.details ?? {}, null, 2)
                  }}</pre>
                </details>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else-if="!busy" class="empty panel">
      <span class="empty-icon"><AppIcon name="audit" :size="22" /></span>
      {{ actionFilter ? 'По этому запросу записей нет' : 'Записей пока нет' }}
    </div>

    <div class="pager" v-if="total > LIMIT">
      <button
        type="button"
        class="ghost sm"
        :disabled="page <= 1"
        aria-label="Предыдущая страница"
        @click="
          page -= 1;
          load();
        "
      >
        <AppIcon name="chevronLeft" :size="16" />
      </button>
      <span
        >Страница <b class="num">{{ page }}</b> из
        <b class="num">{{ totalPages }}</b></span
      >
      <button
        type="button"
        class="ghost sm"
        :disabled="page >= totalPages"
        aria-label="Следующая страница"
        @click="
          page += 1;
          load();
        "
      >
        <AppIcon name="chevronRight" :size="16" />
      </button>
    </div>
  </AppLayout>
</template>

<style scoped>
.audit-filters .filter-search {
  max-width: 560px;
}
.audit-table {
  min-width: 980px;
}
.audit-expanded-row td {
  height: auto;
  background: var(--surface-subtle);
}
.audit-detail-body details {
  margin-top: 12px;
}
.audit-detail-body summary {
  width: max-content;
}
.audit-detail-body p {
  margin: 0;
}
</style>
