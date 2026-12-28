<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import Drawer from '../components/ui/Drawer.vue';
import RowActionsMenu from '../components/pages/RowActionsMenu.vue';
import PromotionHistoryDrawer from '../components/promotions/PromotionHistoryDrawer.vue';
import { api } from '../api.js';
import { auth, HISTORY_ROLES, OFFICE_ROLES } from '../auth.js';

type RowActionItem = { key: string; label: string; disabled?: boolean };

interface CatalogProduct {
  id: string;
  externalId: string;
  name: string;
}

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
  rules: { ruleType: string; parameters: Record<string, unknown> }[];
  limits: Record<string, unknown>;
  conditions: Record<string, unknown>;
}

/** What a promotion does (ADR 0016 + 0023). */
const ruleTypeLabel: Record<string, string> = {
  accrual_percent: 'баллы %',
  accrual_fixed: 'баллы фикс.',
  discount_percent: 'скидка %',
  discount_fixed: 'скидка ₽',
};

const WEEKDAYS: { value: number; label: string }[] = [
  { value: 1, label: 'Пн' },
  { value: 2, label: 'Вт' },
  { value: 3, label: 'Ср' },
  { value: 4, label: 'Чт' },
  { value: 5, label: 'Пт' },
  { value: 6, label: 'Сб' },
  { value: 7, label: 'Вс' },
];

const LIMIT_PERIODS: { value: string; label: string }[] = [
  { value: 'all_time', label: 'за всё время' },
  { value: 'per_day', label: 'в сутки' },
  { value: 'per_week', label: 'в неделю' },
  { value: 'per_month', label: 'в месяц' },
];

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
 * The audit history drawer calls the shared Audit API, which only the top
 * rank may read (ADR: history stays with admin/director).
 */
const canViewHistory = computed(
  () => auth.user !== null && HISTORY_ROLES.includes(auth.user.role),
);
const currentTenantName = computed(
  () =>
    tenants.value.find((tenant) => tenant.id === selectedTenantId.value)
      ?.name ?? '',
);
const filterStatus = ref('current');
/** Free-text search: название акции или товар (цель/триггер). */
const searchQuery = ref('');
const searchTimer = ref<ReturnType<typeof setTimeout> | undefined>(undefined);
const searchVersion = ref(0);
const error = ref('');
const actionError = ref('');
const drawerOpen = ref(false);
const editingId = ref<string | null>(null);

const title = ref('');
const description = ref('');
type PromoKind =
  | 'accrual_percent'
  | 'accrual_fixed'
  | 'discount_percent'
  | 'discount_fixed';
const promoKind = ref<PromoKind>('accrual_percent');
const percent = ref('10');
/** accrual_fixed fields (ADR 0023). */
const fixedPoints = ref('200');
const expiresAfterDays = ref('');
/** discount_fixed fields (ADR 0023); the amount is typed in roubles. */
const fixedRoubles = ref('50');
const targetProducts = ref<{ externalId: string; name: string }[]>([]);
/** discount_percent scope: whole receipt (false) or the picked targets only. */
const percentTargetsEnabled = ref(false);
/** Receipt conditions (ADR 0023). */
const daysOfWeek = ref<number[]>([]);
const triggerProducts = ref<{ externalId: string; name: string }[]>([]);
const triggerQty = ref('2');
/** How the trigger threshold counts: one SKU alone vs listed SKUs together. */
const triggerQtyMode = ref<'per_item' | 'total'>('per_item');
/** Условие «в день рождения участника» (ADR 0026-followup). */
const triggerBirthday = ref(false);
const triggerSearch = ref('');
const targetSearch = ref('');
const triggerProductOptions = ref<CatalogProduct[]>([]);
const targetProductOptions = ref<CatalogProduct[]>([]);
const triggerProductSearching = ref(false);
const targetProductSearching = ref(false);
/** Per-member usage limit (ADR 0023); empty count = no limit. */
const limitCount = ref('');
const limitPeriod = ref('all_time');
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

const productSearchTimers: Record<
  'trigger' | 'target',
  ReturnType<typeof setTimeout> | undefined
> = { trigger: undefined, target: undefined };
const productSearchVersions: Record<'trigger' | 'target', number> = {
  trigger: 0,
  target: 0,
};

function invalidateProductSearches(): void {
  for (const source of ['trigger', 'target'] as const) {
    clearTimeout(productSearchTimers[source]);
    productSearchTimers[source] = undefined;
    productSearchVersions[source] += 1;
  }
  triggerProductOptions.value = [];
  targetProductOptions.value = [];
  triggerProductSearching.value = false;
  targetProductSearching.value = false;
}

function onProductSearch(source: 'trigger' | 'target'): void {
  clearTimeout(productSearchTimers[source]);
  const version = ++productSearchVersions[source];
  const query = (source === 'trigger' ? triggerSearch : targetSearch).value
    .trim();
  const options =
    source === 'trigger' ? triggerProductOptions : targetProductOptions;
  const searching =
    source === 'trigger' ? triggerProductSearching : targetProductSearching;

  options.value = [];
  if (!query) {
    searching.value = false;
    return;
  }

  searching.value = true;
  productSearchTimers[source] = setTimeout(() => {
    productSearchTimers[source] = undefined;
    void searchProducts(source, query, version);
  }, 300);
}

async function searchProducts(
  source: 'trigger' | 'target',
  query: string,
  version: number,
): Promise<void> {
  if (productSearchVersions[source] !== version) return;
  const options =
    source === 'trigger' ? triggerProductOptions : targetProductOptions;
  const searching =
    source === 'trigger' ? triggerProductSearching : targetProductSearching;
  try {
    const results = await api.get<CatalogProduct[]>(
      withTenant(
        `/v1/moysklad/products?search=${encodeURIComponent(query)}&limit=100`,
      ),
    );
    if (productSearchVersions[source] === version) options.value = results;
  } catch {
    if (productSearchVersions[source] === version) options.value = [];
  } finally {
    if (productSearchVersions[source] === version) searching.value = false;
  }
}

/** Add a product while leaving the current query and options available. */
function chooseProduct(
  source: 'trigger' | 'target',
  product: CatalogProduct,
): void {
  if (source === 'trigger') addTriggerProduct(product);
  else addTargetProduct(product);
}

function addTriggerProduct(product: CatalogProduct): void {
  if (!triggerProducts.value.some((p) => p.externalId === product.externalId)) {
    triggerProducts.value.push({
      externalId: product.externalId,
      name: product.name,
    });
  }
}

function addTargetProduct(product: CatalogProduct): void {
  if (!targetProducts.value.some((p) => p.externalId === product.externalId)) {
    targetProducts.value.push({
      externalId: product.externalId,
      name: product.name,
    });
  }
}

/** Names for stored product ids; falls back to the raw id off the catalog. */
async function loadProductNames(
  externalIds: string[],
): Promise<{ externalId: string; name: string }[]> {
  if (externalIds.length === 0) return [];
  try {
    const params = new URLSearchParams({
      externalIds: externalIds.join(','),
      limit: '200',
    });
    const rows = await api.get<CatalogProduct[]>(
      withTenant(`/v1/moysklad/products?${params.toString()}`),
    );
    const byId = new Map(rows.map((row) => [row.externalId, row.name]));
    return externalIds.map((externalId) => ({
      externalId,
      name: byId.get(externalId) ?? externalId,
    }));
  } catch {
    return externalIds.map((externalId) => ({ externalId, name: externalId }));
  }
}

function withTenant(path: string): string {
  if (!isSuper.value || !selectedTenantId.value) return path;
  return `${path}${path.includes('?') ? '&' : '?'}tenantId=${selectedTenantId.value}`;
}

async function loadStores(): Promise<void> {
  try {
    // Only active points in the picker: internal MoySklad warehouses are
    // closed and must not clutter the promotion targeting.
    const active = await api.get<Store[]>(withTenant('/v1/stores'));
    stores.value = [...active].sort(
      (a, b) => a.city.localeCompare(b.city, 'ru') || a.name.localeCompare(b.name, 'ru'),
    );
  } catch {
    stores.value = [];
  }
}

async function load(): Promise<void> {
  try {
    const params = new URLSearchParams();
    if (filterStatus.value && filterStatus.value !== 'current')
      params.set('status', filterStatus.value);
    const query = searchQuery.value.trim();
    if (query) params.set('query', query);
    const suffix = params.toString() ? `?${params.toString()}` : '';
    [promotions.value, slots.value] = await Promise.all([
      api.get<Promotion[]>(withTenant(`/v1/promotions${suffix}`)),
      api.get<SlotsReport>('/v1/promotions/slots'),
    ]);
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  }
}

/** Debounced search: each keystroke re-fetches the list from the API. */
function onSearchInput(): void {
  clearTimeout(searchTimer.value);
  const version = ++searchVersion.value;
  searchTimer.value = setTimeout(() => {
    searchTimer.value = undefined;
    if (searchVersion.value === version) void load();
  }, 300);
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
  fixedPoints.value = '200';
  expiresAfterDays.value = '';
  fixedRoubles.value = '50';
  targetProducts.value = [];
  percentTargetsEnabled.value = false;
  daysOfWeek.value = [];
  triggerProducts.value = [];
  triggerQty.value = '2';
  triggerQtyMode.value = 'per_item';
  triggerBirthday.value = false;
  triggerSearch.value = '';
  targetSearch.value = '';
  invalidateProductSearches();
  limitCount.value = '';
  limitPeriod.value = 'all_time';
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
    const rule = detail.rules.find((r) =>
      [
        'accrual_percent',
        'accrual_fixed',
        'discount_percent',
        'discount_fixed',
      ].includes(r.ruleType),
    );
    promoKind.value = ((rule?.ruleType ?? 'accrual_percent') as PromoKind);
    const parameters = rule?.parameters ?? {};
    percent.value =
      typeof parameters.percent === 'number'
        ? String(parameters.percent)
        : '10';
    fixedPoints.value =
      typeof parameters.points === 'number' ? String(parameters.points) : '200';
    expiresAfterDays.value =
      typeof parameters.expiresAfterDays === 'number'
        ? String(parameters.expiresAfterDays)
        : '';
    fixedRoubles.value =
      typeof parameters.amountMinor === 'number'
        ? String(parameters.amountMinor / 100)
        : '50';
    targetProducts.value = Array.isArray(parameters.targetExternalIds)
      ? await loadProductNames(parameters.targetExternalIds as string[])
      : [];
    const conditions = detail.conditions ?? {};
    daysOfWeek.value = Array.isArray(conditions.daysOfWeek)
      ? (conditions.daysOfWeek as number[])
      : [];
    triggerBirthday.value = conditions.birthday === true;
    if (
      conditions.products &&
      typeof (conditions.products as Record<string, unknown>).minQtyTotal ===
        'number'
    ) {
      triggerQtyMode.value = 'total';
      triggerQty.value = String(
        (conditions.products as Record<string, unknown>).minQtyTotal,
      );
    } else {
      triggerQtyMode.value = 'per_item';
      triggerQty.value =
        conditions.products &&
        typeof (conditions.products as Record<string, unknown>).minQtyPerItem ===
          'number'
          ? String((conditions.products as Record<string, unknown>).minQtyPerItem)
          : '2';
    }
    if (promoKind.value === 'discount_percent') {
      percentTargetsEnabled.value = targetProducts.value.length > 0;
    }
    triggerProducts.value =
      conditions.products &&
      Array.isArray((conditions.products as Record<string, unknown>).externalIds)
        ? await loadProductNames(
            (conditions.products as Record<string, unknown>).externalIds as string[],
          )
        : [];
    const limits = detail.limits ?? {};
    const perMember = limits.perMember as
      | { count?: number; period?: string }
      | undefined;
    limitCount.value =
      perMember && typeof perMember.count === 'number'
        ? String(perMember.count)
        : '';
    limitPeriod.value = perMember?.period ?? 'all_time';
    triggerSearch.value = '';
    targetSearch.value = '';
    invalidateProductSearches();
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
  if (promoKind.value === 'accrual_fixed' || promoKind.value === 'discount_fixed')
    return false;
  const value = Number(percent.value);
  const min = promoKind.value === 'discount_percent' ? 1 : 0;
  return !Number.isInteger(value) || value < min || value > 100;
});
const fixedInvalid = computed(() => {
  if (promoKind.value === 'accrual_fixed') {
    const points = Number(fixedPoints.value);
    if (!Number.isInteger(points) || points < 1 || points > 1_000_000)
      return true;
    const days = expiresAfterDays.value;
    return (
      days !== '' &&
      (!Number.isInteger(Number(days)) || Number(days) < 1)
    );
  }
  if (promoKind.value === 'discount_fixed') {
    const roubles = Number(fixedRoubles.value);
    return (
      !Number.isFinite(roubles) ||
      roubles <= 0 ||
      !Number.isInteger(roubles * 100)
    );
  }
  return false;
});
const conditionsInvalid = computed(() => {
  if (triggerProducts.value.length > 0) {
    const qty = Number(triggerQty.value);
    if (!Number.isInteger(qty) || qty < 1) return true;
  }
  return false;
});
const limitInvalid = computed(() => {
  if (limitCount.value === '') return false;
  const count = Number(limitCount.value);
  return !Number.isInteger(count) || count < 1;
});
const periodInvalid = computed(
  () =>
    Boolean(startsAt.value && endsAt.value) &&
    new Date(endsAt.value).getTime() <= new Date(startsAt.value).getTime(),
);
const percentTargetsInvalid = computed(
  () =>
    promoKind.value === 'discount_percent' &&
    percentTargetsEnabled.value &&
    targetProducts.value.length === 0,
);
// The API guard (incident 2026-12-24) rejects a receipt-wide percent discount
// combined with a product trigger: it would hit every receipt position, not
// just the trigger products. Block it in the form with an actionable message.
const receiptWideBlocked = computed(
  () =>
    promoKind.value === 'discount_percent' &&
    triggerProducts.value.length > 0 &&
    !percentTargetsEnabled.value,
);
const formInvalid = computed(
  () =>
    busy.value ||
    !title.value.trim() ||
    combinationInvalid.value ||
    percentInvalid.value ||
    fixedInvalid.value ||
    conditionsInvalid.value ||
    limitInvalid.value ||
    periodInvalid.value ||
    percentTargetsInvalid.value ||
    receiptWideBlocked.value,
);

// Turning on "selected products only" copies the trigger products into the
// discount targets: that is what the operator almost always means.
watch(percentTargetsEnabled, (enabled) => {
  if (
    enabled &&
    targetProducts.value.length === 0 &&
    triggerProducts.value.length > 0
  ) {
    targetProducts.value = [...triggerProducts.value];
  }
});

/** Rule payload for the selected kind (ADR 0016 percent + ADR 0023 fixed). */
function rulePayload(): { ruleType: PromoKind; parameters: Record<string, unknown> } {
  if (promoKind.value === 'accrual_fixed') {
    const parameters: Record<string, unknown> = {
      points: Number(fixedPoints.value),
    };
    if (expiresAfterDays.value)
      parameters.expiresAfterDays = Number(expiresAfterDays.value);
    return { ruleType: 'accrual_fixed', parameters };
  }
  if (promoKind.value === 'discount_fixed') {
    const parameters: Record<string, unknown> = {
      amountMinor: Math.round(Number(fixedRoubles.value) * 100),
    };
    // Empty targets = every position; the trigger list stays separate.
    if (targetProducts.value.length > 0) {
      parameters.targetExternalIds = targetProducts.value.map((p) => p.externalId);
    }
    return { ruleType: 'discount_fixed', parameters };
  }
  if (promoKind.value === 'discount_percent') {
    const parameters: Record<string, unknown> = {
      percent: Number(percent.value),
    };
    // Picked targets = the percent applies to those positions only; without
    // targets the receipt-wide stack takes over (ADR 0016/0023).
    if (percentTargetsEnabled.value && targetProducts.value.length > 0) {
      parameters.targetExternalIds = targetProducts.value.map((p) => p.externalId);
    }
    return { ruleType: 'discount_percent', parameters };
  }
  return {
    ruleType: promoKind.value,
    parameters: { percent: Number(percent.value) },
  };
}

function conditionsPayload(): Record<string, unknown> {
  const conditions: Record<string, unknown> = {};
  if (daysOfWeek.value.length > 0) {
    conditions.daysOfWeek = [...daysOfWeek.value].sort((a, b) => a - b);
  }
  if (triggerBirthday.value) conditions.birthday = true;
  if (triggerProducts.value.length > 0) {
    conditions.products = {
      externalIds: triggerProducts.value.map((p) => p.externalId),
      ...(triggerQtyMode.value === 'total'
        ? { minQtyTotal: Number(triggerQty.value) }
        : { minQtyPerItem: Number(triggerQty.value) }),
    };
  }
  return conditions;
}

function limitsPayload(): Record<string, unknown> {
  if (limitCount.value === '') return {};
  return {
    perMember: {
      count: Number(limitCount.value),
      period: limitPeriod.value,
    },
  };
}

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
    const common = {
      storeIds: selectedStores.value,
      priority: Number(priority.value) || 100,
      combinationMode: combinationMode.value,
      ...(combinationMode.value === 'selected'
        ? { combinesWith: selectedPartners.value }
        : {}),
      rules: [rulePayload()],
      conditions: conditionsPayload(),
      limits: limitsPayload(),
    };
    if (editingId.value) {
      await api.patch(`/v1/promotions/${editingId.value}`, {
        title: title.value.trim(),
        description: description.value.trim() || null,
        ...common,
        ...dates,
      });
    } else {
      await api.post(withTenant('/v1/promotions'), {
        title: title.value.trim(),
        description: description.value.trim() || undefined,
        ...common,
        ...dates,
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

const filtered = computed(() => {
  if (filterStatus.value === 'current') {
    return promotions.value.filter(
      (promotion) =>
        promotion.status !== 'finished' && promotion.status !== 'archived',
    );
  }
  return filterStatus.value
    ? promotions.value.filter((p) => p.status === filterStatus.value)
    : promotions.value;
});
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
          <span
            v-for="entry in slots.byTenant"
            :key="entry.tenantId"
            class="muted"
            style="font-size: 13px; white-space: nowrap"
          >
            {{ slots.byTenant.length > 1 ? `${entry.tenantName}: ` : "" }}слоты
            <b class="num">{{ entry.active }}</b> / {{ slots.max }}
          </span>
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
          <option value="current">Текущие</option>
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
      <input
        v-model="searchQuery"
        class="search-input"
        placeholder="Поиск: название акции или товар…"
        aria-label="Поиск акций по названию или товару"
        @input="onSearchInput"
      />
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
      <template v-if="searchQuery.trim()">
        Ничего не найдено — проверьте название или товар
      </template>
      <template v-else>
        Акций нет. Создайте первую — она появится здесь как черновик
      </template>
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
              Начисляет баллы процентом — заменяет базовый, а не прибавляется к
              нему
            </label>
            <label class="check">
              <input type="radio" value="accrual_fixed" v-model="promoKind" />
              Начисляет фиксированные баллы — например 200 бонусов за подходящий
              чек
            </label>
            <label class="check">
              <input
                type="radio"
                value="discount_percent"
                v-model="promoKind"
              />
              Даёт скидку в процентах — на весь чек или только на выбранные
              товары; в МойСкладе цена снизится автоматически, когда пробьют
              номер покупателя
            </label>
            <label class="check">
              <input type="radio" value="discount_fixed" v-model="promoKind" />
              Даёт скидку рублями на выбранные товары — например −50 ₽ за
              картридж
            </label>
          </div>
        </div>
        <div class="grid-2">
          <div
            v-if="
              promoKind === 'accrual_percent' ||
              promoKind === 'discount_percent'
            "
            class="field"
          >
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
          <div v-if="promoKind === 'accrual_fixed'" class="field">
            <label for="p-points">Баллов за чек</label>
            <input
              id="p-points"
              v-model="fixedPoints"
              type="number"
              inputmode="numeric"
              required
              step="1"
              min="1"
              class="num"
            />
          </div>
          <label
            v-if="promoKind === 'discount_percent'"
            class="check"
            style="align-self: center"
          >
            <input type="checkbox" v-model="percentTargetsEnabled" />
            только на выбранные товары (иначе — на весь чек)
          </label>
          <div v-if="promoKind === 'accrual_fixed'" class="field">
            <label for="p-expiry">Сгорание через, дней (пусто — стандарт)</label>
            <input
              id="p-expiry"
              v-model="expiresAfterDays"
              type="number"
              inputmode="numeric"
              step="1"
              min="1"
              class="num"
              placeholder="например 90"
            />
          </div>
          <div v-if="promoKind === 'discount_fixed'" class="field">
            <label for="p-amount">Скидка, ₽ за позицию</label>
            <input
              id="p-amount"
              v-model="fixedRoubles"
              type="number"
              inputmode="decimal"
              required
              step="1"
              min="1"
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
          <label>Дни недели покупки (пусто — любой день)</label>
          <div
            class="row-actions"
            style="gap: 6px; flex-wrap: wrap; align-items: center"
          >
            <label v-for="day in WEEKDAYS" :key="day.value" class="check">
              <input
                type="checkbox"
                :value="day.value"
                v-model="daysOfWeek"
              />
              {{ day.label }}
            </label>
          </div>
        </div>
        <div class="field">
          <label class="check">
            <input type="checkbox" v-model="triggerBirthday" />
            только в день рождения участника
          </label>
          <p class="faint" style="margin-top: -6px; font-size: 11.5px">
            подходит участникам с известной датой рождения; дата совпадает с
            днём продажи (без учёта года)
          </p>
        </div>
        <div class="field">
          <label>Товары-триггеры (пусто — любой чек)</label>
          <div style="display: flex; gap: 8px; align-items: center">
            <input
              v-model="triggerSearch"
              placeholder="Поиск по каталогу МойСклад…"
              style="flex: 1"
              @input="onProductSearch('trigger')"
            />
            <select
              v-model="triggerQtyMode"
              style="width: 210px"
              title="Как считать порог количества"
            >
              <option value="per_item">шт. одной позиции от</option>
              <option value="total">шт. суммарно по списку от</option>
            </select>
            <input
              v-model="triggerQty"
              type="number"
              min="1"
              step="1"
              class="num"
              style="width: 110px"
              title="Порог количества, чтобы акция сработала"
            />
          </div>
          <div
            v-if="triggerProductOptions.length > 0 || triggerProductSearching"
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              max-height: 220px;
              overflow: auto;
              margin-top: 6px;
              border: 1px solid var(--border);
              border-radius: var(--radius-md);
              padding: 6px 10px;
            "
          >
            <button
              v-for="product in triggerProductOptions"
              :key="product.id"
              type="button"
              class="ghost"
              style="text-align: left; padding: 2px 4px"
              @click="chooseProduct('trigger', product)"
            >
              + {{ product.name }}
            </button>
            <span
              v-if="triggerProductSearching"
              class="faint"
              style="font-size: 11.5px"
              >поиск…</span
            >
          </div>
          <div
            v-if="triggerProducts.length > 0"
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              max-height: 150px;
              overflow: auto;
              margin-top: 6px;
              border: 1px solid var(--border);
              border-radius: var(--radius-md);
              padding: 6px 10px;
            "
          >
            <span
              v-for="(product, index) in triggerProducts"
              :key="product.externalId"
              class="check"
            >
              {{ index + 1 }}. {{ product.name }}
              <button
                type="button"
                class="ghost"
                style="padding: 0 4px"
                @click="triggerProducts.splice(index, 1)"
              >
                ×
              </button>
            </span>
          </div>
          <p class="faint" style="margin-top: 4px; font-size: 11.5px">
            «шт. одной позиции от» — порог выполняет одна позиция из списка
            (например «от 2 шт одного товара»); «шт. суммарно по списку от» —
            перечисленные товары вместе (например «от 2 любых картриджей
            списка»)
          </p>
        </div>
        <div
          v-if="
            promoKind === 'discount_fixed' ||
            (promoKind === 'discount_percent' && percentTargetsEnabled)
          "
          class="field"
        >
          <label
            >На какие товары давать скидку (пусто — на все позиции чека)</label
          >
          <div style="display: flex; gap: 8px">
            <input
              v-model="targetSearch"
              placeholder="Поиск по каталогу МойСклад…"
              style="flex: 1"
              @input="onProductSearch('target')"
            />
          </div>
          <div
            v-if="targetProductOptions.length > 0 || targetProductSearching"
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              max-height: 220px;
              overflow: auto;
              margin-top: 6px;
              border: 1px solid var(--border);
              border-radius: var(--radius-md);
              padding: 6px 10px;
            "
          >
            <button
              v-for="product in targetProductOptions"
              :key="product.id"
              type="button"
              class="ghost"
              style="text-align: left; padding: 2px 4px"
              @click="chooseProduct('target', product)"
            >
              + {{ product.name }}
            </button>
            <span
              v-if="targetProductSearching"
              class="faint"
              style="font-size: 11.5px"
              >поиск…</span
            >
          </div>
          <div
            v-if="targetProducts.length > 0"
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              max-height: 150px;
              overflow: auto;
              margin-top: 6px;
              border: 1px solid var(--border);
              border-radius: var(--radius-md);
              padding: 6px 10px;
            "
          >
            <span
              v-for="(product, index) in targetProducts"
              :key="product.externalId"
              class="check"
            >
              {{ index + 1 }}. {{ product.name }}
              <button
                type="button"
                class="ghost"
                style="padding: 0 4px"
                @click="targetProducts.splice(index, 1)"
              >
                ×
              </button>
            </span>
          </div>
          <p class="faint" style="margin-top: 4px; font-size: 11.5px">
            список может отличаться от триггера: часть позиций может запускать
            акцию, но не получать скидку
          </p>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="p-limit-count">Лимит на клиента (пусто — без лимита)</label>
            <input
              id="p-limit-count"
              v-model="limitCount"
              type="number"
              inputmode="numeric"
              step="1"
              min="1"
              class="num"
              placeholder="например 1"
            />
          </div>
          <div v-if="limitCount" class="field">
            <label for="p-limit-period">Период лимита</label>
            <select id="p-limit-period" v-model="limitPeriod">
              <option
                v-for="period in LIMIT_PERIODS"
                :key="period.value"
                :value="period.value"
              >
                {{ period.label }}
              </option>
            </select>
          </div>
        </div>
        <div class="field">
          <label>Магазины (пусто — все магазины сети)</label>
          <div
            class="row-actions"
            style="
              flex-direction: column;
              align-items: flex-start;
              gap: 6px;
              max-height: 220px;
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
              {{ store.name }}
              <span class="faint" style="font-size: 11.5px"
                >· {{ store.city }}</span
              >
            </label>
            <span v-if="stores.length === 0" class="faint"
              >активных магазинов нет — добавьте их в разделе «Магазины»</span
            >
          </div>
        </div>
        <div v-if="percentInvalid" class="error-note" role="alert">
          Введите целый процент от
          {{ promoKind === 'discount_percent' ? 1 : 0 }} до 100.
        </div>
        <div v-if="fixedInvalid" class="error-note" role="alert">
          {{
            promoKind === 'accrual_fixed'
              ? 'Баллы — целое число от 1; сгорание — целое число дней от 1.'
              : 'Скидка — положительное число рублей (копейки целые).'
          }}
        </div>
        <div v-if="conditionsInvalid" class="error-note" role="alert">
          Количество для триггера — целое число от 1.
        </div>
        <div v-if="limitInvalid" class="error-note" role="alert">
          Лимит — целое число от 1.
        </div>
        <div v-if="periodInvalid" class="error-note" role="alert">
          Окончание акции должно быть позже начала.
        </div>
        <div v-if="receiptWideBlocked" class="error-note" role="alert">
          Процентная скидка при товарном условии не может действовать «на весь
          чек» — она легла бы на каждую позицию чека, а не только на товары
          условия. Включите «только на выбранные товары» (товары условия
          подставятся в список скидки автоматически) или уберите товарное
          условие.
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

/* free-text search: same 44px height as the status select */
.search-input {
  height: 44px;
  min-width: 220px;
  max-width: 320px;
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
