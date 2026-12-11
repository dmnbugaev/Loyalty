<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from '../../components/AppIcon.vue';
import RmkStorePicker from '../../components/rmk/RmkStorePicker.vue';
import RmkAccountMenu from '../../components/rmk/RmkAccountMenu.vue';
import RmkClientPanel from '../../components/rmk/RmkClientPanel.vue';
import RmkSaleWorkspace from '../../components/rmk/RmkSaleWorkspace.vue';
import RmkRefundWorkspace from '../../components/rmk/RmkRefundWorkspace.vue';
import RmkRegisterPanel from '../../components/rmk/RmkRegisterPanel.vue';
import { api } from '../../api.js';
import { auth, logout } from '../../auth.js';
import { scanQr, scanSupported } from './scan.js';
import type { Card, Progress, Store } from './types.js';

/**
 * РМК — единый рабочий стол кассира. Один маршрут (/rmk), постоянная
 * навигация режимов (Продажа · Возврат · Новый клиент) и общий блок
 * покупателя: найденный клиент используется и в продаже, и в возврате.
 * Активное списание (ожидающее код или подтверждённое) координируется
 * рабочей областью: смена режима/покупателя/точки и выход блокируются, пока
 * заявка не отменена с возвратом баллов или продажа не проведена; черновик
 * в sessionStorage переживает перезагрузку (Teyca-поведение, надёжно).
 */

const router = useRouter();
const roleLabel: Record<string, string> = {
  super_admin: 'Суперадминистратор',
  tenant_admin: 'Администратор сети',
  manager: 'Менеджер',
  cashier: 'Кассир',
};

/* ------------------------------------------------------------------ */
/* Режимы рабочего стола                                               */
/* ------------------------------------------------------------------ */

type Mode = 'sale' | 'refund' | 'create';

const MODES: { id: Mode; label: string; icon: string; hint: string }[] = [
  {
    id: 'sale',
    label: 'Продажа',
    icon: 'wallet',
    hint: 'чек, начисление и списание бонусов',
  },
  {
    id: 'refund',
    label: 'Возврат',
    icon: 'refresh',
    hint: 'чеки покупателя и возврат по ним',
  },
  {
    id: 'create',
    label: 'Новый клиент',
    icon: 'plus',
    hint: 'регистрация покупателя прямо на кассе',
  },
];

const mode = ref<Mode>('sale');
const modeHint = computed(
  () => MODES.find((item) => item.id === mode.value)?.hint ?? '',
);

/* ------------------------------------------------------------------ */
/* Координация незавершённого списания                                 */
/* ------------------------------------------------------------------ */

/**
 * The sale workspace owns the active redemption request (pending OTP or a
 * confirmed-but-unsold one). Any navigation that would unmount it — mode,
 * buyer, store or logout — must first resolve the request through this
 * guard: the workspace cancels it (with the points refund) or reports a
 * visible failure, in which case the navigation is blocked and can be
 * retried. A fire-and-forget unmount hook is never the only protection.
 */
type SaleWorkspaceHandle = {
  resolveBeforeLeave: () => Promise<boolean>;
};
const saleWorkspace = ref<SaleWorkspaceHandle | null>(null);
const navBusy = ref(false);

async function leaveSaleIfNeeded(): Promise<boolean> {
  if (mode.value !== 'sale' || !saleWorkspace.value) return true;
  if (navBusy.value) return false;
  navBusy.value = true;
  try {
    return await saleWorkspace.value.resolveBeforeLeave();
  } finally {
    navBusy.value = false;
  }
}

async function setMode(next: Mode): Promise<void> {
  if (next === mode.value || navBusy.value) return;
  if (mode.value === 'sale' && !(await leaveSaleIfNeeded())) return;
  mode.value = next;
}

/* ------------------------------------------------------------------ */
/* Магазин                                                             */
/* ------------------------------------------------------------------ */

const STORE_KEY = 'loyalty_rmk_store';
const stores = ref<Store[]>([]);
const storeId = ref(localStorage.getItem(STORE_KEY) ?? '');
const storeError = ref('');

async function loadStores(): Promise<void> {
  try {
    stores.value = (await api.get<Store[]>('/v1/stores')).filter(
      (s) => s.status === 'active',
    );
    if (!storeId.value && stores.value[0]) setStore(stores.value[0].id);
  } catch (e) {
    storeError.value =
      e instanceof Error ? e.message : 'Не удалось загрузить магазины';
  }
}

async function setStore(id: string): Promise<void> {
  if (id === storeId.value || navBusy.value) return;
  // A confirmed redemption belongs to its store — resolve it before moving.
  if (!(await leaveSaleIfNeeded())) return;
  storeId.value = id;
  localStorage.setItem(STORE_KEY, id);
}

onMounted(loadStores);

/* ------------------------------------------------------------------ */
/* Покупатель — общий для продажи и возврата                           */
/* ------------------------------------------------------------------ */

const clientQuery = ref('');
const client = ref<Card | null>(null);
const clientProgress = ref<Progress | null>(null);
const clientError = ref('');
const clientBusy = ref(false);

async function findClient(query: string): Promise<Card | null> {
  const trimmed = query.trim();
  if (trimmed.startsWith('http') || trimmed.includes('/')) {
    // A scanned or pasted card link — take the last UUID segment.
    const uuid =
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(
        trimmed,
      );
    if (uuid) return api.get<Card>(`/v1/members/${uuid[0]}`);
  }
  if (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      trimmed,
    )
  ) {
    return api.get<Card>(`/v1/members/${trimmed}`);
  }
  const digits = trimmed.replace(/\D/g, '');
  if (digits.length < 10) {
    // Short digits — a member card number typed by hand (ADR 0010).
    if (digits.length >= 4) {
      const found = await api.get<{ items: { id: string }[] }>(
        `/v1/members/search?card=${encodeURIComponent(digits)}`,
      );
      if (!found.items[0]) return null;
      return api.get<Card>(`/v1/members/${found.items[0].id}`);
    }
    return null;
  }
  const phone =
    digits.length === 11 && digits.startsWith('8')
      ? `7${digits.slice(1)}`
      : digits;
  const found = await api.get<{ items: { id: string }[] }>(
    `/v1/members/search?phone=${encodeURIComponent(phone)}`,
  );
  if (!found.items[0]) return null;
  return api.get<Card>(`/v1/members/${found.items[0].id}`);
}

async function selectClient(card: Card): Promise<void> {
  // Switching buyers remounts the sale workspace — resolve its active
  // redemption first, or stay with the current buyer.
  if (
    client.value &&
    client.value.member.id !== card.member.id &&
    !(await leaveSaleIfNeeded())
  ) {
    return;
  }
  client.value = card;
  clientQuery.value = '';
  clientError.value = '';
  try {
    clientProgress.value = await api.get<Progress>(
      `/v1/ops/accounts/${card.member.id}/progress`,
    );
  } catch {
    clientProgress.value = null;
  }
}

async function searchClient(): Promise<void> {
  clientError.value = '';
  clientBusy.value = true;
  try {
    const found = await findClient(clientQuery.value);
    if (!found) {
      clientError.value =
        'Покупатель не найден. Проверьте телефон или зарегистрируйте его в режиме «Новый клиент»';
      return;
    }
    await selectClient(found);
  } catch (e) {
    clientError.value = e instanceof Error ? e.message : 'Ошибка поиска';
  } finally {
    clientBusy.value = false;
  }
}

async function scanCard(): Promise<void> {
  if (!scanSupported()) {
    clientError.value =
      'Сканер QR недоступен в этом браузере — введите телефон покупателя вручную';
    return;
  }
  const value = await scanQr();
  if (!value) return;
  clientQuery.value = value;
  void searchClient();
}

async function clearClient(): Promise<void> {
  if (client.value && !(await leaveSaleIfNeeded())) return;
  client.value = null;
  clientProgress.value = null;
  clientError.value = '';
}

/** «Провести продажу» сразу после регистрации покупателя. */
function onRegisteredSell(card: Card): void {
  void selectClient(card);
  mode.value = 'sale';
}

async function exitRmk(): Promise<void> {
  if (navBusy.value || !(await leaveSaleIfNeeded())) return;
  logout();
  void router.push('/rmk/login');
}
</script>

<template>
  <div class="pos">
    <header class="pos-head">
      <div class="pos-brand">
        <span class="brand-mark" aria-hidden="true">Л</span>
        <span class="pos-brand-text">
          <b>Ло́я · РМК</b>
          <span>рабочее место кассира</span>
        </span>
      </div>

      <div class="pos-head-right">
        <RmkStorePicker
          :stores="stores"
          :model-value="storeId"
          @update:model-value="setStore"
        />
        <RmkAccountMenu
          v-if="auth.user"
          :name="auth.user.fullName"
          :role="roleLabel[auth.user.role] ?? auth.user.role"
          @logout="exitRmk"
        />
      </div>
    </header>

    <main class="pos-main">
      <div v-if="storeError" class="error-note" role="alert">
        {{ storeError }}
      </div>

      <nav class="mode-nav" aria-label="Режимы работы">
        <button
          v-for="item in MODES"
          :key="item.id"
          type="button"
          class="mode-btn"
          :class="{ on: mode === item.id }"
          :aria-pressed="mode === item.id"
          @click="setMode(item.id)"
        >
          <AppIcon :name="item.icon" :size="17" />
          {{ item.label }}
        </button>
      </nav>
      <p class="mode-hint">{{ modeHint }}</p>

      <RmkClientPanel
        v-if="mode !== 'create'"
        v-model:query="clientQuery"
        :client="client"
        :progress="clientProgress"
        :busy="clientBusy"
        :error="clientError"
        :context="mode === 'refund' ? 'refund' : 'sale'"
        @search="searchClient"
        @scan="scanCard"
        @reset="clearClient"
      />

      <RmkSaleWorkspace
        v-if="mode === 'sale' && client"
        :key="`sale-${client.member.id}`"
        ref="saleWorkspace"
        :client="client"
        :store-id="storeId"
        @finished="clearClient"
      />
      <RmkRefundWorkspace
        v-else-if="mode === 'refund' && client"
        :key="`refund-${client.member.id}`"
        :client="client"
      />
      <RmkRegisterPanel
        v-else-if="mode === 'create'"
        @sell="onRegisteredSell"
      />
    </main>
  </div>
</template>

<style scoped>
.pos {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--bg);
}

.pos-head {
  position: sticky;
  top: 0;
  z-index: 30;
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 10px 20px;
  background: rgba(255, 255, 255, 0.92);
  backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--separator);
  flex-wrap: wrap;
}

.pos-brand {
  display: flex;
  align-items: center;
  gap: 10px;
}
.pos-brand-text b {
  display: block;
  font-size: 15px;
  font-weight: 800;
  line-height: 1.15;
}
.pos-brand-text span {
  display: block;
  font-size: 11.5px;
  color: var(--ink-faint);
}

.pos-head-right {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.pos-main {
  flex: 1;
  width: 100%;
  max-width: 1220px;
  margin: 0 auto;
  padding: 20px 22px 56px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.mode-nav {
  display: flex;
  gap: 4px;
  align-self: flex-start;
  max-width: 100%;
  overflow-x: auto;
  background: var(--surface-subtle);
  border: 1px solid var(--separator);
  border-radius: var(--radius-md);
  padding: 5px;
}
.mode-btn {
  border: 0;
  background: transparent;
  min-height: 44px;
  padding: 6px 18px;
  border-radius: var(--radius-sm);
  color: var(--ink-soft);
  font-weight: 600;
  font-size: 14px;
  box-shadow: none;
}
.mode-btn:hover {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}
.mode-btn.on {
  background: var(--ink);
  color: #fff;
}

.mode-hint {
  margin: -8px 0 0 4px;
  font-size: 12.5px;
  color: var(--ink-faint);
}

@media (max-width: 720px) {
  .pos-head {
    padding: 8px 14px;
    gap: 10px;
  }
  .pos-main {
    padding: 14px 14px 40px;
  }
  .mode-nav {
    align-self: stretch;
  }
  .mode-btn {
    flex: 1;
    justify-content: center;
    padding-inline: 10px;
  }
}

@media (max-width: 480px) {
  .mode-nav {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    overflow: visible;
  }
  .mode-btn {
    min-width: 0;
    min-height: 58px;
    padding: 6px 2px;
    flex-direction: column;
    gap: 3px;
    white-space: normal;
    font-size: 12px;
    line-height: 1.2;
  }
}
</style>
