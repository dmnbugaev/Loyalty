<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import Drawer from '../components/ui/Drawer.vue';
import RowActionsMenu from '../components/pages/RowActionsMenu.vue';
import PromotionHistoryDrawer from '../components/promotions/PromotionHistoryDrawer.vue';
import { api } from '../api.js';
import { auth, FULL_ACCESS_ROLES, OFFICE_ROLES } from '../auth.js';

type RowActionItem = { key: string; label: string; disabled?: boolean };

interface Promotion {
  id: string;
  title: string;
  description: string | null;
  status: string;
  startsAt: string | null;
  endsAt: string | null;
  priority: number;
  combinationMode: string;
  combinesWithCount: number;
  ruleType: string | null;
  version: number;
  createdAt: string;
}

interface PromotionDetail extends Promotion {
  storeIds: string[];
  combinesWith: string[];
  rules: { ruleType: string; parameters: { percent?: number } }[];
}

/** What a promotion does: accrual_percent = extra points, discount_percent = receipt discount (ADR 0016). */
const ruleTypeLabel: Record<string, string> = {
  accrual_percent: 'баллы',
  discount_percent: 'скидка',
};

interface SlotsReport {
  max: number;
  used: number;
  byTenant: {
    tenantId: string;
    tenantName: string;
    active: number;
    scheduled: number;
  }[];
}

interface Store {
  id: string;
  name: string;
  city: string;
}

interface Tenant {
  id: string;
  slug: string;
  name: string;
}

const statusLabel: Record<string, string> = {
  draft: 'черновик',
  scheduled: 'запланирована',
  active: 'активна',
  suspended: 'приостановлена',
  finished: 'завершена',
  archived: 'в архиве',
};

const combinationLabel: Record<string, string> = {
  none: 'ни с чем',
  all: 'со всеми',
  selected: 'с выбранными',
};

const promotions = ref<Promotion[]>([]);
const slots = ref<SlotsReport | null>(null);
const stores = ref<Store[]>([]);
const tenants = ref<Tenant[]>([]);
const selectedTenantId = ref(auth.user?.tenantId ?? '');
const isSuper = computed(() => auth.user?.role === 'super_admin');
/** Promotions are fully managed by every cabinet role, marketing included. */
const canManage = computed(
  () => auth.user !== null && OFFICE_ROLES.includes(auth.user.role),
);
/**
 * The audit history drawer calls the shared Audit API, which marketing
 * roles may not read — the drawer stays a full-access feature.
 */
const canViewHistory = computed(
  () => auth.user !== null && FULL_ACCESS_ROLES.includes(auth.user.role),
);
const currentTenantName = computed(
  () =>
    tenants.value.find((tenant) => tenant.id === selectedTenantId.value)
      ?.name ?? '',
);
const filterStatus = ref('');
const error = ref('');
const actionError = ref('');
const drawerOpen = ref(false);
const editingId = ref<string | null>(null);

const title = ref('');
const description = ref('');
const promoKind = ref<'accrual_percent' | 'discount_percent'>(
  'accrual_percent',
);
const percent = ref('10');
const startsAt = ref('');
const endsAt = ref('');
const selectedStores = ref<string[]>([]);
const priority = ref('100');
const combinationMode = ref('none');
const selectedPartners = ref<string[]>([]);
const busy = ref(false);
const historyOpen = ref(false);
const historyId = ref<string | null>(null);
const historyTitle = ref('');

function withTenant(path: string): string {
  if (!isSuper.value || !selectedTenantId.value) return path;
  return `${path}${path.includes('?') ? '&' : '?'}tenantId=${selectedTenantId.value}`;
}

async function loadStores(): Promise<void> {
  try {
    stores.value = await api.get<Store[]>(
      withTenant('/v1/stores?includeClosed=true'),
    );
  } catch {
    stores.value = [];
  }
}

async function load(): Promise<void> {
  try {
    const params = filterStatus.value ? `?status=${filterStatus.value}` : '';
    [promotions.value, slots.value] = await Promise.all([
      api.get<Promotion[]>(withTenant(`/v1/promotions${params}`)),
      api.get<SlotsReport>('/v1/promotions/slots'),
    ]);
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  }
}

onMounted(async () => {
  try {
    if (isSuper.value) {
      tenants.value = await api.get<Tenant[]>('/v1/tenants');
      if (!selectedTenantId.value && tenants.value.length > 0) {
        selectedTenantId.value = tenants.value[0].id;
      }
    }
    await Promise.all([load(), loadStores()]);
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  }
});

async function changeTenant(): Promise<void> {
  selectedPartners.value = [];
  selectedStores.value = [];
  await Promise.all([load(), loadStores()]);
}

function toLocalInput(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function openCreate(): void {
  if (!canManage.value) return;
  actionError.value = '';
  editingId.value = null;
  title.value = '';
  description.value = '';
  promoKind.value = 'accrual_percent';
  percent.value = '10';
  startsAt.value = '';
  endsAt.value = '';
  selectedStores.value = [];
  priority.value = '100';
  combinationMode.value = 'none';
  selectedPartners.value = [];
  drawerOpen.value = true;
}

async function openEdit(promotion: Promotion): Promise<void> {
  actionError.value = '';
  try {
    const detail = await api.get<PromotionDetail>(
      `/v1/promotions/${promotion.id}`,
    );
    editingId.value = detail.id;
    title.value = detail.title;
    description.value = detail.description ?? '';
    const rule = detail.rules.find(
      (r) =>
        r.ruleType === 'accrual_percent' || r.ruleType === 'discount_percent',
    );
    promoKind.value =
      rule?.ruleType === 'discount_percent'
        ? 'discount_percent'
        : 'accrual_percent';
    percent.value =
      rule && rule.parameters.percent !== undefined
        ? String(rule.parameters.percent)
        : '';
    startsAt.value = toLocalInput(detail.startsAt);
    endsAt.value = toLocalInput(detail.endsAt);
    selectedStores.value = [...detail.storeIds];
    priority.value = String(detail.priority);
    combinationMode.value = detail.combinationMode;
    selectedPartners.value = [...detail.combinesWith];
    drawerOpen.value = true;
  } catch (e) {
    actionError.value =
      e instanceof Error ? e.message : 'Ошибка загрузки акции';
  }
}

/** Other promotions of the network — candidates for the selected mode. */
const partnerOptions = computed(() =>
  promotions.value.filter((p) => p.id !== editingId.value),
);

const combinationInvalid = computed(
  () =>
    combinationMode.value === 'selected' && selectedPartners.value.length === 0,
);
const percentInvalid = computed(() => {
  const value = Number(percent.value);
  const min = promoKind.value === 'discount_percent' ? 1 : 0;
  return !Number.isInteger(value) || value < min || value > 100;
});
const periodInvalid = computed(
  () =>
    Boolean(startsAt.value && endsAt.value) &&
    new Date(endsAt.value).getTime() <= new Date(startsAt.value).getTime(),
);
const formInvalid = computed(
  () =>
    busy.value ||
    !title.value.trim() ||
    combinationInvalid.value ||
    percentInvalid.value ||
    periodInvalid.value,
);

async function submitPromotion(): Promise<void> {
  if (!canManage.value || formInvalid.value) return;
  actionError.value = '';
  busy.value = true;
  try {
    const dates = editingId.value
      ? {
          startsAt: startsAt.value
            ? new Date(startsAt.value).toISOString()
            : null,
          endsAt: endsAt.value ? new Date(endsAt.value).toISOString() : null,
        }
      : {
          ...(startsAt.value
            ? { startsAt: new Date(startsAt.value).toISOString() }
            : {}),
          ...(endsAt.value
            ? { endsAt: new Date(endsAt.value).toISOString() }
            : {}),
        };
    if (editingId.value) {
      await api.patch(`/v1/promotions/${editingId.value}`, {
        title: title.value.trim(),
        description: description.value.trim() || null,
        ...(percent.value !== ''
          ? {
              rules: [
                {
                  ruleType: promoKind.value,
                  parameters: { percent: Number(percent.value) },
                },
              ],
            }
          : {}),
        ...dates,
        storeIds: selectedStores.value,
        priority: Number(priority.value) || 100,
        combinationMode: combinationMode.value,
        ...(combinationMode.value === 'selected'
          ? { combinesWith: selectedPartners.value }
          : {}),
      });
    } else {
      await api.post(withTenant('/v1/promotions'), {
        title: title.value.trim(),
        description: description.value.trim() || undefined,
        ...dates,
        storeIds: selectedStores.value,
        priority: Number(priority.value) || 100,
        combinationMode: combinationMode.value,
        ...(combinationMode.value === 'selected'
          ? { combinesWith: selectedPartners.value }
          : {}),
        rules: [
          {
            ruleType: promoKind.value,
            parameters: { percent: Number(percent.value) },
          },
        ],
      });
    }
    drawerOpen.value = false;
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка сохранения';
  } finally {
    busy.value = false;
  }
}

async function setStatus(id: string, status: string): Promise<void> {
  if (!canManage.value || busy.value) return;
  actionError.value = '';
  busy.value = true;
  try {
    await api.patch(`/v1/promotions/${id}/status`, { status });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка';
  } finally {
    busy.value = false;
  }
}

async function clone(id: string): Promise<void> {
  if (!canManage.value || busy.value) return;
  actionError.value = '';
  busy.value = true;
  try {
    await api.post(`/v1/promotions/${id}/clone`);
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка копирования';
  } finally {
    busy.value = false;
  }
}

function openHistory(promotion: Promotion): void {
  if (!canViewHistory.value) return;
  historyId.value = promotion.id;
  historyTitle.value = promotion.title;
  historyOpen.value = true;
}

/** Secondary row actions, folded into the «…» menu to keep rows compact. */
function menuItems(promotion: Promotion): RowActionItem[] {
  if (!canManage.value) return [];
  const items: RowActionItem[] = [];
  if (promotion.status === 'draft' || promotion.status === 'suspended')
    items.push({ key: 'active', label: 'Активировать' });
  if (promotion.status === 'draft' && promotion.startsAt)
    items.push({ key: 'scheduled', label: 'Запланировать' });
  if (promotion.status === 'active')
    items.push({ key: 'suspended', label: 'Приостановить' });
  if (promotion.status === 'active' || promotion.status === 'suspended')
    items.push({ key: 'finished', label: 'Завершить' });
  if (promotion.status !== 'archived')
    items.push({ key: 'clone', label: 'Создать копию' });
  if (
    ['draft', 'scheduled', 'suspended', 'finished'].includes(promotion.status)
  )
    items.push({ key: 'archived', label: 'Архивировать' });
  return items.map((item) => ({ ...item, disabled: busy.value }));
}

function runAction(promotion: Promotion, key: string): void {
  if (key === 'archived') {
    const confirmed = window.confirm(
      `Архивировать акцию «${promotion.title}»? Действие нельзя отменить, история сохранится.`,
    );
    if (!confirmed) return;
  }
  if (key === 'clone') void clone(promotion.id);
  else void setStatus(promotion.id, key);
}

/**
 * Explicit priority (ADR 0011): move a promotion one step up/down by
 * taking the neighbour's priority ± 1. Works even when priorities are tied.
 */
async function shift(id: string, dir: -1 | 1): Promise<void> {
  if (!canManage.value || busy.value) return;
  actionError.value = '';
  busy.value = true;
  const list = promotions.value; // already sorted by priority asc
  const idx = list.findIndex((p) => p.id === id);
  const neighbour = list[idx + dir];
  if (!neighbour || idx < 0) return;
  const target =
    dir === -1
      ? Math.max(1, neighbour.priority - 1)
      : Math.min(1000, neighbour.priority + 1);
  if (target === list[idx].priority) return;
  try {
    await api.patch(`/v1/promotions/${id}`, { priority: target });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : 'Ошибка';
  } finally {
    busy.value = false;
  }
}

function fmtDate(value: string | null): string {
  return value ? new Date(value).toLocaleDateString('ru-RU') : '—';
}

function combinationText(promotion: Promotion): string {
  return promotion.combinationMode === 'selected'
    ? `${combinationLabel.selected} · ${promotion.combinesWithCount}`
    : (combinationLabel[promotion.combinationMode] ??
        promotion.combinationMode);
}

const filtered = computed(() =>
  filterStatus.value
    ? promotions.value.filter((p) => p.status === filterStatus.value)
    : promotions.value,
);
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Акции</h1>
        <p>баллы и скидки; акция начисления заменяет базовый процент</p>
      </div>
      <div class="actions">
        <select
          v-if="isSuper"
          v-model="selectedTenantId"
          aria-label="Сеть акций"
          @change="changeTenant"
        >
          <option v-for="tenant in tenants" :key="tenant.id" :value="tenant.id">
            {{ tenant.name }} ({{ tenant.slug }})
          </option>
        </select>
        <template v-if="slots">
          <span class="muted" style="font-size: 13px"
            >слоты <b class="num">{{ slots.used }}</b> / {{ slots.max }}</span
          >
          <div class="slots">
            <i
              v-for="i in slots.max"
              :key="i"
              :class="{ used: i <= slots.used }"
            />
          </div>
        </template>
        <button
          v-if="canManage"
          type="button"
          :disabled="isSuper && !selectedTenantId"
          @click="openCreate"
        >
          <AppIcon name="plus" :size="16" />
          Новая акция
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

    <div class="toolbar">
      <span class="filter-label">Статус</span>
      <span class="select-wrap">
        <select
          v-model="filterStatus"
          aria-label="Фильтр по статусу"
          @change="load"
        >
          <option value="">Все статусы</option>
          <option
            v-for="(label, value) in statusLabel"
            :key="value"
            :value="value"
          >
            {{ label }}
          </option>
        </select>
        <AppIcon name="chevronDown" :size="16" />
      </span>
      <span class="grow" />
      <span class="muted count-note"
        >{{ filtered.length }} из {{ promotions.length }}</span
      >
    </div>

    <div class="table-wrap" v-if="filtered.length">
      <table class="list">
        <thead>
          <tr>
            <th>Название</th>
            <th class="status-col">Статус</th>
            <th>Приоритет</th>
            <th>Соединение</th>
            <th>Период</th>
            <th class="actions-head">Действия</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="promotion in filtered" :key="promotion.id">
            <td>
              <b>{{ promotion.title }}</b>
              <div class="faint meta-line">
                <template v-if="isSuper">{{ currentTenantName }} · </template>
                версия {{ promotion.version }}
                <template v-if="promotion.ruleType">
                  ·
                  {{
                    ruleTypeLabel[promotion.ruleType] ?? promotion.ruleType
                  }}</template
                >
              </div>
            </td>
            <td class="status-col">
              <span class="chip" :class="promotion.status">{{
                statusLabel[promotion.status]
              }}</span>
            </td>
            <td>
              <span class="priority" v-if="canManage">
                <button
                  type="button"
                  class="sq-btn"
                  :title="
                    promotion.id === promotions[0]?.id
                      ? 'Уже самая приоритетная'
                      : 'Поднять приоритет'
                  "
                  :aria-label="`Поднять приоритет акции «${promotion.title}»`"
                  :disabled="busy || promotion.id === promotions[0]?.id"
                  @click="shift(promotion.id, -1)"
                >
                  <AppIcon name="trendingUp" :size="14" />
                </button>
                <b class="num prio-val">{{ promotion.priority }}</b>
                <button
                  type="button"
                  class="sq-btn"
                  title="Понизить приоритет"
                  :aria-label="`Понизить приоритет акции «${promotion.title}»`"
                  :disabled="
                    busy ||
                    promotion.id === promotions[promotions.length - 1]?.id
                  "
                  @click="shift(promotion.id, 1)"
                >
                  <AppIcon name="trendingDown" :size="14" />
                </button>
              </span>
              <span v-else class="num">{{ promotion.priority }}</span>
            </td>
            <td class="muted">{{ combinationText(promotion) }}</td>
            <td class="muted period-cell">
              {{ fmtDate(promotion.startsAt) }} —
              {{ fmtDate(promotion.endsAt) }}
            </td>
            <td class="actions-cell">
              <div class="row-actions row-actions--table">
                <button
                  v-if="canManage && promotion.status !== 'archived'"
                  type="button"
                  class="ghost row-btn"
                  :disabled="busy"
                  @click="openEdit(promotion)"
                >
                  Изменить
                </button>
                <button
                  v-if="canViewHistory"
                  type="button"
                  class="ghost row-btn"
                  @click="openHistory(promotion)"
                >
                  История
                </button>
                <RowActionsMenu
                  v-if="menuItems(promotion).length"
                  :items="menuItems(promotion)"
                  :label="`Действия с акцией «${promotion.title}»`"
                  @select="(key) => runAction(promotion, key)"
                />
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="tag" :size="20" /></span>
      Акций нет. Создайте первую — она появится здесь как черновик
    </div>

    <Drawer
      :open="drawerOpen"
      :title="editingId ? 'Изменение акции' : 'Новая акция'"
      :subtitle="
        editingId
          ? `изменения создают новую версию истории${currentTenantName ? ` · ${currentTenantName}` : ''}`
          : `создаётся черновиком, активируете сами${currentTenantName ? ` · ${currentTenantName}` : ''}`
      "
      @close="drawerOpen = false"
    >
      <form id="promo-form" @submit.prevent="submitPromotion">
        <div class="field">
          <label for="p-title">Название</label>
          <input
            id="p-title"
            v-model="title"
            placeholder="Например: Двойные баллы на выходных"
            required
          />
        </div>
        <div class="field">
          <label for="p-description">Описание</label>
          <textarea
            id="p-description"
            v-model="description"
            rows="3"
            maxlength="2000"
            placeholder="Для чего акция и как её проверять"
          />
        </div>
        <div class="field">
          <label>Что делает акция</label>
          <div
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              gap: 8px;
              border: 1px solid var(--border);
              border-radius: var(--radius-md);
              padding: 10px 12px;
            "
          >
            <label class="check">
              <input type="radio" value="accrual_percent" v-model="promoKind" />
              Начисляет баллы — её процент заменяет базовый, а не прибавляется к
              нему
            </label>
            <label class="check">
              <input
                type="radio"
                value="discount_percent"
                v-model="promoKind"
              />
              Даёт скидку — в МойСкладе цена чека снизится автоматически, когда
              пробьют номер покупателя
            </label>
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="p-percent">{{
              promoKind === 'discount_percent'
                ? 'Скидка, %'
                : 'Процент начисления'
            }}</label>
            <input
              id="p-percent"
              v-model="percent"
              type="number"
              inputmode="numeric"
              required
              step="1"
              :min="promoKind === 'discount_percent' ? 1 : 0"
              max="100"
              class="num"
            />
          </div>
          <div class="field">
            <label for="p-priority">Приоритет</label>
            <input
              id="p-priority"
              v-model="priority"
              type="number"
              min="1"
              max="1000"
              class="num"
            />
          </div>
        </div>
        <p class="faint" style="margin-top: -6px; font-size: 11.5px">
          меньше число — выше приоритет: при совпадении акций эта применяется
          первой
        </p>
        <div class="field">
          <label>Соединение с другими акциями</label>
          <div
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              gap: 8px;
              border: 1px solid var(--border);
              border-radius: var(--radius-md);
              padding: 10px 12px;
            "
          >
            <label class="check">
              <input type="radio" value="none" v-model="combinationMode" />
              Не соединяется — применяется только эта акция
            </label>
            <label class="check">
              <input type="radio" value="all" v-model="combinationMode" />
              Соединяется со всеми акциями (проценты складываются)
            </label>
            <label class="check">
              <input type="radio" value="selected" v-model="combinationMode" />
              Соединяется только с выбранными
            </label>
          </div>
        </div>
        <div v-if="combinationMode === 'selected'" class="field">
          <label>Акции для соединения (хотя бы одна)</label>
          <div
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              max-height: 160px;
              overflow: auto;
              border: 1px solid var(--border);
              border-radius: var(--radius-md);
              padding: 10px 12px;
            "
          >
            <label v-for="p in partnerOptions" :key="p.id" class="check">
              <input type="checkbox" :value="p.id" v-model="selectedPartners" />
              {{ p.title }}
              <span class="faint" style="font-size: 11px"
                >приоритет {{ p.priority }}</span
              >
            </label>
            <span v-if="partnerOptions.length === 0" class="faint"
              >других акций пока нет — создайте их и вернитесь</span
            >
          </div>
        </div>
        <div class="grid-2">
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
          <div
            class="row-actions"
            style="
              max-height: 140px;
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
                v-model="selectedStores"
              />
              {{ store.city }}, {{ store.name }}
            </label>
          </div>
        </div>
        <div v-if="percentInvalid" class="error-note" role="alert">
          Введите целый процент от
          {{ promoKind === 'discount_percent' ? 1 : 0 }} до 100.
        </div>
        <div v-if="periodInvalid" class="error-note" role="alert">
          Окончание акции должно быть позже начала.
        </div>
        <div v-if="actionError" class="error-note" role="alert">
          {{ actionError }}
        </div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="drawerOpen = false">
          Отмена
        </button>
        <button type="submit" form="promo-form" :disabled="formInvalid">
          {{
            busy ? 'Сохраняем…' : editingId ? 'Сохранить' : 'Создать черновик'
          }}
        </button>
      </template>
    </Drawer>

    <PromotionHistoryDrawer
      v-if="canViewHistory"
      :open="historyOpen"
      :promotion-id="historyId"
      :promotion-title="historyTitle"
      @close="historyOpen = false"
    />
  </AppLayout>
</template>

<style scoped>
/* primary controls — 44px hit area */
.page-head .actions button {
  min-height: 44px;
}

/* status filter: pretty 44px select with a fixed chevron */
.filter-label {
  font-size: 13px;
  font-weight: 500;
  color: var(--ink-soft);
}
.select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.select-wrap select {
  appearance: none;
  height: 44px;
  padding: 0 40px 0 14px;
  font-weight: 500;
  cursor: pointer;
}
.select-wrap svg {
  position: absolute;
  right: 13px;
  top: 50%;
  translate: 0 -50%;
  color: var(--ink-soft);
  pointer-events: none;
}
.count-note {
  font-size: 13px;
}

/* status chips: identical geometry in every row */
.status-col {
  width: 1%;
  white-space: nowrap;
}
table.list .chip {
  min-width: 138px;
  min-height: 24px;
  justify-content: center;
}

.meta-line {
  font-size: 11.5px;
  margin-top: 2px;
}
.period-cell {
  white-space: nowrap;
}

/* priority stepper: square buttons of one size around a fixed-width value */
.priority {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.sq-btn {
  width: 32px;
  height: 32px;
  min-height: 0;
  padding: 0;
  display: inline-grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink-soft);
}
.sq-btn:hover:not(:disabled) {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}
.sq-btn:disabled {
  opacity: 0.4;
  box-shadow: none;
  transform: none;
}
.prio-val {
  min-width: 44px;
  text-align: center;
}

/* row actions: same-size controls, right aligned */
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
</style>
