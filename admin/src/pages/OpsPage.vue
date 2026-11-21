<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";

interface Store { id: string; name: string; city: string; address: string }
interface MemberHit { id: string; phone: string; lastName: string | null; firstName: string | null }
interface Card {
  member: MemberHit & { status: string };
  account: { id: string; balancePoints: number; status: string };
}
interface CatalogProduct {
  id: string;
  name: string;
  article: string | null;
  minPriceMinor: number | null;
  salePriceMinor: number | null;
}
interface BasketDraft { productId: string; qty: string; price: string }

const stores = ref<Store[]>([]);
const catalog = ref<CatalogProduct[]>([]);
const error = ref("");
const note = ref("");

const phone = ref("");
const card = ref<Card | null>(null);
const storeId = ref("");

const amount = ref<string>("");
const receipt = ref("");
const accrualBusy = ref(false);
const accrualResult = ref<{ points: number; replay: boolean } | null>(null);

const redeemPoints = ref<string>("");
const redeemBusy = ref(false);
const requestId = ref("");
const requestExpires = ref("");
const confirmCode = ref("");
const confirmBusy = ref(false);
const confirmedBalance = ref<number | null>(null);
const basket = ref<BasketDraft[]>([]);
const catalogUnavailable = ref(false);

const catalogById = computed(() =>
  new Map(catalog.value.map((product) => [product.id, product]),
));

/** Client-side preview of the server's minimum-price cap, in points. */
const minPriceMax = computed<number | null>(() => {
  const lines = filledBasket();
  if (lines.length === 0) return null;
  let cap = 0;
  for (const line of lines) {
    const product = catalogById.value.get(line.productId);
    if (!product?.minPriceMinor) continue;
    const headroom = line.unitPriceMinor - product.minPriceMinor;
    if (headroom > 0) cap += Math.floor((headroom * line.qty) / 100);
  }
  return cap;
});

function filledBasket(): { productId: string; qty: number; unitPriceMinor: number }[] {
  return basket.value
    .map((line) => ({
      productId: line.productId,
      qty: Math.max(0, Math.floor(Number(line.qty.replace(",", ".")) || 0)),
      unitPriceMinor: Math.round(Number(line.price.replace(",", ".")) * 100) || 0,
    }))
    .filter((line) => line.productId && line.qty > 0 && line.unitPriceMinor > 0);
}

onMounted(async () => {
  try {
    stores.value = await api.get<Store[]>("/v1/stores");
    if (stores.value.length > 0) storeId.value = stores.value[0].id;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Не удалось загрузить магазины";
  }
  try {
    catalog.value = await api.get<CatalogProduct[]>("/v1/moysklad/products?limit=100");
  } catch {
    // Without a synced catalog the basket check is simply unavailable.
    catalogUnavailable.value = true;
  }
});

function resetFlow(): void {
  card.value = null;
  phone.value = "";
  accrualResult.value = null;
  redeemPoints.value = "";
  requestId.value = "";
  confirmCode.value = "";
  confirmedBalance.value = null;
  amount.value = "";
  receipt.value = "";
}

async function findMember(): Promise<void> {
  error.value = "";
  note.value = "";
  accrualResult.value = null;
  requestId.value = "";
  confirmCode.value = "";
  confirmedBalance.value = null;
  card.value = null;
  if (!phone.value.trim()) return;
  try {
    const found = await api.get<{ items: MemberHit[] }>(
      `/v1/members/search?phone=${encodeURIComponent(phone.value.trim())}`,
    );
    if (found.items.length === 0) {
      error.value = "Покупатель с таким телефоном не найден. Зарегистрируйте его на странице «Покупатели».";
      return;
    }
    card.value = await api.get<Card>(`/v1/members/${found.items[0].id}`);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка поиска";
  }
}

async function accrue(): Promise<void> {
  if (!card.value) return;
  error.value = "";
  note.value = "";
  accrualBusy.value = true;
  try {
    const result = await api.post<{ points: number; replay: boolean }>("/v1/ops/accruals", {
      memberId: card.value.member.id,
      storeId: storeId.value,
      amountMinor: Math.round(Number(amount.value.replace(",", ".")) * 100),
      ...(receipt.value.trim() ? { externalRef: receipt.value.trim() } : {}),
    });
    accrualResult.value = result;
    card.value = await api.get<Card>(`/v1/members/${card.value.member.id}`);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка начисления";
  } finally {
    accrualBusy.value = false;
  }
}

async function requestRedemption(): Promise<void> {
  if (!card.value) return;
  error.value = "";
  note.value = "";
  confirmedBalance.value = null;
  redeemBusy.value = true;
  try {
    const lines = filledBasket();
    const request = await api.post<{
      id: string;
      expiresAt: string;
      pointsRequested: number;
      minPriceCapPoints: number | null;
    }>("/v1/ops/redemptions", {
      memberId: card.value.member.id,
      storeId: storeId.value,
      purchaseAmountMinor: Math.round(Number(amount.value.replace(",", ".")) * 100),
      pointsRequested: Number(redeemPoints.value),
      ...(lines.length > 0
        ? { basket: lines.map((line) => ({ ...line })) }
        : {}),
    });
    requestId.value = request.id;
    requestExpires.value = new Date(request.expiresAt).toLocaleTimeString("ru-RU", { timeStyle: "short" });
    note.value = `Код подтверждения отправлен покупателю. Заявка действует до ${requestExpires.value}.`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка создания заявки";
  } finally {
    redeemBusy.value = false;
  }
}

async function confirmRedemption(): Promise<void> {
  error.value = "";
  confirmBusy.value = true;
  try {
    const result = await api.post<{ status: string; balanceAfter: number }>(
      `/v1/ops/redemptions/${requestId.value}/confirm`,
      { code: confirmCode.value.trim() },
    );
    confirmedBalance.value = result.balanceAfter;
    note.value = "Списание подтверждено покупателем.";
    requestId.value = "";
    if (card.value) {
      card.value = await api.get<Card>(`/v1/members/${card.value.member.id}`);
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка подтверждения";
  } finally {
    confirmBusy.value = false;
  }
}

async function resendCode(): Promise<void> {
  error.value = "";
  try {
    await api.post(`/v1/ops/redemptions/${requestId.value}/resend`);
    note.value = "Новый код отправлен покупателю.";
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка отправки";
  }
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Операции</h1>
      <p>начисление и списание баллов</p>
    </div>

    <div v-if="error" class="error-note" role="alert">{{ error }}</div>
    <div v-if="note" class="ok-note">{{ note }}</div>

    <div class="panel" style="margin-bottom: 20px;">
      <div class="field">
        <label for="phone">Телефон покупателя</label>
        <div class="row-actions">
          <input id="phone" v-model="phone" placeholder="+7 900 000-00-00" style="flex: 1; min-width: 220px;" @keydown.enter="findMember" />
          <button type="button" @click="findMember">Найти</button>
          <button v-if="card" type="button" class="ghost" @click="resetFlow">Сбросить</button>
        </div>
      </div>
      <template v-if="card">
        <div class="row-actions" style="justify-content: space-between;">
          <div>
            <div style="font-weight: 600;">
              {{ [card.member.lastName, card.member.firstName].filter(Boolean).join(" ") || "Без имени" }}
              <span class="mono muted">{{ card.member.phone }}</span>
            </div>
            <div class="muted" style="font-size: 13px;">
              Статус: {{ card.member.status === "active" ? "активен" : "заблокирован" }} ·
              счёт: {{ card.account.status === "active" ? "активен" : "заблокирован" }}
            </div>
          </div>
          <div style="text-align: right;">
            <div class="muted" style="font-size: 13px;">Баланс</div>
            <div class="balance-hero" :style="{ fontSize: '32px' }">{{ card.account.balancePoints }}</div>
          </div>
        </div>
      </template>
    </div>

    <div class="two-col" v-if="card">
      <form class="panel" @submit.prevent="accrue">
        <h2 style="margin-bottom: 14px;">Начислить</h2>
        <div class="field">
          <label for="store">Магазин</label>
          <select id="store" v-model="storeId">
            <option v-for="store in stores" :key="store.id" :value="store.id">
              {{ store.city }}, {{ store.name }}
            </option>
          </select>
        </div>
        <div class="field">
          <label for="amount">Сумма покупки, ₽</label>
          <input id="amount" v-model="amount" inputmode="decimal" placeholder="1000" required />
        </div>
        <div class="field">
          <label for="receipt">Номер чека (необязательно)</label>
          <input id="receipt" v-model="receipt" placeholder="Например, 000123" />
        </div>
        <button type="submit" :disabled="accrualBusy || !amount" style="width: 100%;">
          {{ accrualBusy ? "Проводим…" : "Начислить баллы" }}
        </button>
        <p v-if="accrualResult" class="muted" style="margin: 10px 0 0;">
          <template v-if="accrualResult.replay">Повторный запрос: начисление уже было проведено.</template>
          <template v-else>Начислено {{ accrualResult.points }} б.</template>
        </p>
      </form>

      <form class="panel" @submit.prevent="requestRedemption">
        <h2 style="margin-bottom: 14px;">Списать</h2>
        <div class="field">
          <label for="redeem-amount">Сумма покупки, ₽</label>
          <input id="redeem-amount" v-model="amount" inputmode="decimal" placeholder="1000" required />
        </div>
        <div class="field">
          <label for="redeem-points">Сколько баллов списать</label>
          <input id="redeem-points" v-model="redeemPoints" inputmode="numeric" placeholder="100" required />
        </div>

        <div class="field">
          <div class="row-actions" style="justify-content: space-between; align-items: baseline;">
            <label style="margin: 0;">Корзина для проверки минимальных цен</label>
            <button
              v-if="!catalogUnavailable"
              type="button"
              class="link"
              @click="basket.push({ productId: '', qty: '1', price: '' })"
            >
              + товар
            </button>
          </div>
          <p v-if="catalogUnavailable" class="muted" style="font-size: 12px; margin: 6px 0 0;">
            Каталог МойСклад не синхронизирован — проверка минимальных цен недоступна.
          </p>
          <template v-else>
            <div v-for="(line, index) in basket" :key="index" class="row-actions" style="gap: 6px; margin-top: 6px; align-items: end;">
              <select v-model="line.productId" style="flex: 3; min-width: 140px;">
                <option value="" disabled>товар…</option>
                <option v-for="product in catalog" :key="product.id" :value="product.id">
                  {{ product.name }}<template v-if="product.article"> · {{ product.article }}</template>
                </option>
              </select>
              <input v-model="line.qty" inputmode="numeric" placeholder="шт" style="flex: 1; min-width: 44px;" />
              <input v-model="line.price" inputmode="decimal" placeholder="цена ₽" style="flex: 1.4; min-width: 64px;" />
              <button type="button" class="ghost" style="flex: 0;" @click="basket.splice(index, 1)">×</button>
            </div>
            <p v-if="minPriceMax !== null" class="muted" style="font-size: 13px; margin: 8px 0 0;">
              По минимальным ценам МойСклад можно списать не больше {{ minPriceMax }} б.
            </p>
          </template>
        </div>

        <button type="submit" :disabled="redeemBusy || !redeemPoints || !amount" style="width: 100%;">
          {{ redeemBusy ? "Отправляем код…" : "Запросить подтверждение" }}
        </button>
        <p class="muted" style="font-size: 13px; margin: 10px 0 0;">
          Покупатель получит код в Telegram. Спишите баллы только после того, как он назовёт код.
        </p>

        <div v-if="requestId" style="border-top: 1px solid var(--line); margin-top: 16px; padding-top: 16px;">
          <div class="field">
            <label for="code">Код от покупателя</label>
            <input id="code" v-model="confirmCode" inputmode="numeric" placeholder="6 цифр" maxlength="8" style="font-size: 22px; letter-spacing: 0.2em; text-align: center;" />
          </div>
          <div class="row-actions">
            <button type="button" @click="confirmRedemption" :disabled="confirmBusy || confirmCode.length < 4">
              Подтвердить списание
            </button>
            <button type="button" class="ghost" @click="resendCode">Отправить код повторно</button>
          </div>
          <p v-if="confirmedBalance !== null" class="muted" style="margin: 10px 0 0;">
            Списание проведено. Баланс покупателя: {{ confirmedBalance }} б.
          </p>
        </div>
      </form>
    </div>

    <div v-else class="empty panel">
      Найдите покупателя по телефону, чтобы начислить или списать баллы.
    </div>
  </AppLayout>
</template>
