<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import AppIcon from '../AppIcon.vue';
import { api } from '../../api.js';
import type { Card, Purchase } from '../../pages/rmk/types.js';
import { fmtDay, fmtRub } from '../../pages/rmk/format.js';

/**
 * «Возврат» mode of the РМК desktop. The buyer comes from the shared
 * client block; the component lists their purchases and runs the refund
 * (by items or by amount) with the mandatory reason.
 */
const props = defineProps<{ client: Card }>();

/* --- product names for basket lines (best effort) --- */

const productNames = ref<Map<string, string>>(new Map());

async function loadProductNames(): Promise<void> {
  if (productNames.value.size > 0) return;
  try {
    const list = await api.get<{ id: string; name: string }[]>(
      '/v1/moysklad/products?limit=100',
    );
    productNames.value = new Map(
      list.map((product) => [product.id, product.name]),
    );
  } catch {
    /* names stay as short ids */
  }
}

function productName(id: string): string {
  return productNames.value.get(id) ?? `Товар ${id.slice(0, 8)}`;
}

/* --- purchases of the selected buyer --- */

const purchases = ref<Purchase[]>([]);
const listBusy = ref(false);
const listError = ref('');

async function loadPurchases(): Promise<void> {
  listError.value = '';
  listBusy.value = true;
  selectedPurchase.value = null;
  refundResult.value = null;
  try {
    const list = await api.get<{ items: Purchase[] }>(
      `/v1/ops/accounts/${props.client.member.id}/purchases?limit=30`,
    );
    purchases.value = list.items;
  } catch (e) {
    listError.value =
      e instanceof Error ? e.message : 'Не удалось загрузить покупки';
  } finally {
    listBusy.value = false;
  }
}

onMounted(() => {
  void loadProductNames();
  void loadPurchases();
});
watch(
  () => props.client.member.id,
  () => {
    void loadPurchases();
  },
);

/* --- refund form --- */

const selectedPurchase = ref<Purchase | null>(null);
const refundMode = ref<'amount' | 'items'>('amount');
const refundAmountRub = ref('');
const refundQty = ref<Record<string, number>>({});
const refundReason = ref('');
const refundSending = ref(false);
const refundError = ref('');
const refundResult = ref<{
  amountMinor: number;
  pointsReversed: number;
  pointsReturned: number;
} | null>(null);

function choosePurchase(purchase: Purchase): void {
  selectedPurchase.value = purchase;
  refundMode.value = purchase.basket?.length ? 'items' : 'amount';
  refundAmountRub.value = '';
  refundQty.value = {};
  refundReason.value = '';
  refundResult.value = null;
  refundError.value = '';
}

function backToList(): void {
  selectedPurchase.value = null;
  refundResult.value = null;
}

const refundLinesPayload = computed(() => {
  if (!selectedPurchase.value?.basket) return undefined;
  const lines = selectedPurchase.value.basket
    .map((line) => ({
      productId: line.productId,
      qty: refundQty.value[line.productId] ?? 0,
    }))
    .filter((line) => line.qty > 0);
  return lines.length > 0 ? lines : undefined;
});

const refundAmountValueMinor = computed(() => {
  if (refundMode.value === 'items' || !selectedPurchase.value) return 0;
  return Math.round(Number(refundAmountRub.value || 0) * 100);
});

function availableQty(line: { productId: string; qty: number }): number {
  return line.qty - (selectedPurchase.value?.returnedQty[line.productId] ?? 0);
}

function decQty(line: { productId: string; qty: number }): void {
  refundQty.value[line.productId] = Math.max(
    0,
    (refundQty.value[line.productId] ?? 0) - 1,
  );
}

function incQty(line: { productId: string; qty: number }): void {
  refundQty.value[line.productId] = Math.min(
    availableQty(line),
    (refundQty.value[line.productId] ?? 0) + 1,
  );
}

function setRefundQty(
  line: { productId: string; qty: number },
  event: Event,
): void {
  const value = Math.floor(
    Number((event.target as HTMLInputElement).value) || 0,
  );
  refundQty.value[line.productId] = Math.max(
    0,
    Math.min(availableQty(line), value),
  );
}

async function submitRefund(): Promise<void> {
  refundError.value = '';
  if (!selectedPurchase.value) return;
  if (refundReason.value.trim().length < 5) {
    refundError.value = 'Укажите причину возврата (минимум 5 символов)';
    return;
  }
  refundSending.value = true;
  try {
    const result = await api.post<{
      refund: {
        amountMinor: number;
        pointsReversed: number;
        pointsReturned: number;
      };
    }>(`/v1/ops/purchases/${selectedPurchase.value.id}/refund`, {
      ...(refundMode.value === 'items'
        ? { lines: refundLinesPayload.value }
        : { amountMinor: refundAmountValueMinor.value }),
      reason: refundReason.value.trim(),
    });
    refundResult.value = result.refund;
    // Refresh the list behind the panel.
    const list = await api.get<{ items: Purchase[] }>(
      `/v1/ops/accounts/${props.client.member.id}/purchases?limit=30`,
    );
    purchases.value = list.items;
  } catch (e) {
    refundError.value =
      e instanceof Error ? e.message : 'Не удалось оформить возврат';
  } finally {
    refundSending.value = false;
  }
}
</script>

<template>
  <!-- Список чеков -->
  <section v-if="!selectedPurchase" class="panel" aria-label="Чеки покупателя">
    <div class="panel-head">
      <div>
        <h2>Чеки покупателя</h2>
        <p>выберите чек для возврата</p>
      </div>
      <button
        type="button"
        class="ghost sm"
        :disabled="listBusy"
        @click="loadPurchases"
      >
        <AppIcon name="refresh" :size="14" />
        {{ listBusy ? 'Загружаем…' : 'Обновить' }}
      </button>
    </div>

    <div v-if="listError" class="error-note" role="alert">{{ listError }}</div>

    <div v-if="listBusy && !purchases.length" class="empty">
      <span class="empty-icon"><AppIcon name="refresh" :size="18" /></span>
      Загружаем чеки…
    </div>
    <div v-else-if="purchases.length" class="table-wrap">
      <table class="list">
        <thead>
          <tr>
            <th>Когда</th>
            <th>Магазин</th>
            <th>Чек</th>
            <th class="cell-right">Сумма</th>
            <th class="cell-right">Баллы</th>
            <th class="cell-right">Возвращено</th>
            <th><span class="sr-only">Действия</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="purchase in purchases" :key="purchase.id">
            <td class="muted cell-nowrap">
              {{ fmtDay(purchase.purchasedAt) }}
            </td>
            <td>{{ purchase.storeName }}</td>
            <td class="mono muted">{{ purchase.externalRef ?? '—' }}</td>
            <td class="num cell-right">{{ fmtRub(purchase.amountMinor) }}</td>
            <td class="num cell-right">
              +{{ purchase.accruedPoints
              }}<template v-if="purchase.spentPoints">
                / −{{ purchase.spentPoints }}</template
              >
            </td>
            <td class="num muted cell-right">
              {{
                purchase.refundedAmountMinor
                  ? fmtRub(purchase.refundedAmountMinor)
                  : '—'
              }}
            </td>
            <td class="cell-right">
              <button
                type="button"
                class="pick-btn"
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
  </section>

  <!-- Оформление возврата -->
  <section v-else class="panel refund-panel" aria-label="Оформление возврата">
    <div class="panel-head">
      <div>
        <h2>Возврат чека от {{ fmtDay(selectedPurchase.purchasedAt) }}</h2>
        <p>
          {{ fmtRub(selectedPurchase.amountMinor) }} · можно вернуть ещё
          {{ fmtRub(selectedPurchase.refundableAmountMinor) }}
        </p>
      </div>
      <button type="button" class="ghost sm" @click="backToList">
        <AppIcon name="chevronLeft" :size="14" />
        К списку чеков
      </button>
    </div>

    <div v-if="refundResult" class="ok-note" role="status">
      <AppIcon name="check" :size="15" />
      Возврат оформлен: {{ fmtRub(refundResult.amountMinor) }} · откат
      начисления −{{ refundResult.pointsReversed }} б.
      <template v-if="refundResult.pointsReturned">
        · возврат списанных +{{ refundResult.pointsReturned }} б.</template
      >
    </div>

    <template v-else>
      <div
        v-if="selectedPurchase.basket?.length"
        class="mode-switch"
        role="group"
        aria-label="Способ возврата"
      >
        <button
          type="button"
          :class="{ on: refundMode === 'items' }"
          :aria-pressed="refundMode === 'items'"
          @click="refundMode = 'items'"
        >
          по товарам
        </button>
        <button
          type="button"
          :class="{ on: refundMode === 'amount' }"
          :aria-pressed="refundMode === 'amount'"
          @click="refundMode = 'amount'"
        >
          на сумму
        </button>
      </div>

      <div
        v-if="refundMode === 'items' && selectedPurchase.basket?.length"
        class="table-wrap refund-lines"
      >
        <table class="list">
          <thead>
            <tr>
              <th>Товар</th>
              <th class="cell-right">Куплено</th>
              <th class="cell-right">Доступно к возврату</th>
              <th class="cell-right">Возвращаем</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="line in selectedPurchase.basket" :key="line.productId">
              <td class="cell-name">{{ productName(line.productId) }}</td>
              <td class="num cell-right">
                {{ line.qty }} × {{ fmtRub(line.unitPriceMinor) }}
              </td>
              <td class="num muted cell-right">{{ availableQty(line) }}</td>
              <td class="cell-right">
                <span class="qty">
                  <button
                    type="button"
                    :aria-label="`Меньше: ${productName(line.productId)}`"
                    @click="decQty(line)"
                  >
                    −
                  </button>
                  <input
                    :value="refundQty[line.productId] ?? 0"
                    inputmode="numeric"
                    :aria-label="`Сколько вернуть: ${productName(line.productId)}`"
                    @change="setRefundQty(line, $event)"
                  />
                  <button
                    type="button"
                    :aria-label="`Больше: ${productName(line.productId)}`"
                    @click="incQty(line)"
                  >
                    +
                  </button>
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else class="field">
        <label for="refund-amount">
          Сумма возврата, ₽ (не более
          {{ fmtRub(selectedPurchase.refundableAmountMinor) }})
        </label>
        <input
          id="refund-amount"
          v-model="refundAmountRub"
          inputmode="decimal"
          class="num amount-input"
          placeholder="0"
        />
      </div>

      <div class="field">
        <label for="refund-reason">Причина возврата</label>
        <input
          id="refund-reason"
          v-model="refundReason"
          placeholder="Например: брак, отказ покупателя"
        />
      </div>

      <div v-if="refundError" class="error-note" role="alert">
        {{ refundError }}
      </div>
      <button
        type="button"
        class="refund-submit"
        :disabled="
          refundSending || (!refundLinesPayload && refundAmountValueMinor <= 0)
        "
        @click="submitRefund"
      >
        {{ refundSending ? 'Оформляем…' : 'Оформить возврат' }}
      </button>
    </template>
  </section>
</template>

<style scoped>
.cell-right {
  text-align: right;
}
.cell-nowrap {
  white-space: nowrap;
}
.cell-name {
  min-width: 0;
}

.pick-btn {
  min-height: 44px;
}

.mode-switch {
  display: inline-flex;
  gap: 3px;
  background: var(--surface-subtle);
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  padding: 3px;
  margin-bottom: 14px;
}
.mode-switch button {
  border: 0;
  background: transparent;
  min-height: 36px;
  padding: 4px 14px;
  border-radius: calc(var(--radius-sm) - 2px);
  font-size: 12.5px;
  font-weight: 500;
  color: var(--ink-soft);
  box-shadow: none;
}
.mode-switch button:hover {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}
.mode-switch button.on {
  background: var(--ink);
  color: #fff;
  font-weight: 600;
}

.refund-lines {
  border-color: var(--separator);
  margin-bottom: 14px;
}

.qty {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  justify-content: flex-end;
}
.qty button {
  width: 44px;
  height: 44px;
  min-height: 44px;
  padding: 0;
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink);
  font-size: 18px;
  line-height: 1;
  box-shadow: none;
}
.qty button:hover {
  background: var(--accent-soft);
  box-shadow: none;
  transform: none;
}
.qty input {
  width: 52px;
  min-height: 44px;
  text-align: center;
  font: inherit;
  font-size: 15px;
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  color: var(--ink);
}
.qty input:focus {
  outline: 2px solid var(--ink);
  outline-offset: 2px;
}

.amount-input {
  font-size: 22px !important;
  font-weight: 600;
  text-align: right;
}

.refund-submit {
  width: 100%;
  min-height: 44px;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
</style>
