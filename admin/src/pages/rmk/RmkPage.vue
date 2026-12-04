<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRouter } from "vue-router";
import AppIcon from "../../components/AppIcon.vue";
import { api } from "../../api.js";
import { auth, logout } from "../../auth.js";
import { scanQr, scanSupported } from "./scan.js";

/* ------------------------------------------------------------------ */
/* Shared shapes                                                       */
/* ------------------------------------------------------------------ */

interface Store { id: string; name: string; city: string; status: string }
interface Card {
  member: {
    id: string;
    phone: string;
    lastName: string | null;
    firstName: string | null;
    middleName: string | null;
    status: string;
  };
  account: { id: string; balancePoints: number; status: string };
  identities: { provider: string }[];
}
interface Progress {
  tier: { name: string } | null;
  cashback: { percent: number } | null;
}
interface Product {
  id: string;
  name: string;
  groupName: string | null;
  minPriceMinor: number | null;
  salePriceMinor: number | null;
}
interface BasketLine {
  productId: string;
  name: string;
  unitPriceMinor: number;
  qty: number;
}
interface Purchase {
  id: string;
  purchasedAt: string;
  storeName: string;
  externalRef: string | null;
  amountMinor: number;
  accruedPoints: number;
  spentPoints: number;
  refundedAmountMinor: number;
  refundedPoints: number;
  refundableAmountMinor: number;
  refundablePoints: number;
  basket: { productId: string; qty: number; unitPriceMinor: number }[] | null;
  returnedQty: Record<string, number>;
}

const router = useRouter();
const roleLabel: Record<string, string> = {
  super_admin: "Суперадминистратор",
  tenant_admin: "Администратор сети",
  manager: "Менеджер",
  cashier: "Кассир",
};

/* ------------------------------------------------------------------ */
/* Workstation chrome: store picker + tabs                             */
/* ------------------------------------------------------------------ */

const STORE_KEY = "loyalty_rmk_store";
const stores = ref<Store[]>([]);
const storeId = ref(localStorage.getItem(STORE_KEY) ?? "");
const storeError = ref("");

const tab = ref<"create" | "sale" | "refund">("sale");

async function loadStores(): Promise<void> {
  try {
    stores.value = (await api.get<Store[]>("/v1/stores")).filter((s) => s.status === "active");
    if (!storeId.value && stores.value[0]) setStore(stores.value[0].id);
  } catch (e) {
    storeError.value = e instanceof Error ? e.message : "Не удалось загрузить магазины";
  }
}

function setStore(id: string): void {
  storeId.value = id;
  localStorage.setItem(STORE_KEY, id);
}

function exitRmk(): void {
  logout();
  void router.push("/rmk/login");
}

onMounted(loadStores);

/* Teyca behavior: leaving the «Продажа» tab cancels the sale. */
function switchTab(next: "create" | "sale" | "refund"): void {
  if (tab.value === "sale" && next !== "sale") resetSale();
  tab.value = next;
}

/* ------------------------------------------------------------------ */
/* Client lookup (Продажа)                                             */
/* ------------------------------------------------------------------ */

const clientQuery = ref("");
const client = ref<Card | null>(null);
const clientProgress = ref<Progress | null>(null);
const clientError = ref("");
const clientBusy = ref(false);
const clientMenuOpen = ref(false);

async function findClient(query: string): Promise<Card | null> {
  const trimmed = query.trim();
  if (trimmed.startsWith("http") || trimmed.includes("/")) {
    // A scanned or pasted card link — take the last UUID segment.
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(trimmed);
    if (uuid) return api.get<Card>(`/v1/members/${uuid[0]}`);
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return api.get<Card>(`/v1/members/${trimmed}`);
  }
  const digits = trimmed.replace(/\D/g, "");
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
  const phone = digits.length === 11 && digits.startsWith("8") ? `7${digits.slice(1)}` : digits;
  const found = await api.get<{ items: { id: string }[] }>(
    `/v1/members/search?phone=${encodeURIComponent(phone)}`,
  );
  if (!found.items[0]) return null;
  return api.get<Card>(`/v1/members/${found.items[0].id}`);
}

async function searchClient(): Promise<void> {
  clientError.value = "";
  clientBusy.value = true;
  try {
    const found = await findClient(clientQuery.value);
    if (!found) {
      clientError.value = "Покупатель не найден. Проверьте телефон или зарегистрируйте его во вкладке «Создать клиента»";
      return;
    }
    client.value = found;
    clientQuery.value = "";
    clientProgress.value = await api.get<Progress>(`/v1/ops/accounts/${found.member.id}/progress`);
    void loadGroups();
  } catch (e) {
    clientError.value = e instanceof Error ? e.message : "Ошибка поиска";
  } finally {
    clientBusy.value = false;
  }
}

async function scanCard(): Promise<void> {
  if (!scanSupported()) {
    clientError.value = "Сканер QR недоступен в этом браузере — введите телефон покупателя вручную";
    return;
  }
  const value = await scanQr();
  if (!value) return;
  clientQuery.value = value;
  void searchClient();
}

function backToSearch(): void {
  resetSale();
  clientMenuOpen.value = false;
}

function resetSale(): void {
  client.value = null;
  clientProgress.value = null;
  clientError.value = "";
  clientMenuOpen.value = false;
  saleMode.value = "amount";
  amountRub.value = "";
  receipt.value = "";
  basket.value = [];
  calculated.value = false;
  closeRedeem();
  saleResult.value = null;
}

function clientName(c: Card | null): string {
  if (!c) return "";
  return [c.member.lastName, c.member.firstName].filter(Boolean).join(" ") || "Без имени";
}

/* ------------------------------------------------------------------ */
/* Продажа: сумма или товары                                           */
/* ------------------------------------------------------------------ */

const saleMode = ref<"amount" | "items">("amount");
const amountRub = ref("");
const receipt = ref("");
const calculated = ref(false);
const saleBusy = ref(false);
const saleError = ref("");
const saleResult = ref<{ accrued: number; redeemed: number } | null>(null);

const groups = ref<string[]>([]);
const activeGroup = ref<string | null>(null);
const productSearch = ref("");
const products = ref<Product[]>([]);
const basket = ref<BasketLine[]>([]);

async function loadGroups(): Promise<void> {
  try {
    groups.value = (await api.get<{ groups: string[] }>("/v1/moysklad/products/groups")).groups;
  } catch {
    groups.value = [];
  }
}

async function loadProducts(): Promise<void> {
  const params = new URLSearchParams({ limit: "40" });
  if (activeGroup.value) params.set("group", activeGroup.value);
  if (productSearch.value.trim()) params.set("search", productSearch.value.trim());
  try {
    products.value = await api.get<Product[]>(`/v1/moysklad/products?${params.toString()}`);
  } catch {
    products.value = [];
  }
}

function pickGroup(group: string | null): void {
  activeGroup.value = group;
  void loadProducts();
}

function addToCart(product: Product): void {
  const price = product.salePriceMinor;
  if (!price) {
    saleError.value = `У товара «${product.name}» нет цены — продайте его «на сумму»`;
    return;
  }
  const line = basket.value.find((row) => row.productId === product.id);
  if (line) line.qty += 1;
  else basket.value.push({ productId: product.id, name: product.name, unitPriceMinor: price, qty: 1 });
  calculated.value = false;
}

function changeQty(line: BasketLine, delta: number): void {
  line.qty += delta;
  if (line.qty <= 0) basket.value = basket.value.filter((row) => row.productId !== line.productId);
  calculated.value = false;
}

function setQty(line: BasketLine, event: Event): void {
  const value = Number((event.target as HTMLInputElement).value);
  line.qty = Number.isFinite(value) && value > 0 ? Math.floor(value) : 1;
  calculated.value = false;
}

function removeLine(line: BasketLine): void {
  basket.value = basket.value.filter((row) => row.productId !== line.productId);
  calculated.value = false;
}

const basketTotalMinor = computed(() =>
  basket.value.reduce((sum, line) => sum + line.unitPriceMinor * line.qty, 0),
);

const saleAmountMinor = computed(() =>
  saleMode.value === "items" ? basketTotalMinor.value : Math.round(Number(amountRub.value || 0) * 100),
);

/** Server-side accrual preview: promotions and the tiered percent as they
 * will actually apply at commit (the old client-side estimate ignored
 * promotions and showed the pre-purchase tier percent). */
interface AccrualPreview {
  source: "promotion" | "rule";
  points: number;
  ruleType: string;
  capped: boolean;
  promotions: { promotionId: string; title: string; percent: number; points: number }[];
  percent: number | null;
}

const preview = ref<AccrualPreview | null>(null);

watch(calculated, (on) => {
  if (!on) preview.value = null;
});

async function calculate(): Promise<void> {
  saleError.value = "";
  if (saleAmountMinor.value <= 0) {
    saleError.value = saleMode.value === "items" ? "Добавьте товары в корзину" : "Введите сумму чека";
    return;
  }
  if (!storeId.value || !client.value) return;
  try {
    preview.value = await api.post<AccrualPreview>("/v1/ops/accruals/preview", {
      memberId: client.value.member.id,
      storeId: storeId.value,
      amountMinor: saleAmountMinor.value,
    });
    calculated.value = true;
  } catch (e) {
    calculated.value = false;
    saleError.value = e instanceof Error ? e.message : "Ошибка расчёта";
  }
}

/** Purchases must exist for refunds — amount sales get a generated ref. */
function externalRef(): string {
  return receipt.value.trim() || `РМК-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, "")}-${Math.random().toString(36).slice(2, 6)}`;
}

function basketPayload() {
  if (saleMode.value !== "items" || basket.value.length === 0) return undefined;
  return basket.value.map((line) => ({
    productId: line.productId,
    qty: line.qty,
    unitPriceMinor: line.unitPriceMinor,
  }));
}

/* ------------------------------------------------------------------ */
/* Продажа: списание бонусов + код подтверждения                       */
/* ------------------------------------------------------------------ */

const redeemOpen = ref(false);
const redeemPoints = ref("");
const redeemBusy = ref(false);
const redeemError = ref("");
const otpStage = ref<"amount" | "code">("amount");
const otpRequestId = ref("");
const otpCode = ref("");
const confirmedRequest = ref<{ id: string; pointsRequested: number } | null>(null);

function openRedeem(): void {
  saleError.value = "";
  if (!calculated.value) return;
  redeemOpen.value = true;
  otpStage.value = "amount";
  redeemPoints.value = "";
  redeemError.value = "";
  otpCode.value = "";
  confirmedRequest.value = null;
}

function closeRedeem(): void {
  if (confirmedRequest.value && !saleResult.value) {
    // The code was confirmed but the sale was not completed — cancel quietly.
    void api
      .post(`/v1/ops/redemptions/${confirmedRequest.value.id}/cancel`, { reason: "Кассир закрыл окно" })
      .catch(() => undefined);
  }
  redeemOpen.value = false;
  redeemError.value = "";
  otpCode.value = "";
  confirmedRequest.value = null;
}

async function sendCode(): Promise<void> {
  redeemError.value = "";
  const points = Number(redeemPoints.value);
  if (!Number.isFinite(points) || points <= 0) {
    redeemError.value = "Введите, сколько баллов списать";
    return;
  }
  redeemBusy.value = true;
  try {
    const request = await api.post<{ id: string; pointsRequested: number; expiresAt: string }>(
      "/v1/ops/redemptions",
      {
        memberId: client.value?.member.id,
        storeId: storeId.value,
        purchaseAmountMinor: saleAmountMinor.value,
        pointsRequested: points,
        basket: basketPayload(),
      },
    );
    otpRequestId.value = request.id;
    otpStage.value = "code";
  } catch (e) {
    redeemError.value = e instanceof Error ? e.message : "Не удалось отправить код";
  } finally {
    redeemBusy.value = false;
  }
}

async function resendCode(): Promise<void> {
  try {
    await api.post(`/v1/ops/redemptions/${otpRequestId.value}/resend`);
  } catch (e) {
    redeemError.value = e instanceof Error ? e.message : "Повтор не удался";
  }
}

async function confirmCode(): Promise<void> {
  redeemError.value = "";
  redeemBusy.value = true;
  try {
    await api.post(`/v1/ops/redemptions/${otpRequestId.value}/confirm`, { code: otpCode.value.trim() });
    confirmedRequest.value = { id: otpRequestId.value, pointsRequested: Number(redeemPoints.value) };
    redeemOpen.value = false;
    await completeSale();
  } catch (e) {
    redeemError.value = e instanceof Error ? e.message : "Неверный код";
  } finally {
    redeemBusy.value = false;
  }
}

/* ------------------------------------------------------------------ */
/* Проведение продажи                                                  */
/* ------------------------------------------------------------------ */

async function completeSale(): Promise<void> {
  saleError.value = "";
  saleBusy.value = true;
  try {
    const result = await api.post<{ points: number }>("/v1/ops/accruals", {
      memberId: client.value?.member.id,
      storeId: storeId.value,
      amountMinor: saleAmountMinor.value,
      externalRef: externalRef(),
      basket: basketPayload(),
      ...(confirmedRequest.value ? { redemptionRequestId: confirmedRequest.value.id } : {}),
    });
    saleResult.value = {
      accrued: result.points,
      redeemed: confirmedRequest.value?.pointsRequested ?? 0,
    };
    // Drop the spent-points compensation target so closing can't cancel it.
    confirmedRequest.value = null;
  } catch (e) {
    saleError.value = e instanceof Error ? e.message : "Не удалось провести продажу";
  } finally {
    saleBusy.value = false;
  }
}

function runSaleWithoutRedeem(): void {
  confirmedRequest.value = null;
  void completeSale();
}

function newSale(): void {
  resetSale();
}

/* ------------------------------------------------------------------ */
/* Создать клиента                                                     */
/* ------------------------------------------------------------------ */

const newPhone = ref("");
const newLastName = ref("");
const newFirstName = ref("");
const creatingClient = ref(false);
const createClientError = ref("");
const createdClient = ref<Card | null>(null);
const createdWelcome = ref(0);

async function createClient(): Promise<void> {
  createClientError.value = "";
  creatingClient.value = true;
  createdClient.value = null;
  createdWelcome.value = 0;
  try {
    const created = await api.post<Card>("/v1/members", {
      phone: newPhone.value,
      ...(newFirstName.value.trim() ? { firstName: newFirstName.value.trim() } : {}),
      ...(newLastName.value.trim() ? { lastName: newLastName.value.trim() } : {}),
    });
    createdClient.value = await api.get<Card>(`/v1/members/${created.member.id}`);
    createdWelcome.value = createdClient.value.account.balancePoints;
    newPhone.value = "";
    newLastName.value = "";
    newFirstName.value = "";
  } catch (e) {
    createClientError.value = e instanceof Error ? e.message : "Ошибка регистрации";
  } finally {
    creatingClient.value = false;
  }
}

/* ------------------------------------------------------------------ */
/* Возврат                                                             */
/* ------------------------------------------------------------------ */

const productNames = ref<Map<string, string>>(new Map());

async function loadProductNames(): Promise<void> {
  if (productNames.value.size > 0) return;
  try {
    const list = await api.get<{ id: string; name: string }[]>("/v1/moysklad/products?limit=100");
    productNames.value = new Map(list.map((product) => [product.id, product.name]));
  } catch {
    /* names stay as short ids */
  }
}

function productName(id: string): string {
  return productNames.value.get(id) ?? `Товар ${id.slice(0, 8)}`;
}

const refundQuery = ref("");
const refundClient = ref<Card | null>(null);
const refundBusy = ref(false);
const refundError = ref("");
const refundStage = ref<"client" | "list">("client");
const purchases = ref<Purchase[]>([]);
const selectedPurchase = ref<Purchase | null>(null);
const refundMode = ref<"amount" | "items">("amount");
const refundAmountRub = ref("");
const refundQty = ref<Record<string, number>>({});
const refundReason = ref("");
const refundSending = ref(false);
const refundResult = ref<{ amountMinor: number; pointsReversed: number; pointsReturned: number } | null>(null);

async function findRefundClient(): Promise<void> {
  refundError.value = "";
  refundBusy.value = true;
  try {
    const found = await findClient(refundQuery.value);
    if (!found) {
      refundError.value = "Покупатель не найден";
      return;
    }
    refundClient.value = found;
    refundQuery.value = "";
    void loadProductNames();
    const list = await api.get<{ items: Purchase[] }>(
      `/v1/ops/accounts/${found.member.id}/purchases?limit=30`,
    );
    purchases.value = list.items;
    refundStage.value = "list";
  } catch (e) {
    refundError.value = e instanceof Error ? e.message : "Ошибка поиска";
  } finally {
    refundBusy.value = false;
  }
}

function choosePurchase(purchase: Purchase): void {
  selectedPurchase.value = purchase;
  refundMode.value = purchase.basket?.length ? "items" : "amount";
  refundAmountRub.value = "";
  refundQty.value = {};
  refundReason.value = "";
  refundResult.value = null;
  refundError.value = "";
}

const refundLinesPayload = computed(() => {
  if (!selectedPurchase.value?.basket) return undefined;
  const lines = selectedPurchase.value.basket
    .map((line) => ({ productId: line.productId, qty: refundQty.value[line.productId] ?? 0 }))
    .filter((line) => line.qty > 0);
  return lines.length > 0 ? lines : undefined;
});

const refundAmountValueMinor = computed(() => {
  if (refundMode.value === "items" || !selectedPurchase.value) return 0;
  return Math.round(Number(refundAmountRub.value || 0) * 100);
});

async function submitRefund(): Promise<void> {
  refundError.value = "";
  if (!selectedPurchase.value) return;
  if (refundReason.value.trim().length < 5) {
    refundError.value = "Укажите причину возврата (минимум 5 символов)";
    return;
  }
  refundSending.value = true;
  try {
    const result = await api.post<{
      refund: { amountMinor: number; pointsReversed: number; pointsReturned: number };
    }>(`/v1/ops/purchases/${selectedPurchase.value.id}/refund`, {
      ...(refundMode.value === "items"
        ? { lines: refundLinesPayload.value }
        : { amountMinor: refundAmountValueMinor.value }),
      reason: refundReason.value.trim(),
    });
    refundResult.value = result.refund;
    // Refresh the list behind the dialog.
    const list = await api.get<{ items: Purchase[] }>(
      `/v1/ops/accounts/${refundClient.value?.member.id}/purchases?limit=30`,
    );
    purchases.value = list.items;
  } catch (e) {
    refundError.value = e instanceof Error ? e.message : "Не удалось оформить возврат";
  } finally {
    refundSending.value = false;
  }
}

function fmtRub(minor: number): string {
  return `${(minor / 100).toLocaleString("ru-RU", { maximumFractionDigits: 0 })} ₽`;
}

function fmtDay(value: string): string {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}

onBeforeUnmount(() => {
  // Leaving the workstation with a confirmed, uncompleted redemption — cancel.
  if (confirmedRequest.value) {
    void api
      .post(`/v1/ops/redemptions/${confirmedRequest.value.id}/cancel`, { reason: "Выход из РМК" })
      .catch(() => undefined);
  }
});
</script>

<template>
  <div class="rmk">
    <header class="rmk-top">
      <div class="rmk-brand">
        <span class="brand-mark" aria-hidden="true">Л</span>
        <span><b>Ло́я · РМК</b><span>{{ stores.find((s) => s.id === storeId)?.name ?? "магазин не выбран" }}</span></span>
      </div>

      <select
        class="rmk-store"
        aria-label="Магазин"
        :value="storeId"
        @change="setStore(($event.target as HTMLSelectElement).value)"
      >
        <option v-for="store in stores" :key="store.id" :value="store.id">
          {{ store.city }} · {{ store.name }}
        </option>
      </select>

      <nav class="rmk-tabs" role="tablist" aria-label="Операции кассира">
        <button type="button" class="rmk-tab" :class="{ on: tab === 'create' }" role="tab" :aria-selected="tab === 'create'" @click="switchTab('create')">Создать клиента</button>
        <button type="button" class="rmk-tab" :class="{ on: tab === 'sale' }" role="tab" :aria-selected="tab === 'sale'" @click="switchTab('sale')">Продажа</button>
        <button type="button" class="rmk-tab" :class="{ on: tab === 'refund' }" role="tab" :aria-selected="tab === 'refund'" @click="switchTab('refund')">Возврат</button>
      </nav>

      <div class="rmk-user">
        <span v-if="auth.user">{{ auth.user.fullName }} · {{ roleLabel[auth.user.role] ?? auth.user.role }}</span>
        <button type="button" class="ghost sm" @click="exitRmk">Выйти</button>
      </div>
    </header>

    <div v-if="storeError" class="error-note" role="alert">{{ storeError }}</div>

    <!-- ==================== Создать клиента ==================== -->
    <section v-if="tab === 'create'" class="rmk-body">
      <form class="panel rmk-narrow" @submit.prevent="createClient">
        <div class="panel-head">
          <div>
            <h2>Регистрация покупателя</h2>
            <p>личность подтверждает кассир — код по СМС не требуется</p>
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="c-last">Фамилия</label>
            <input id="c-last" v-model="newLastName" autocomplete="off" />
          </div>
          <div class="field">
            <label for="c-first">Имя</label>
            <input id="c-first" v-model="newFirstName" autocomplete="off" />
          </div>
        </div>
        <div class="field">
          <label for="c-phone">Телефон</label>
          <input id="c-phone" v-model="newPhone" placeholder="+7 900 000-00-00" required />
        </div>
        <div v-if="createClientError" class="error-note" role="alert">{{ createClientError }}</div>
        <button type="submit" :disabled="creatingClient || !newPhone">
          {{ creatingClient ? "Создаём…" : "Создать" }}
        </button>
      </form>

      <div v-if="createdClient" class="panel rmk-narrow">
        <div class="panel-head">
          <div>
            <h2>Покупатель зарегистрирован</h2>
            <p>{{ clientName(createdClient) }} · {{ createdClient.member.phone }}</p>
          </div>
        </div>
        <div class="balance-hero" style="font-size: 34px;">
          {{ createdClient.account.balancePoints.toLocaleString("ru-RU") }}
        </div>
        <p class="muted" style="font-size: 13px;">
          баллов на счёте
          <template v-if="createdWelcome > 0">— приветственные бонусы начислены</template>
        </p>
      </div>
    </section>

    <!-- ==================== Продажа ==================== -->
    <section v-else-if="tab === 'sale'" class="rmk-body">
      <!-- Шаг 1: поиск покупателя -->
      <template v-if="!client && !saleResult">
        <div class="panel rmk-narrow">
          <div class="panel-head">
            <div>
              <h2>Найдите покупателя</h2>
              <p>номер телефона или карты покупателя</p>
            </div>
          </div>
          <div class="rmk-search">
            <input
              v-model="clientQuery"
              placeholder="Телефон, № карты или QR-ссылка"
              aria-label="Телефон, номер карты или QR-ссылка покупателя"
              @keydown.enter="searchClient"
            />
            <button type="button" class="icon-btn" :disabled="clientBusy" aria-label="Найти" @click="searchClient">
              <AppIcon name="search" :size="18" />
            </button>
            <button type="button" class="ghost" @click="scanCard">
              <AppIcon name="user" :size="15" />
              Отсканировать карту
            </button>
          </div>
          <div v-if="clientError" class="error-note" role="alert">{{ clientError }}</div>
        </div>
      </template>

      <!-- Итог продажи -->
      <template v-else-if="saleResult && client">
        <div class="panel rmk-narrow rmk-done">
          <div class="panel-head">
            <div>
              <h2>Продажа проведена</h2>
              <p>{{ clientName(client) }} · {{ client.member.phone }}</p>
            </div>
            <span class="chip active">чек закрыт</span>
          </div>
          <div class="rmk-done-rows">
            <div v-if="saleResult.redeemed" class="stat-line">
              <span class="label">Списано баллов</span>
              <span class="value num">{{ saleResult.redeemed.toLocaleString("ru-RU") }}</span>
            </div>
            <div class="stat-line">
              <span class="label">Начислено баллов</span>
              <span class="value num" style="color: var(--ok);">+{{ saleResult.accrued.toLocaleString("ru-RU") }}</span>
            </div>
            <div class="stat-line">
              <span class="label">Сумма чека</span>
              <span class="value num">{{ fmtRub(saleAmountMinor) }}</span>
            </div>
          </div>
          <button type="button" @click="newSale">Новая продажа</button>
        </div>
      </template>

      <!-- Шаг 2: продажа выбранному покупателю -->
      <template v-else-if="client">
        <div class="rmk-client panel">
          <div style="display: flex; align-items: center; gap: 12px; min-width: 0;">
            <span class="avatar" aria-hidden="true">{{ (clientName(client)[0] ?? "?").toUpperCase() }}</span>
            <div style="min-width: 0;">
              <b>{{ clientName(client) }}</b>
              <div class="mono muted" style="font-size: 12.5px;">{{ client.member.phone }}</div>
            </div>
          </div>
          <div class="rmk-client-stats">
            <div class="rmk-stat">
              <span>Бонусы</span>
              <b class="num">{{ client.account.balancePoints.toLocaleString("ru-RU") }}</b>
            </div>
            <div class="rmk-stat">
              <span>Кешбэк</span>
              <b class="num">{{ clientProgress?.cashback?.percent ?? "—" }}%</b>
            </div>
            <div class="rmk-stat">
              <span>Статус</span>
              <b>{{ clientProgress?.tier?.name ?? "—" }}</b>
            </div>
          </div>
          <div style="position: relative;">
            <button type="button" class="ghost sm" @click="clientMenuOpen = !clientMenuOpen">Подробнее</button>
            <div v-if="clientMenuOpen" class="notif-pop" style="right: 0;">
              <button type="button" class="pop-link" @click="backToSearch">
                <AppIcon name="refresh" :size="15" />
                Вернуться к поиску клиента
              </button>
            </div>
          </div>
        </div>

        <div class="rmk-sale">
          <!-- Товары -->
          <div v-if="saleMode === 'items'" class="rmk-catalog">
            <aside class="rmk-groups">
              <button
                type="button"
                class="rmk-group"
                :class="{ on: activeGroup === null }"
                @click="pickGroup(null)"
              >
                Все товары
              </button>
              <button
                v-for="group in groups"
                :key="group"
                type="button"
                class="rmk-group"
                :class="{ on: activeGroup === group }"
                @click="pickGroup(group)"
              >
                {{ group }}
              </button>
            </aside>

            <div class="rmk-products">
              <div class="toolbar">
                <input
                  v-model="productSearch"
                  placeholder="Поиск товаров"
                  aria-label="Поиск товаров"
                  style="flex: 1;"
                  @input="loadProducts"
                  @keydown.enter="loadProducts"
                />
                <button type="button" class="ghost" @click="loadProducts">
                  <AppIcon name="search" :size="15" />
                </button>
              </div>
              <div class="rmk-product-grid">
                <button
                  v-for="product in products"
                  :key="product.id"
                  type="button"
                  class="rmk-product"
                  @click="addToCart(product)"
                >
                  <b>{{ product.name }}</b>
                  <span class="num muted">{{ product.salePriceMinor ? fmtRub(product.salePriceMinor) : "нет цены" }}</span>
                </button>
              </div>
              <div v-if="!products.length" class="empty">
                <span class="empty-icon"><AppIcon name="inbox" :size="18" /></span>
                Товары не найдены — проверьте синхронизацию каталога
              </div>
            </div>
          </div>

          <!-- Корзина / сумма -->
          <div class="rmk-cart panel">
            <div class="panel-head">
              <div>
                <h2>Чек</h2>
                <p>{{ saleMode === "items" ? "по товарам" : "продажа на сумму" }}</p>
              </div>
              <div class="rmk-mode">
                <button type="button" :class="{ on: saleMode === 'amount' }" @click="saleMode = 'amount'; calculated = false">на сумму</button>
                <button type="button" :class="{ on: saleMode === 'items' }" @click="saleMode = 'items'; calculated = false; void loadProducts()">по товарам</button>
              </div>
            </div>

            <template v-if="saleMode === 'amount'">
              <div class="field">
                <label for="sale-amount">Сумма чека, ₽</label>
                <input
                  id="sale-amount"
                  v-model="amountRub"
                  inputmode="decimal"
                  class="num rmk-amount"
                  placeholder="0"
                  @keydown.enter="calculate"
                  @input="calculated = false"
                />
              </div>
              <div class="field">
                <label for="sale-receipt">Номер чека (необязательно)</label>
                <input id="sale-receipt" v-model="receipt" autocomplete="off" />
              </div>
            </template>

            <template v-else>
              <table v-if="basket.length" class="list">
                <thead>
                  <tr><th>Товар</th><th style="text-align: right;">Кол-во</th><th style="text-align: right;">Сумма</th><th></th></tr>
                </thead>
                <tbody>
                  <tr v-for="line in basket" :key="line.productId">
                    <td style="min-width: 0;">{{ line.name }}</td>
                    <td style="text-align: right;">
                      <span class="qty">
                        <button type="button" aria-label="Меньше" @click="changeQty(line, -1)">−</button>
                        <input
                          :value="line.qty"
                          inputmode="numeric"
                          aria-label="Количество"
                          @change="setQty(line, $event)"
                        />
                        <button type="button" aria-label="Больше" @click="changeQty(line, 1)">+</button>
                      </span>
                    </td>
                    <td class="num" style="text-align: right; white-space: nowrap;">{{ fmtRub(line.unitPriceMinor * line.qty) }}</td>
                    <td style="text-align: right;">
                      <button type="button" class="icon-btn" aria-label="Убрать" @click="removeLine(line)">
                        <AppIcon name="x" :size="14" />
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
              <div v-else class="empty">
                <span class="empty-icon"><AppIcon name="inbox" :size="18" /></span>
                Корзина пуста — выберите товары слева
              </div>
            </template>

            <div v-if="saleAmountMinor > 0" class="rmk-total">
              <span>Итого</span>
              <b class="num">{{ fmtRub(saleAmountMinor) }}</b>
            </div>

            <div v-if="calculated && preview" class="rmk-calc">
              <div v-for="promo in preview.promotions" :key="promo.promotionId" class="stat-line">
                <span class="label"><AppIcon name="tag" :size="15" /> Акция «{{ promo.title }}» · {{ promo.percent }}%</span>
                <span class="value num" style="color: var(--ok);">+{{ promo.points.toLocaleString("ru-RU") }} б.</span>
              </div>
              <div v-if="preview.source === 'rule'" class="stat-line">
                <span class="label"><AppIcon name="trendingUp" :size="15" /> Кешбэк {{ preview.percent ?? 0 }}%</span>
                <span class="value num" style="color: var(--ok);">+{{ preview.points.toLocaleString("ru-RU") }} б.</span>
              </div>
              <div v-else class="stat-line">
                <span class="label"><AppIcon name="trendingUp" :size="15" /> Итого начислим</span>
                <span class="value num" style="color: var(--ok);">
                  +{{ preview.points.toLocaleString("ru-RU") }} б.<template v-if="preview.capped"> (не больше суммы чека)</template>
                </span>
              </div>
            </div>

            <div v-if="saleError" class="error-note" role="alert">{{ saleError }}</div>

            <div class="rmk-actions">
              <button type="button" class="ghost" :disabled="saleBusy" @click="calculate">Рассчитать</button>
              <template v-if="calculated">
                <button type="button" :disabled="saleBusy" @click="openRedeem">
                  <AppIcon name="wallet" :size="15" />
                  Списать бонусы
                </button>
                <button type="button" class="rmk-primary" :disabled="saleBusy" @click="runSaleWithoutRedeem">
                  Провести продажу без списания бонусов
                </button>
              </template>
            </div>
          </div>
        </div>
      </template>
    </section>

    <!-- ==================== Возврат ==================== -->
    <section v-else class="rmk-body">
      <template v-if="refundStage === 'client'">
        <div class="panel rmk-narrow">
          <div class="panel-head">
            <div>
              <h2>Возврат: найдите покупателя</h2>
              <p>затем выберите чек и сумму возврата</p>
            </div>
          </div>
          <div class="rmk-search">
            <input
              v-model="refundQuery"
              placeholder="7 900 000-00-00"
              aria-label="Телефон покупателя"
              @keydown.enter="findRefundClient"
            />
            <button type="button" class="icon-btn" :disabled="refundBusy" aria-label="Найти" @click="findRefundClient">
              <AppIcon name="search" :size="18" />
            </button>
          </div>
          <div v-if="refundError" class="error-note" role="alert">{{ refundError }}</div>
        </div>
      </template>

      <template v-else>
        <div class="rmk-client panel">
          <div style="display: flex; align-items: center; gap: 12px; min-width: 0;">
            <span class="avatar" aria-hidden="true">{{ (clientName(refundClient)[0] ?? "?").toUpperCase() }}</span>
            <div style="min-width: 0;">
              <b>{{ clientName(refundClient) }}</b>
              <div class="mono muted" style="font-size: 12.5px;">{{ refundClient?.member.phone }}</div>
            </div>
          </div>
          <span class="chip active">возврат</span>
        </div>

        <div v-if="!selectedPurchase" class="panel">
          <div class="panel-head">
            <div>
              <h2>Покупки</h2>
              <p>выберите чек для возврата</p>
            </div>
          </div>
          <div class="table-wrap" v-if="purchases.length">
            <table class="list">
              <thead>
                <tr><th>Когда</th><th>Магазин</th><th>Чек</th><th style="text-align: right;">Сумма</th><th style="text-align: right;">Баллы</th><th style="text-align: right;">Возвращено</th><th></th></tr>
              </thead>
              <tbody>
                <tr v-for="purchase in purchases" :key="purchase.id">
                  <td class="muted" style="white-space: nowrap;">{{ fmtDay(purchase.purchasedAt) }}</td>
                  <td>{{ purchase.storeName }}</td>
                  <td class="mono muted">{{ purchase.externalRef ?? "—" }}</td>
                  <td class="num" style="text-align: right;">{{ fmtRub(purchase.amountMinor) }}</td>
                  <td class="num" style="text-align: right;">+{{ purchase.accruedPoints }}<template v-if="purchase.spentPoints"> / −{{ purchase.spentPoints }}</template></td>
                  <td class="num muted" style="text-align: right;">
                    {{ purchase.refundedAmountMinor ? fmtRub(purchase.refundedAmountMinor) : "—" }}
                  </td>
                  <td style="text-align: right;">
                    <button
                      type="button"
                      :disabled="purchase.refundableAmountMinor <= 0"
                      @click="choosePurchase(purchase)"
                    >
                      Выбрать
                    </button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else class="empty">
            <span class="empty-icon"><AppIcon name="inbox" :size="18" /></span>
            Покупок не найдено
          </div>
        </div>

        <div v-else class="panel rmk-refund">
          <div class="panel-head">
            <div>
              <h2>Возврат чека от {{ fmtDay(selectedPurchase.purchasedAt) }}</h2>
              <p>{{ fmtRub(selectedPurchase.amountMinor) }} · можно вернуть ещё {{ fmtRub(selectedPurchase.refundableAmountMinor) }}</p>
            </div>
            <button type="button" class="ghost sm" @click="selectedPurchase = null; refundResult = null">К списку чеков</button>
          </div>

          <div v-if="refundResult" class="ok-note" role="status">
            <AppIcon name="check" :size="15" />
            Возврат оформлен: {{ fmtRub(refundResult.amountMinor) }} · откат начисления −{{ refundResult.pointsReversed }} б.
            <template v-if="refundResult.pointsReturned"> · возврат списанных +{{ refundResult.pointsReturned }} б.</template>
          </div>

          <template v-else>
            <div class="rmk-mode" v-if="selectedPurchase.basket?.length">
              <button type="button" :class="{ on: refundMode === 'items' }" @click="refundMode = 'items'">по товарам</button>
              <button type="button" :class="{ on: refundMode === 'amount' }" @click="refundMode = 'amount'">на сумму</button>
            </div>

            <template v-if="refundMode === 'items' && selectedPurchase.basket?.length">
              <table class="list">
                <thead>
                  <tr><th>Товар</th><th style="text-align: right;">Куплено</th><th style="text-align: right;">Доступно к возврату</th><th style="text-align: right;">Возвращаем</th></tr>
                </thead>
                <tbody>
                  <tr v-for="line in selectedPurchase.basket" :key="line.productId">
                    <td style="min-width: 0;">{{ productName(line.productId) }}</td>
                    <td class="num" style="text-align: right;">{{ line.qty }} × {{ fmtRub(line.unitPriceMinor) }}</td>
                    <td class="num muted" style="text-align: right;">{{ line.qty - (selectedPurchase.returnedQty[line.productId] ?? 0) }}</td>
                    <td style="text-align: right;">
                      <span class="qty">
                        <button type="button" aria-label="Меньше" @click="refundQty[line.productId] = Math.max(0, (refundQty[line.productId] ?? 0) - 1)">−</button>
                        <input
                          :value="refundQty[line.productId] ?? 0"
                          inputmode="numeric"
                          aria-label="Сколько вернуть"
                          @change="refundQty[line.productId] = Math.max(0, Math.min(line.qty - (selectedPurchase.returnedQty[line.productId] ?? 0), Math.floor(Number(($event.target as HTMLInputElement).value) || 0)))"
                        />
                        <button
                          type="button"
                          aria-label="Больше"
                          @click="refundQty[line.productId] = Math.min(line.qty - (selectedPurchase.returnedQty[line.productId] ?? 0), (refundQty[line.productId] ?? 0) + 1)"
                        >
                          +
                        </button>
                      </span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </template>

            <template v-else>
              <div class="field">
                <label for="refund-amount">Сумма возврата, ₽ (не более {{ fmtRub(selectedPurchase.refundableAmountMinor) }})</label>
                <input
                  id="refund-amount"
                  v-model="refundAmountRub"
                  inputmode="decimal"
                  class="num rmk-amount"
                  placeholder="0"
                />
              </div>
            </template>

            <div class="field">
              <label for="refund-reason">Причина возврата</label>
              <input id="refund-reason" v-model="refundReason" placeholder="Например: брак, отказ покупателя" />
            </div>

            <div v-if="refundError" class="error-note" role="alert">{{ refundError }}</div>
            <button
              type="button"
              class="rmk-primary"
              :disabled="refundSending || (!refundLinesPayload && refundAmountValueMinor <= 0)"
              @click="submitRefund"
            >
              {{ refundSending ? "Оформляем…" : "Возврат" }}
            </button>
          </template>
        </div>
      </template>
    </section>

    <!-- Окно списания бонусов -->
    <div v-if="redeemOpen" class="drawer-backdrop" @click.self="closeRedeem">
      <div class="drawer rmk-redeem" role="dialog" aria-label="Списание бонусов">
        <header>
          <b>Списание бонусов</b>
          <button type="button" class="icon-btn" aria-label="Закрыть" @click="closeRedeem">
            <AppIcon name="x" :size="16" />
          </button>
        </header>

        <template v-if="otpStage === 'amount'">
          <p class="muted" style="font-size: 13px; margin: 0 0 10px;">
            Доступно: <b class="num">{{ client?.account.balancePoints.toLocaleString("ru-RU") }}</b> баллов.
            Код подтверждения придёт покупателю в Telegram.
          </p>
          <div class="field">
            <label for="redeem-points">Сколько баллов списать</label>
            <input id="redeem-points" v-model="redeemPoints" inputmode="numeric" class="num rmk-amount" placeholder="0" />
          </div>
          <div v-if="redeemError" class="error-note" role="alert">{{ redeemError }}</div>
          <button type="button" class="rmk-primary" :disabled="redeemBusy" @click="sendCode">
            {{ redeemBusy ? "Отправляем…" : "Отправить код и списать бонусы" }}
          </button>
        </template>

        <template v-else>
          <p class="muted" style="font-size: 13px; margin: 0 0 10px;">
            Покупатель получил код на <b>{{ redeemPoints }}</b> баллов. Введите код из его сообщения.
          </p>
          <div class="field">
            <label for="otp">Код подтверждения</label>
            <input
              id="otp"
              v-model="otpCode"
              class="mono rmk-otp"
              placeholder="000000"
              maxlength="6"
              inputmode="numeric"
              autocomplete="one-time-code"
              @keydown.enter="confirmCode"
            />
          </div>
          <div v-if="redeemError" class="error-note" role="alert">{{ redeemError }}</div>
          <div class="row-actions">
            <button type="button" class="ghost" @click="resendCode">Отправить код повторно</button>
            <button type="button" class="rmk-primary" :disabled="redeemBusy || otpCode.trim().length < 4" @click="confirmCode">
              {{ redeemBusy ? "Проверяем…" : "Подтвердить списание" }}
            </button>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
