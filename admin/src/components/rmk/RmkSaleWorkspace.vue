<script setup lang="ts">
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';
import AppIcon from '../AppIcon.vue';
import { api, ApiError } from '../../api.js';
import type {
  AccrualPreview,
  BasketLine,
  Card,
  Product,
} from '../../pages/rmk/types.js';
import { clientName } from '../../pages/rmk/types.js';
import { fmtRub } from '../../pages/rmk/format.js';

/**
 * «Продажа» mode of the РМК desktop. The component owns the whole sale
 * transaction (amount / basket, accrual preview, OTP redemption, commit).
 * An active redemption request is never stranded: the parent page routes
 * mode/buyer/store/logout changes through `resolveBeforeLeave`, and the
 * persisted draft (sessionStorage) lets a reload recover or resolve it
 * (Teyca «leaving the sale cancels it», made crash-safe).
 */
const props = defineProps<{ client: Card; storeId: string }>();
const emit = defineEmits<{ finished: [] }>();

/* ------------------------------------------------------------------ */
/* Продажа: сумма или товары                                           */
/* ------------------------------------------------------------------ */

const saleMode = ref<'amount' | 'items'>('amount');
const amountRub = ref('');
const receipt = ref('');
const calculated = ref(false);
const saleBusy = ref(false);
const saleError = ref('');
const saleResult = ref<{ accrued: number; redeemed: number } | null>(null);

const groups = ref<string[]>([]);
const activeGroup = ref<string | null>(null);
const productSearch = ref('');
const products = ref<Product[]>([]);
const basket = ref<BasketLine[]>([]);

/* Generation counters ignore stale async responses: a slower request must
   never overwrite the results of a newer query/group/store/amount. */
let productsGen = 0;
let productSearchTimer: ReturnType<typeof setTimeout> | undefined;

async function loadGroups(): Promise<void> {
  try {
    groups.value = (
      await api.get<{ groups: string[] }>('/v1/moysklad/products/groups')
    ).groups;
  } catch {
    groups.value = [];
  }
}

async function loadProducts(): Promise<void> {
  const gen = ++productsGen;
  const params = new URLSearchParams({ limit: '40' });
  if (activeGroup.value) params.set('group', activeGroup.value);
  if (productSearch.value.trim())
    params.set('search', productSearch.value.trim());
  try {
    const result = await api.get<Product[]>(
      `/v1/moysklad/products?${params.toString()}`,
    );
    if (gen !== productsGen) return;
    products.value = result;
  } catch {
    if (gen !== productsGen) return;
    products.value = [];
  }
}

/** Debounced variant for the search input — one request per pause. */
function onProductSearchInput(): void {
  clearTimeout(productSearchTimer);
  productSearchTimer = setTimeout(() => void loadProducts(), 250);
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
  else
    basket.value.push({
      productId: product.id,
      name: product.name,
      unitPriceMinor: price,
      qty: 1,
    });
  calculated.value = false;
}

function changeQty(line: BasketLine, delta: number): void {
  line.qty += delta;
  if (line.qty <= 0)
    basket.value = basket.value.filter(
      (row) => row.productId !== line.productId,
    );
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
  saleMode.value === 'items'
    ? basketTotalMinor.value
    : Math.round(Number(amountRub.value || 0) * 100),
);

const preview = ref<AccrualPreview | null>(null);

watch(calculated, (on) => {
  if (!on) preview.value = null;
});

/* Changing the store mid-sale invalidates the accrual preview — the percent
   and promotions are store-scoped, so the cashier must recalculate. */
watch(
  () => props.storeId,
  () => {
    calculated.value = false;
  },
);

let calculateGen = 0;

/** Snapshot of the preview inputs, to detect a stale in-flight response. */
function calcSnapshot(): string {
  return JSON.stringify({
    storeId: props.storeId,
    amountMinor: saleAmountMinor.value,
    basket: basketPayload() ?? null,
  });
}

async function calculate(): Promise<void> {
  saleError.value = '';
  if (saleAmountMinor.value <= 0) {
    saleError.value =
      saleMode.value === 'items'
        ? 'Добавьте товары в корзину'
        : 'Введите сумму чека';
    return;
  }
  if (!props.storeId) return;
  const gen = ++calculateGen;
  const snapshot = calcSnapshot();
  try {
    const result = await api.post<AccrualPreview>('/v1/ops/accruals/preview', {
      memberId: props.client.member.id,
      storeId: props.storeId,
      amountMinor: saleAmountMinor.value,
    });
    // Ignore the response if a newer request started or the store, amount
    // or basket changed while this one was in flight.
    if (gen !== calculateGen || calcSnapshot() !== snapshot) return;
    preview.value = result;
    calculated.value = true;
  } catch (e) {
    if (gen !== calculateGen) return;
    calculated.value = false;
    saleError.value = e instanceof Error ? e.message : 'Ошибка расчёта';
  }
}

/** Purchases must exist for refunds — amount sales get a generated ref. */
function externalRef(): string {
  return (
    receipt.value.trim() ||
    `РМК-${new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '')}-${Math.random().toString(36).slice(2, 6)}`
  );
}

function basketPayload() {
  if (saleMode.value !== 'items' || basket.value.length === 0) return undefined;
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
const redeemPoints = ref('');
const redeemBusy = ref(false);
const redeemError = ref('');
const otpStage = ref<'amount' | 'code'>('amount');
const otpRequestId = ref('');
const otpCode = ref('');
/**
 * A redemption confirmed by the buyer's code but not yet committed to a
 * sale. It owns the sale until either the accrual succeeds (the purchase
 * takes over the compensation) or the cashier explicitly cancels it (the
 * backend returns the points with a compensating entry). Never dropped
 * silently — the spent points are real money.
 */
const confirmedRequest = ref<{
  id: string;
  pointsRequested: number;
  storeId: string;
} | null>(null);
const cancelBusy = ref(false);
/**
 * ADR 0027 flow: the sale is rung up in MoySklad, and the webhook patches
 * the redemption discount into the receipt and binds the purchase. The
 * panel only watches for the binding — it must NOT commit its own accrual
 * while waiting (a panel commit would double-accrue against the MoySklad
 * webhook and hide the redemption from the patch).
 */
const awaitingMsReceipt = ref(false);
const receiptWatchTimer = ref<ReturnType<typeof setInterval> | null>(null);
const receiptWatchDeadline = ref(0);
const RECEIPT_WATCH_INTERVAL_MS = 3000;
const RECEIPT_WATCH_TIMEOUT_MS = 180000;

function stopReceiptWatch(): void {
  if (receiptWatchTimer.value) clearInterval(receiptWatchTimer.value);
  receiptWatchTimer.value = null;
}

function startReceiptWatch(): void {
  stopReceiptWatch();
  const active = confirmedRequest.value;
  if (!active) return;
  awaitingMsReceipt.value = true;
  receiptWatchDeadline.value = Date.now() + RECEIPT_WATCH_TIMEOUT_MS;
  receiptWatchTimer.value = setInterval(() => {
    const current = confirmedRequest.value;
    if (!current) {
      stopReceiptWatch();
      return;
    }
    void api
      .get<{ status: string; purchaseId: string | null }>(
        `/v1/ops/redemptions/${current.id}`,
      )
      .then((fresh) => {
        if (!confirmedRequest.value || confirmedRequest.value.id !== current.id)
          return;
        if (fresh.status === 'confirmed' && fresh.purchaseId) {
          stopReceiptWatch();
          awaitingMsReceipt.value = false;
          confirmedRequest.value = null;
          clearDraft();
          draftNote.value =
            'Чек МойСклада проведён — скидка по баллам применена, списание привязано к чеку. Начисление баллов придёт из МойСклада.';
        } else if (
          Date.now() >= receiptWatchDeadline.value &&
          receiptWatchTimer.value
        ) {
          stopReceiptWatch();
          draftNote.value =
            'Чек МойСклада ещё не пришёл. Пробейте чек или проведите продажу вручную / отмените списание с возвратом баллов.';
        }
      })
      .catch(() => undefined);
  }, RECEIPT_WATCH_INTERVAL_MS);
}

/* ------------------------------------------------------------------ */
/* Sale identity & crash-safe draft (one logical sale = one identity)  */
/* ------------------------------------------------------------------ */

/**
 * Stable identity of the current logical sale: generated once at the first
 * commit attempt and reused verbatim by every retry, so a lost response is
 * a server-side replay (one purchase, one accrual) instead of a double
 * sale. Reset only by an explicit «Изменить чек» or a fresh mount.
 */
const saleKey = ref('');
const saleRef = ref('');
/** Sale payload snapshot frozen at the first commit — retries send it, not
 *  live (possibly edited) inputs; the done panel shows it as the truth. */
const committedAmountMinor = ref(0);
const committedBasket = ref<
  { productId: string; qty: number; unitPriceMinor: number }[] | null
>(null);
/** A commit was attempted but its outcome is unknown/failed and unresolved. */
const commitStuck = ref(false);
const restoreBusy = ref(false);
/** Neutral note about a restored/resolved draft (not an error). */
const draftNote = ref('');
/**
 * Recovery lock on the persisted draft: set while the stored redemption
 * request is unresolved (a foreign buyer's one, or one whose server
 * verification failed). While locked, new OTP codes and sale commits are
 * refused and the stored request id is NEVER overwritten — the lock clears
 * only on a server-proven resolution (cancel / terminal state / linked
 * purchase). Both escape actions stay available: re-verify and cancel by
 * the stored id.
 */
const draftLock = ref<{
  requestId: string;
  pointsRequested: number;
  /** True when the stored sale belongs to another buyer. */
  foreign: boolean;
  /** True when the last server verification failed (network). */
  verifyFailed: boolean;
} | null>(null);
/** Hides the lock banner only — the lock itself and the storage stay. */
const draftLockHidden = ref(false);

/** Inputs are frozen while a sale outcome is unresolved or the stored draft
 *  is locked: editing mid-retry would desync the cashier from what the
 *  backend actually commits. */
const saleLocked = computed(
  () => !!confirmedRequest.value || commitStuck.value || !!draftLock.value,
);

const DRAFT_KEY = 'rmk.saleDraft';

interface SaleDraft {
  memberId: string;
  storeId: string;
  requestId: string | null;
  requestStatus: 'pending' | 'confirmed';
  pointsRequested: number;
  saleKey: string | null;
  saleRef: string | null;
  amountMinor: number;
  saleMode: 'amount' | 'items';
  amountRub: string;
  receipt: string;
  basket: BasketLine[];
}

function readDraft(): SaleDraft | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SaleDraft;
    return typeof parsed?.memberId === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

function snapshotDraft(): SaleDraft {
  return {
    memberId: props.client.member.id,
    storeId: props.storeId,
    requestId: otpRequestId.value || confirmedRequest.value?.id || null,
    requestStatus: confirmedRequest.value ? 'confirmed' : 'pending',
    pointsRequested:
      confirmedRequest.value?.pointsRequested ??
      (Number(redeemPoints.value) || 0),
    saleKey: saleKey.value || null,
    saleRef: saleRef.value || null,
    amountMinor: saleAmountMinor.value,
    saleMode: saleMode.value,
    amountRub: amountRub.value,
    receipt: receipt.value,
    basket: basket.value.map((line) => ({ ...line })),
  };
}

function writeDraft(patch: Partial<SaleDraft>): void {
  try {
    const existing = readDraft();
    // INVARIANT (backstop — the UI guards fire first): a stored request id
    // is never overwritten by a new sale or a different request. Any attempt
    // raises the recovery lock instead of touching the storage.
    const currentRequestId =
      otpRequestId.value || confirmedRequest.value?.id || null;
    if (existing?.requestId && existing.requestId !== currentRequestId) {
      draftLock.value ??= {
        requestId: existing.requestId,
        pointsRequested: existing.pointsRequested,
        foreign: existing.memberId !== props.client.member.id,
        verifyFailed: false,
      };
      draftLockHidden.value = false;
      saleError.value =
        'Есть неразрешённая заявка на списание — сначала отмените её или проверьте статус';
      return;
    }
    // Never merge into another buyer's draft: a foreign draft without a
    // request id is replaced cleanly, with one it is protected above.
    const base =
      existing && existing.memberId === props.client.member.id
        ? existing
        : snapshotDraft();
    sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ ...base, ...patch }));
  } catch {
    /* storage blocked/full — recovery degrades to in-memory state */
  }
}

function clearDraft(): void {
  try {
    sessionStorage.removeItem(DRAFT_KEY);
  } catch {
    /* ignore */
  }
}

/** The committed sale with this ref, if the earlier attempt actually went through. */
async function findCommittedSale(
  ref: string | null,
): Promise<{ accruedPoints: number; amountMinor: number } | null> {
  if (!ref) return null;
  const list = await api.get<{
    items: {
      externalRef: string | null;
      accruedPoints: number;
      amountMinor: number;
    }[];
  }>(`/v1/ops/accounts/${props.client.member.id}/purchases?page=1&limit=50`);
  return list.items.find((row) => row.externalRef === ref) ?? null;
}

function restoreSaleSnapshot(draft: SaleDraft): void {
  saleMode.value = draft.saleMode;
  amountRub.value = draft.amountRub;
  basket.value = draft.basket.map((line) => ({ ...line }));
  receipt.value = draft.receipt;
  saleKey.value = draft.saleKey ?? '';
  saleRef.value = draft.saleRef ?? '';
  committedAmountMinor.value = draft.amountMinor;
  committedBasket.value = draft.basket.length
    ? draft.basket.map((line) => ({
        productId: line.productId,
        qty: line.qty,
        unitPriceMinor: line.unitPriceMinor,
      }))
    : null;
  calculated.value = true;
}

/**
 * Reload/remount recovery keyed on the persisted request id: the state is
 * always re-verified against the server (never trusted from storage), then
 * the sale is restored, resolved, or explained — the request id is never
 * silently dropped. Anything that cannot be proven resolved raises the
 * recovery lock instead of freeing the storage slot.
 */
async function restoreDraft(): Promise<void> {
  const draft = readDraft();
  if (!draft) return;
  if (draft.memberId !== props.client.member.id) {
    // A stranded sale of ANOTHER buyer: verify it before deciding — a
    // proven-resolved one frees the slot, a live one locks this workspace.
    if (draft.requestId) await lockOnForeignDraft(draft);
    return;
  }
  restoreBusy.value = true;
  try {
    if (draft.requestId) {
      const fresh = await api.get<{
        status: string;
        purchaseId: string | null;
        pointsRequested: number;
      }>(`/v1/ops/redemptions/${draft.requestId}`);
      if (fresh.status === 'confirmed' && !fresh.purchaseId) {
        // Confirmed but never sold: restore the recovery panel verbatim.
        restoreSaleSnapshot(draft);
        confirmedRequest.value = {
          id: draft.requestId,
          pointsRequested: fresh.pointsRequested,
          storeId: draft.storeId,
        };
        draftNote.value =
          'Найдено незавершённое списание — пробейте чек в МойСкладе (скидка применится автоматически) либо проведите вручную или отмените с возвратом баллов';
        startReceiptWatch();
      } else if (fresh.status === 'pending_verification') {
        // An orphaned OTP request from before the reload: cancel it. On
        // failure the recovery lock keeps the stored id untouchable.
        try {
          await api.post(`/v1/ops/redemptions/${draft.requestId}/cancel`, {
            reason: 'Восстановление после перезагрузки',
          });
          clearDraft();
          draftNote.value =
            'Незавершённая заявка на списание отменена — начните продажу заново';
        } catch (e) {
          draftLock.value = {
            requestId: draft.requestId,
            pointsRequested: draft.pointsRequested,
            foreign: false,
            verifyFailed: false,
          };
          saleError.value = `Не удалось отменить незавершённую заявку: ${
            e instanceof Error ? e.message : 'ошибка сети'
          }`;
        }
      } else if (fresh.status === 'confirmed' && fresh.purchaseId) {
        // The sale actually committed before the reload.
        clearDraft();
        draftNote.value =
          'Предыдущая продажа была проведена — списание привязано к чеку';
      } else {
        // cancelled / expired / rejected — nothing left to recover.
        clearDraft();
      }
    } else if (draft.saleKey) {
      // A sale without a redemption whose commit outcome is unknown: check
      // the purchases journal by the stable receipt ref before re-selling.
      const committed = await findCommittedSale(draft.saleRef);
      if (committed) {
        clearDraft();
        draftNote.value = 'Предыдущая продажа была проведена';
      } else {
        restoreSaleSnapshot(draft);
        commitStuck.value = true;
        draftNote.value =
          'Продажа не была завершена — повторите проведение или измените чек';
      }
    } else {
      clearDraft();
    }
  } catch {
    // Verification itself failed (network) — the stored request id must
    // survive: keep the draft and lock the workspace until a re-verify or
    // a cancel by the stored id succeeds.
    if (draft.requestId) {
      draftLock.value = {
        requestId: draft.requestId,
        pointsRequested: draft.pointsRequested,
        foreign: false,
        verifyFailed: true,
      };
    }
    saleError.value =
      'Не удалось проверить незавершённую продажу — данные сохранены, повторите позже';
  } finally {
    restoreBusy.value = false;
  }
}

/** Verifies a foreign buyer's stored request before locking on it. */
async function lockOnForeignDraft(draft: SaleDraft): Promise<void> {
  const requestId = draft.requestId as string;
  restoreBusy.value = true;
  try {
    const fresh = await api.get<{ status: string; purchaseId: string | null }>(
      `/v1/ops/redemptions/${requestId}`,
    );
    if (fresh.status === 'confirmed' && !fresh.purchaseId) {
      draftLock.value = {
        requestId,
        pointsRequested: draft.pointsRequested,
        foreign: true,
        verifyFailed: false,
      };
    } else if (fresh.status === 'pending_verification') {
      // An orphaned OTP of another buyer holds no points — cancel it to
      // free the slot; on failure (e.g. another cashier's request) lock.
      try {
        await api.post(`/v1/ops/redemptions/${requestId}/cancel`, {
          reason: 'Восстановление после перезагрузки',
        });
        clearDraft();
      } catch {
        draftLock.value = {
          requestId,
          pointsRequested: draft.pointsRequested,
          foreign: true,
          verifyFailed: false,
        };
      }
    } else {
      // Terminal or already linked to a committed sale — nothing to protect.
      clearDraft();
    }
  } catch {
    draftLock.value = {
      requestId,
      pointsRequested: draft.pointsRequested,
      foreign: true,
      verifyFailed: true,
    };
    saleError.value =
      'Не удалось проверить незавершённое списание другого покупателя — данные сохранены, повторите позже';
  } finally {
    restoreBusy.value = false;
  }
}

/**
 * Refuses anything that could overwrite the locked draft: new OTP codes,
 * sale commits, sale retries. Re-surfaces the banner with the recovery
 * actions — hiding it never clears the lock or the storage.
 */
function saleActionBlocked(): boolean {
  const lock = draftLock.value;
  if (!lock) return false;
  draftLockHidden.value = false;
  saleError.value = lock.foreign
    ? 'Есть незавершённое списание другого покупателя — отмените его или проверьте статус заново'
    : 'Незавершённая заявка на списание не разрешена — отмените её или повторите проверку';
  return true;
}

/**
 * Re-verifies the locked request against the server and clears the lock
 * only on a proven resolution. A live same-buyer request is adopted back
 * into the normal recovery panel; a live foreign one stays locked for an
 * explicit cancel.
 */
async function retryVerifyDraftLock(): Promise<boolean> {
  const lock = draftLock.value;
  if (!lock) return true;
  if (cancelBusy.value) return false;
  cancelBusy.value = true;
  saleError.value = '';
  try {
    const fresh = await api.get<{
      status: string;
      purchaseId: string | null;
      pointsRequested: number;
    }>(`/v1/ops/redemptions/${lock.requestId}`);
    if (fresh.status === 'confirmed' && !fresh.purchaseId) {
      if (!lock.foreign) {
        const draft = readDraft();
        if (draft) {
          restoreSaleSnapshot(draft);
          confirmedRequest.value = {
            id: lock.requestId,
            pointsRequested: fresh.pointsRequested,
            storeId: draft.storeId,
          };
          draftLock.value = null;
          draftNote.value =
            'Найдено незавершённое списание — пробейте чек в МойСкладе (скидка применится автоматически) либо проведите вручную или отмените с возвратом баллов';
          startReceiptWatch();
          return true;
        }
        // The snapshot is gone — the points must not move without it; the
        // cancel-by-id path below remains available.
        saleError.value = 'Данные продажи потеряны — отмените списание';
        return false;
      }
      saleError.value =
        'Заявка другого покупателя всё ещё ждёт продажи — отмените её с возвратом баллов';
      return false;
    }
    if (fresh.status === 'pending_verification') {
      await api.post(`/v1/ops/redemptions/${lock.requestId}/cancel`, {
        reason: 'Восстановление после перезагрузки',
      });
      clearDraft();
      draftLock.value = null;
      draftLockHidden.value = false;
      draftNote.value =
        'Незавершённая заявка на списание отменена — начните продажу заново';
      return true;
    }
    // cancelled / expired / rejected — resolved; confirmed + linked — the
    // sale committed before the interruption.
    clearDraft();
    draftLock.value = null;
    draftLockHidden.value = false;
    draftNote.value =
      fresh.status === 'confirmed'
        ? 'Предыдущая продажа была проведена — списание привязано к чеку'
        : '';
    return true;
  } catch (e) {
    draftLock.value = { ...lock, verifyFailed: true };
    saleError.value = `Проверка не удалась: ${
      e instanceof Error ? e.message : 'ошибка сети'
    } — заявка сохранена, повторите позже`;
    return false;
  } finally {
    cancelBusy.value = false;
  }
}

/**
 * Cancels the locked request by its stored id (the compensation needs only
 * the id). A 409 is never trusted blindly — the state is re-verified and
 * the lock clears only when the server proves the request resolved.
 */
async function cancelLockedDraft(): Promise<void> {
  const lock = draftLock.value;
  if (!lock || cancelBusy.value) return;
  cancelBusy.value = true;
  saleError.value = '';
  try {
    await api.post(`/v1/ops/redemptions/${lock.requestId}/cancel`, {
      reason: 'Отмена незавершённого списания при восстановлении',
    });
    clearDraft();
    draftLock.value = null;
    draftLockHidden.value = false;
    draftNote.value =
      'Незавершённое списание отменено, баллы возвращены покупателю';
  } catch (e) {
    let fresh: { status: string; purchaseId: string | null } | null = null;
    try {
      fresh = await api.get<{ status: string; purchaseId: string | null }>(
        `/v1/ops/redemptions/${lock.requestId}`,
      );
    } catch {
      fresh = null;
    }
    if (
      fresh &&
      ((fresh.status !== 'confirmed' &&
        fresh.status !== 'pending_verification') ||
        fresh.purchaseId)
    ) {
      clearDraft();
      draftLock.value = null;
      draftLockHidden.value = false;
      draftNote.value =
        fresh.status === 'confirmed'
          ? 'Продажа уже была проведена — списание привязано к чеку'
          : 'Заявка уже завершена — баллы возвращены или заявка закрыта';
      return;
    }
    const forbidden = e instanceof ApiError && e.status === 403;
    draftLockHidden.value = false;
    saleError.value = `Не удалось отменить списание: ${
      e instanceof Error ? e.message : 'ошибка сети'
    }${forbidden ? ' — заявка оформлена другим сотрудником, нужен администратор' : ''}`;
  } finally {
    cancelBusy.value = false;
  }
}

const redeemTrigger = ref<HTMLButtonElement | null>(null);
const pointsInput = ref<HTMLInputElement | null>(null);
const codeInput = ref<HTMLInputElement | null>(null);
const redeemDrawer = ref<HTMLElement | null>(null);
const retryButton = ref<HTMLButtonElement | null>(null);
const doneButton = ref<HTMLButtonElement | null>(null);

function openRedeem(): void {
  saleError.value = '';
  if (!calculated.value) return;
  // A confirmed redemption owns the sale until completed or cancelled —
  // never erase it by opening a new redemption on top.
  if (confirmedRequest.value) return;
  // A locked draft holds an unresolved stored request — no new OTP on top.
  if (saleActionBlocked()) return;
  redeemOpen.value = true;
  otpStage.value = 'amount';
  redeemPoints.value = '';
  redeemError.value = '';
  otpCode.value = '';
  otpRequestId.value = '';
}

/**
 * Closing the drawer cancels a PENDING request (by otpRequestId) so it does
 * not linger until TTL; a cancel failure is shown to the cashier, never
 * swallowed. A confirmed redemption is NOT touched here: the drawer closed
 * itself at confirm time and the sale panel owns the request now (retry /
 * explicit cancel with refund).
 */
async function closeRedeem(): Promise<void> {
  const pendingId =
    !confirmedRequest.value && otpStage.value === 'code'
      ? otpRequestId.value
      : '';
  if (pendingId) {
    try {
      await api.post(`/v1/ops/redemptions/${pendingId}/cancel`, {
        reason: 'Кассир закрыл окно списания',
      });
      otpRequestId.value = '';
      clearDraft();
    } catch (e) {
      // A pending request holds no points and the TTL sweeper will expire
      // it — but the cashier must see that the cancellation failed.
      saleError.value = `Не удалось отменить заявку на списание: ${
        e instanceof Error ? e.message : 'ошибка сети'
      }. Она истечёт автоматически.`;
    }
  }
  redeemOpen.value = false;
  redeemError.value = '';
  otpCode.value = '';
  void focusSaleAction();
}

/** Shared tail of a confirmed redemption: hand it to the sale panel (ADR 0027). */
function adoptConfirmed(requestId: string, points: number): void {
  confirmedRequest.value = {
    id: requestId,
    pointsRequested: points,
    storeId: props.storeId,
  };
  otpRequestId.value = '';
  redeemOpen.value = false;
  writeDraft({ requestStatus: 'confirmed' });
  // ADR 0027: the receipt is rung up in MoySklad — wait for the webhook
  // binding instead of committing a panel accrual (double-accrual risk).
  startReceiptWatch();
  void focusSaleAction();
}

async function sendCode(): Promise<void> {
  redeemError.value = '';
  if (saleActionBlocked()) return;
  const points = Number(redeemPoints.value);
  if (!Number.isFinite(points) || points <= 0) {
    redeemError.value = 'Введите, сколько баллов списать';
    return;
  }
  redeemBusy.value = true;
  try {
    const request = await api.post<{
      id: string;
      pointsRequested: number;
      status: string;
      channel: string;
      expiresAt: string;
    }>('/v1/ops/redemptions', {
      memberId: props.client.member.id,
      storeId: props.storeId,
      purchaseAmountMinor: saleAmountMinor.value,
      pointsRequested: points,
      basket: basketPayload(),
    });
    // Temporary OTP bypass: the request is already confirmed at creation —
    // no code stage, the sale panel starts watching for the receipt now.
    if (request.status === 'confirmed' || request.channel === 'none') {
      writeDraft({ requestId: request.id, requestStatus: 'confirmed' });
      adoptConfirmed(request.id, points);
      return;
    }
    otpRequestId.value = request.id;
    otpStage.value = 'code';
    // Persist the pending request immediately: from here on the request id
    // must survive a reload until it is cancelled or the sale commits.
    writeDraft({ requestId: request.id, requestStatus: 'pending' });
  } catch (e) {
    redeemError.value =
      e instanceof Error ? e.message : 'Не удалось отправить код';
  } finally {
    redeemBusy.value = false;
  }
}

async function resendCode(): Promise<void> {
  try {
    await api.post(`/v1/ops/redemptions/${otpRequestId.value}/resend`);
  } catch (e) {
    redeemError.value = e instanceof Error ? e.message : 'Повтор не удался';
  }
}

async function confirmCode(): Promise<void> {
  redeemError.value = '';
  const code = otpCode.value.trim();
  if (!/^\d{6}$/.test(code)) {
    redeemError.value = 'Введите ровно 6 цифр кода';
    return;
  }
  redeemBusy.value = true;
  try {
    await api.post(`/v1/ops/redemptions/${otpRequestId.value}/confirm`, {
      code,
    });
    // Confirmed now: the sale panel owns the request until the sale commits
    // or the redemption is cancelled with a points refund.
    adoptConfirmed(otpRequestId.value, Number(redeemPoints.value));
  } catch (e) {
    redeemError.value = e instanceof Error ? e.message : 'Неверный код';
  } finally {
    redeemBusy.value = false;
  }
}

/**
 * Explicit cancellation of a confirmed, unsold redemption: the backend
 * returns the spent points with a compensating ledger entry in the same
 * transaction. Only after that committed compensation (or proof the request
 * is already cancelled) may the UI forget the request. Returns true when
 * the redemption is resolved and leaving the sale is safe.
 */
async function cancelConfirmedCore(reason: string): Promise<boolean> {
  const active = confirmedRequest.value;
  if (!active) return true;
  if (cancelBusy.value || saleBusy.value) return false;
  cancelBusy.value = true;
  saleError.value = '';
  stopReceiptWatch();
  awaitingMsReceipt.value = false;
  try {
    await api.post(`/v1/ops/redemptions/${active.id}/cancel`, { reason });
    confirmedRequest.value = null;
    clearDraft();
    void focusSaleAction();
    return true;
  } catch (e) {
    // A retried cancel may 409 because the previous attempt already did it,
    // and a 409 about a linked purchase means the "failed" sale actually
    // committed. Verify the real state before showing an error.
    let fresh: { status: string; purchaseId: string | null } | null = null;
    try {
      fresh = await api.get<{ status: string; purchaseId: string | null }>(
        `/v1/ops/redemptions/${active.id}`,
      );
    } catch {
      fresh = null;
    }
    if (fresh?.status === 'cancelled') {
      confirmedRequest.value = null;
      clearDraft();
      void focusSaleAction();
      return true;
    }
    if (fresh?.status === 'confirmed' && fresh.purchaseId) {
      // The sale committed and owns the redemption now. Replay it through
      // the stable sale identity to reach the done state — a fresh accrual
      // here would double-charge the buyer.
      if (saleKey.value) {
        try {
          const result = await api.post<{ points: number }>(
            '/v1/ops/accruals',
            {
              memberId: props.client.member.id,
              storeId: active.storeId,
              amountMinor: committedAmountMinor.value,
              externalRef: saleRef.value,
              idempotencyKey: saleKey.value,
              basket: committedBasket.value ?? undefined,
              redemptionRequestId: active.id,
            },
          );
          saleResult.value = {
            accrued: result.points,
            redeemed: active.pointsRequested,
          };
          confirmedRequest.value = null;
          commitStuck.value = false;
          clearDraft();
          // Stay on the page: the cashier must see the sale went through.
          return false;
        } catch (replayError) {
          saleError.value =
            replayError instanceof Error
              ? replayError.message
              : 'Не удалось получить результат продажи';
          return false;
        }
      }
      // This client never attempted the commit (or lost the identity) — the
      // sale exists server-side; there is nothing local left to recover.
      confirmedRequest.value = null;
      clearDraft();
      draftNote.value =
        'Продажа уже была проведена — списание привязано к чеку. Возврат баллов возможен через режим «Возврат».';
      return true;
    }
    saleError.value =
      e instanceof Error ? e.message : 'Не удалось отменить списание';
    return false;
  } finally {
    cancelBusy.value = false;
  }
}

async function cancelConfirmed(): Promise<void> {
  await cancelConfirmedCore(
    'Продажа не состоялась — возврат баллов покупателю',
  );
}

/* ------------------------------------------------------------------ */
/* Проведение продажи                                                  */
/* ------------------------------------------------------------------ */

async function completeSale(): Promise<void> {
  saleError.value = '';
  // Manual fallback (e.g. the receipt was paid before the webhook): the
  // panel commit takes over the binding, the watcher must stop.
  stopReceiptWatch();
  awaitingMsReceipt.value = false;
  // A confirmed redemption belongs to the store it was confirmed at —
  // linking it to a sale at another point would corrupt refund attribution.
  if (
    confirmedRequest.value &&
    confirmedRequest.value.storeId !== props.storeId
  ) {
    saleError.value =
      'Точка продажи изменилась — отмените списание с возвратом баллов и начните заново';
    return;
  }
  // A locked draft holds an unresolved stored request id — a commit would
  // overwrite its recovery slot, so it waits for resolution first.
  if (saleActionBlocked()) return;
  // One stable identity per logical sale: generated at the first commit
  // attempt, reused verbatim by every retry — a lost response then replays
  // server-side (one purchase, one accrual) instead of double-selling.
  if (!saleKey.value) {
    saleKey.value = crypto.randomUUID();
    saleRef.value = externalRef();
    committedAmountMinor.value = saleAmountMinor.value;
    committedBasket.value = basketPayload() ?? null;
    writeDraft({
      saleKey: saleKey.value,
      saleRef: saleRef.value,
      amountMinor: committedAmountMinor.value,
    });
  }
  saleBusy.value = true;
  try {
    const result = await api.post<{ points: number }>('/v1/ops/accruals', {
      memberId: props.client.member.id,
      storeId: props.storeId,
      amountMinor: committedAmountMinor.value,
      externalRef: saleRef.value,
      idempotencyKey: saleKey.value,
      basket: committedBasket.value ?? undefined,
      ...(confirmedRequest.value
        ? { redemptionRequestId: confirmedRequest.value.id }
        : {}),
    });
    saleResult.value = {
      accrued: result.points,
      redeemed: confirmedRequest.value?.pointsRequested ?? 0,
    };
    // The sale committed: the purchase now owns the redemption (the refund
    // flow compensates it), so the cancel target can be forgotten.
    confirmedRequest.value = null;
    commitStuck.value = false;
    clearDraft();
    draftNote.value = '';
  } catch (e) {
    // confirmedRequest and the sale identity intentionally survive a failed
    // sale: the panel offers a safe replay-retry or an explicit cancellation
    // with a points refund.
    commitStuck.value = true;
    saleError.value =
      e instanceof Error ? e.message : 'Не удалось провести продажу';
  } finally {
    saleBusy.value = false;
  }
}

/**
 * «Изменить чек» after a failed commit: allowed only once the journal proves
 * the stuck sale never committed — otherwise its result is shown instead of
 * ringing it up twice.
 */
async function restartSale(): Promise<void> {
  if (saleBusy.value) return;
  saleBusy.value = true;
  saleError.value = '';
  let committed: { accruedPoints: number; amountMinor: number } | null = null;
  try {
    committed = await findCommittedSale(saleRef.value);
  } catch {
    saleError.value = 'Не удалось проверить журнал продаж — повторите';
    saleBusy.value = false;
    return;
  }
  saleBusy.value = false;
  if (committed) {
    saleResult.value = { accrued: committed.accruedPoints, redeemed: 0 };
    commitStuck.value = false;
    clearDraft();
    return;
  }
  // Genuinely not committed: reset the sale identity for a fresh attempt.
  saleKey.value = '';
  saleRef.value = '';
  committedAmountMinor.value = 0;
  committedBasket.value = null;
  commitStuck.value = false;
  clearDraft();
  draftNote.value = '';
}

function runSaleWithoutRedeem(): void {
  // Never drop a confirmed redemption silently: it must be completed by the
  // sale or cancelled with a refund — the recovery actions cover both.
  if (confirmedRequest.value) {
    saleError.value =
      'Есть подтверждённое списание — проведите продажу с ним или отмените списание';
    return;
  }
  if (saleActionBlocked()) return;
  void completeSale();
}

function finishSale(): void {
  emit('finished');
}

/* ------------------------------------------------------------------ */
/* Focus & lifecycle                                                   */
/* ------------------------------------------------------------------ */

watch([redeemOpen, otpStage], async ([openNow, stage]) => {
  if (!openNow) return;
  await nextTick();
  (stage === 'amount' ? pointsInput : codeInput).value?.focus();
});

/** Returns focus to the sale surface once the drawer is gone. */
async function focusSaleAction(): Promise<void> {
  await nextTick();
  if (saleResult.value) doneButton.value?.focus();
  else if (confirmedRequest.value) retryButton.value?.focus();
  else redeemTrigger.value?.focus();
}

/** Keeps Tab / Shift+Tab cycling inside the modal OTP drawer. */
function onDrawerKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Tab') return;
  const root = redeemDrawer.value;
  if (!root) return;
  const focusable = Array.from(
    root.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => el.getClientRects().length > 0);
  if (focusable.length === 0) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !root.contains(active))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (active === last || !root.contains(active))) {
    event.preventDefault();
    first.focus();
  }
}

/**
 * Navigation guard used by the parent page before any mode/buyer/store
 * change or logout: resolves the active redemption (cancels a pending OTP
 * or a confirmed-but-unsold redemption with its points refund) and reports
 * whether leaving is safe. A failure keeps the parent on this sale with the
 * error visible and the request id intact (and persisted in the draft).
 */
async function resolveBeforeLeave(): Promise<boolean> {
  const pendingId =
    !confirmedRequest.value && otpStage.value === 'code'
      ? otpRequestId.value
      : '';
  if (pendingId) {
    try {
      await api.post(`/v1/ops/redemptions/${pendingId}/cancel`, {
        reason: 'Кассир покинул режим продажи',
      });
      otpRequestId.value = '';
      redeemOpen.value = false;
      clearDraft();
      return true;
    } catch (e) {
      redeemError.value = `Не удалось отменить заявку: ${
        e instanceof Error ? e.message : 'ошибка сети'
      }`;
      saleError.value = redeemError.value;
      return false;
    }
  }
  if (confirmedRequest.value) {
    const resolved = await cancelConfirmedCore('Кассир покинул режим продажи');
    if (!resolved) return false;
  }
  // A locked draft must be verifiably resolved before leaving — otherwise
  // the next mount could no longer trust the slot coordination.
  if (draftLock.value) {
    return retryVerifyDraftLock();
  }
  // A stuck no-redemption commit risks no points: the persisted sale
  // identity lets a later restore detect/replay it.
  return true;
}

defineExpose({ resolveBeforeLeave });

function onDocKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && redeemOpen.value) {
    event.preventDefault();
    void closeRedeem();
  }
}

onMounted(() => {
  document.addEventListener('keydown', onDocKey);
  void loadGroups();
  void restoreDraft();
});

onBeforeUnmount(() => {
  document.removeEventListener('keydown', onDocKey);
  clearTimeout(productSearchTimer);
  stopReceiptWatch();
  // Last-resort backstop only: intentional navigation is coordinated by the
  // parent through resolveBeforeLeave, and the persisted draft survives any
  // unmount — so the request id is never lost even if this call fails.
  const activeId =
    confirmedRequest.value?.id ??
    (otpStage.value === 'code' ? otpRequestId.value : '');
  if (activeId) {
    void api
      .post(`/v1/ops/redemptions/${activeId}/cancel`, {
        reason: 'Кассир покинул режим продажи',
      })
      .catch(() => undefined);
  }
});
</script>

<template>
  <!-- Итог продажи -->
  <section v-if="saleResult" class="panel sale-done" aria-label="Итог продажи">
    <div class="panel-head">
      <div>
        <h2>Продажа проведена</h2>
        <p>
          {{ clientName(client) }} ·
          <span class="mono">{{ client.member.phone }}</span>
        </p>
      </div>
      <span class="chip active">чек закрыт</span>
    </div>
    <div class="done-rows">
      <div v-if="saleResult.redeemed" class="stat-line">
        <span class="label">Списано баллов</span>
        <span class="value num">{{
          saleResult.redeemed.toLocaleString('ru-RU')
        }}</span>
      </div>
      <div class="stat-line">
        <span class="label">Начислено баллов</span>
        <span class="value num done-ok"
          >+{{ saleResult.accrued.toLocaleString('ru-RU') }}</span
        >
      </div>
      <div class="stat-line">
        <span class="label">Сумма чека</span>
        <span class="value num">{{ fmtRub(committedAmountMinor) }}</span>
      </div>
    </div>
    <button ref="doneButton" type="button" class="done-btn" @click="finishSale">
      Новая продажа
    </button>
  </section>

  <div v-else class="sale-grid" :class="{ solo: saleMode === 'amount' }">
    <!-- Каталог товаров -->
    <div v-if="saleMode === 'items'" class="catalog">
      <aside class="panel groups" aria-label="Группы товаров">
        <button
          type="button"
          class="group-btn"
          :class="{ on: activeGroup === null }"
          :aria-pressed="activeGroup === null"
          @click="pickGroup(null)"
        >
          Все товары
        </button>
        <button
          v-for="group in groups"
          :key="group"
          type="button"
          class="group-btn"
          :class="{ on: activeGroup === group }"
          :aria-pressed="activeGroup === group"
          @click="pickGroup(group)"
        >
          {{ group }}
        </button>
      </aside>

      <div class="panel products">
        <div class="products-search">
          <label class="sr-only" for="product-search">Поиск товаров</label>
          <input
            id="product-search"
            v-model="productSearch"
            placeholder="Поиск товаров"
            autocomplete="off"
            @input="onProductSearchInput"
            @keydown.enter="loadProducts"
          />
          <button
            type="button"
            class="products-find"
            aria-label="Найти товары"
            @click="loadProducts"
          >
            <AppIcon name="search" :size="16" />
          </button>
        </div>
        <div v-if="products.length" class="product-grid">
          <button
            v-for="product in products"
            :key="product.id"
            type="button"
            class="product-card"
            :disabled="saleLocked"
            @click="addToCart(product)"
          >
            <b>{{ product.name }}</b>
            <span class="num product-price">
              {{
                product.salePriceMinor
                  ? fmtRub(product.salePriceMinor)
                  : 'нет цены'
              }}
            </span>
          </button>
        </div>
        <div v-else class="empty">
          <span class="empty-icon"><AppIcon name="inbox" :size="18" /></span>
          Товары не найдены — проверьте синхронизацию каталога
        </div>
      </div>
    </div>

    <!-- Чек -->
    <section class="panel cart" aria-label="Чек">
      <div class="panel-head">
        <div>
          <h2>Чек</h2>
          <p>{{ saleMode === 'items' ? 'по товарам' : 'продажа на сумму' }}</p>
        </div>
        <div class="mode-switch" role="group" aria-label="Способ продажи">
          <button
            type="button"
            :class="{ on: saleMode === 'amount' }"
            :aria-pressed="saleMode === 'amount'"
            :disabled="saleLocked"
            @click="
              saleMode = 'amount';
              calculated = false;
            "
          >
            на сумму
          </button>
          <button
            type="button"
            :class="{ on: saleMode === 'items' }"
            :aria-pressed="saleMode === 'items'"
            :disabled="saleLocked"
            @click="
              saleMode = 'items';
              calculated = false;
              void loadProducts();
            "
          >
            по товарам
          </button>
        </div>
      </div>

      <template v-if="saleMode === 'amount'">
        <div class="field">
          <label for="sale-amount">Сумма чека, ₽</label>
          <input
            id="sale-amount"
            v-model="amountRub"
            inputmode="decimal"
            class="num amount-input"
            placeholder="0"
            :disabled="saleLocked"
            @keydown.enter="calculate"
            @input="calculated = false"
          />
        </div>
        <div class="field">
          <label for="sale-receipt">Номер чека (необязательно)</label>
          <input
            id="sale-receipt"
            v-model="receipt"
            autocomplete="off"
            :disabled="saleLocked"
          />
        </div>
      </template>

      <template v-else>
        <div v-if="basket.length" class="table-wrap cart-lines">
          <table class="list">
            <thead>
              <tr>
                <th>Товар</th>
                <th class="cell-right">Кол-во</th>
                <th class="cell-right">Сумма</th>
                <th><span class="sr-only">Действия</span></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="line in basket" :key="line.productId">
                <td class="cell-name">{{ line.name }}</td>
                <td class="cell-right">
                  <span class="qty">
                    <button
                      type="button"
                      :disabled="saleLocked"
                      :aria-label="`Уменьшить количество: ${line.name}`"
                      @click="changeQty(line, -1)"
                    >
                      −
                    </button>
                    <input
                      :value="line.qty"
                      inputmode="numeric"
                      :disabled="saleLocked"
                      :aria-label="`Количество: ${line.name}`"
                      @change="setQty(line, $event)"
                    />
                    <button
                      type="button"
                      :disabled="saleLocked"
                      :aria-label="`Увеличить количество: ${line.name}`"
                      @click="changeQty(line, 1)"
                    >
                      +
                    </button>
                  </span>
                </td>
                <td class="num cell-right cell-nowrap">
                  {{ fmtRub(line.unitPriceMinor * line.qty) }}
                </td>
                <td class="cell-right">
                  <button
                    type="button"
                    class="line-remove"
                    :disabled="saleLocked"
                    :aria-label="`Убрать из чека: ${line.name}`"
                    @click="removeLine(line)"
                  >
                    <AppIcon name="x" :size="15" />
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">
          <span class="empty-icon"><AppIcon name="inbox" :size="18" /></span>
          Корзина пуста — выберите товары слева
        </div>
      </template>

      <div v-if="saleAmountMinor > 0" class="total-row">
        <span>Итого</span>
        <b class="num">{{ fmtRub(saleAmountMinor) }}</b>
      </div>

      <div v-if="calculated && preview" class="calc" aria-live="polite">
        <div
          v-for="promo in preview.promotions"
          :key="promo.promotionId"
          class="stat-line"
        >
          <span class="label"
            ><AppIcon name="tag" :size="15" /> Акция «{{ promo.title }}» ·
            {{ promo.percent }}%</span
          >
          <span class="value num done-ok"
            >+{{ promo.points.toLocaleString('ru-RU') }} б.</span
          >
        </div>
        <div v-if="preview.source === 'rule'" class="stat-line">
          <span class="label"
            ><AppIcon name="trendingUp" :size="15" /> Кешбэк
            {{ preview.percent ?? 0 }}%</span
          >
          <span class="value num done-ok"
            >+{{ preview.points.toLocaleString('ru-RU') }} б.</span
          >
        </div>
        <div v-else class="stat-line">
          <span class="label"
            ><AppIcon name="trendingUp" :size="15" /> Итого начислим</span
          >
          <span class="value num done-ok">
            +{{ preview.points.toLocaleString('ru-RU') }} б.<template
              v-if="preview.capped"
            >
              (не больше суммы чека)</template
            >
          </span>
        </div>
      </div>

      <div v-if="saleError" class="error-note" role="alert">
        {{ saleError }}
      </div>

      <div v-if="draftNote" class="pending-redeem" role="status">
        <AppIcon name="inbox" :size="15" />
        {{ draftNote }}
      </div>

      <div
        v-if="draftLock && !draftLockHidden"
        class="pending-redeem"
        role="alert"
      >
        <AppIcon name="wallet" :size="15" />
        <span>
          <template v-if="draftLock.foreign">
            Есть незавершённое списание другого покупателя ({{
              draftLock.pointsRequested.toLocaleString('ru-RU')
            }}
            б.).
          </template>
          <template v-else>
            Незавершённая заявка на списание ({{
              draftLock.pointsRequested.toLocaleString('ru-RU')
            }}
            б.) не разрешена{{
              draftLock.verifyFailed ? ' — сбой связи при проверке' : ''
            }}.
          </template>
          Новые списания и продажи заблокированы, пока заявка не разрешена —
          баллы покупателя под защитой.
          <button
            type="button"
            class="ghost"
            :disabled="cancelBusy"
            @click="cancelLockedDraft"
          >
            Отменить списание
          </button>
          <button
            type="button"
            class="ghost"
            :disabled="cancelBusy"
            @click="retryVerifyDraftLock"
          >
            Проверить ещё раз
          </button>
          <button
            type="button"
            class="ghost"
            aria-label="Скрыть уведомление — блокировка останется"
            @click="draftLockHidden = true"
          >
            Скрыть
          </button>
        </span>
      </div>

      <div v-if="confirmedRequest && awaitingMsReceipt" class="pending-redeem" role="status">
        <AppIcon name="wallet" :size="15" />
        Списание
        {{ confirmedRequest.pointsRequested.toLocaleString('ru-RU') }} б.
        подтверждено кодом — пробейте чек в МойСкладе с этим покупателем:
        скидка применится к чеку автоматически (ждём до 3 минут).
      </div>

      <div v-else-if="confirmedRequest" class="pending-redeem" role="status">
        <AppIcon name="wallet" :size="15" />
        Списание
        {{ confirmedRequest.pointsRequested.toLocaleString('ru-RU') }} б.
        подтверждено кодом — проведите продажу или отмените списание с возвратом
        баллов.
      </div>

      <div v-else-if="commitStuck" class="pending-redeem" role="status">
        <AppIcon name="refresh" :size="15" />
        Проведение продажи не подтверждено — повторите его (продажа не
        задвоится) или измените чек.
      </div>

      <div class="sale-actions">
        <template v-if="confirmedRequest">
          <button
            v-if="awaitingMsReceipt"
            ref="retryButton"
            type="button"
            class="ghost"
            :disabled="saleBusy || cancelBusy"
            @click="completeSale"
          >
            {{ saleBusy ? 'Проводим…' : 'Провести вручную (без МойСклада)' }}
          </button>
          <button
            v-else
            ref="retryButton"
            type="button"
            class="sale-primary"
            :disabled="saleBusy || cancelBusy"
            @click="completeSale"
          >
            {{ saleBusy ? 'Проводим…' : 'Повторить продажу' }}
          </button>
          <button
            type="button"
            class="ghost"
            :disabled="saleBusy || cancelBusy"
            @click="cancelConfirmed"
          >
            {{ cancelBusy ? 'Отменяем…' : 'Отменить списание и вернуть баллы' }}
          </button>
        </template>
        <template v-else-if="commitStuck">
          <button
            ref="retryButton"
            type="button"
            class="sale-primary"
            :disabled="saleBusy"
            @click="completeSale"
          >
            {{ saleBusy ? 'Проводим…' : 'Повторить продажу' }}
          </button>
          <button
            type="button"
            class="ghost"
            :disabled="saleBusy"
            @click="restartSale"
          >
            Изменить чек
          </button>
        </template>
        <template v-else>
          <button
            type="button"
            class="ghost"
            :disabled="saleBusy || redeemOpen || restoreBusy || !!draftLock"
            @click="calculate"
          >
            Рассчитать
          </button>
          <template v-if="calculated">
            <button
              ref="redeemTrigger"
              type="button"
              :disabled="saleBusy || redeemOpen || restoreBusy || !!draftLock"
              @click="openRedeem"
            >
              <AppIcon name="wallet" :size="15" />
              Списать бонусы
            </button>
            <button
              type="button"
              class="sale-primary"
              :disabled="saleBusy || redeemOpen || restoreBusy || !!draftLock"
              @click="runSaleWithoutRedeem"
            >
              Провести продажу без списания бонусов
            </button>
          </template>
        </template>
      </div>
    </section>
  </div>

  <!-- Окно списания бонусов -->
  <div v-if="redeemOpen" class="drawer-backdrop" @click.self="closeRedeem">
    <div
      ref="redeemDrawer"
      class="drawer redeem"
      role="dialog"
      aria-modal="true"
      aria-label="Списание бонусов"
      @keydown="onDrawerKeydown"
    >
      <div class="drawer-head">
        <div>
          <h2>Списание бонусов</h2>
          <p>код подтверждения придёт покупателю в Telegram</p>
        </div>
        <button
          type="button"
          class="redeem-close"
          aria-label="Закрыть"
          @click="closeRedeem"
        >
          <AppIcon name="x" :size="16" />
        </button>
      </div>

      <div class="drawer-body">
        <template v-if="otpStage === 'amount'">
          <p class="muted redeem-note">
            Доступно:
            <b class="num">{{
              client.account.balancePoints.toLocaleString('ru-RU')
            }}</b>
            баллов.
          </p>
          <div class="field">
            <label for="redeem-points">Сколько баллов списать</label>
            <input
              id="redeem-points"
              ref="pointsInput"
              v-model="redeemPoints"
              inputmode="numeric"
              class="num amount-input"
              placeholder="0"
              @keydown.enter="sendCode"
            />
          </div>
          <div v-if="redeemError" class="error-note" role="alert">
            {{ redeemError }}
          </div>
        </template>

        <template v-else>
          <p class="muted redeem-note">
            Покупатель получил код на
            <b class="num">{{ redeemPoints }}</b> баллов. Введите код из его
            сообщения.
          </p>
          <div class="field">
            <label for="otp">Код подтверждения</label>
            <input
              id="otp"
              ref="codeInput"
              v-model="otpCode"
              class="mono otp-input"
              placeholder="000000"
              maxlength="6"
              inputmode="numeric"
              autocomplete="one-time-code"
              @keydown.enter="confirmCode"
            />
          </div>
          <div v-if="redeemError" class="error-note" role="alert">
            {{ redeemError }}
          </div>
        </template>
      </div>

      <div class="drawer-foot redeem-foot">
        <template v-if="otpStage === 'amount'">
          <button
            type="button"
            class="sale-primary redeem-submit"
            :disabled="redeemBusy"
            @click="sendCode"
          >
            {{ redeemBusy ? 'Отправляем…' : 'Отправить код и списать бонусы' }}
          </button>
        </template>
        <template v-else>
          <button
            type="button"
            class="ghost"
            :disabled="redeemBusy"
            @click="resendCode"
          >
            Отправить код повторно
          </button>
          <button
            type="button"
            class="sale-primary redeem-submit"
            :disabled="redeemBusy || !/^\d{6}$/.test(otpCode.trim())"
            @click="confirmCode"
          >
            {{ redeemBusy ? 'Проверяем…' : 'Подтвердить списание' }}
          </button>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.sale-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.35fr) minmax(400px, 1fr);
  gap: 16px;
  align-items: start;
}
.sale-grid.solo {
  grid-template-columns: minmax(0, 620px);
  justify-content: center;
}

/* --- catalog --- */

.catalog {
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  gap: 12px;
  align-items: start;
}

.groups {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px;
}
.group-btn {
  border: 0;
  background: transparent;
  min-height: 44px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  font: inherit;
  font-size: 13.5px;
  font-weight: 500;
  text-align: left;
  color: var(--ink-soft);
  cursor: pointer;
  box-shadow: none;
  white-space: normal;
  justify-content: flex-start;
}
.group-btn:hover {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}
.group-btn.on {
  background: var(--ink);
  color: #fff;
  font-weight: 600;
}

.products {
  padding: 14px;
}
.products-search {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}
.products-search input {
  flex: 1;
  font: inherit;
  min-height: 44px;
  padding: 0 12px;
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink);
}
.products-search input:focus {
  outline: 2px solid var(--ink);
  outline-offset: 2px;
}
.products-find {
  flex: 0 0 auto;
  width: 44px;
  min-height: 44px;
  padding: 0;
  border: 1px solid var(--separator);
  background: var(--surface-subtle);
  color: var(--ink-soft);
}
.products-find:hover {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}

.product-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
  gap: 8px;
}
.product-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 4px;
  text-align: left;
  min-height: 64px;
  padding: 10px 12px;
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  background: var(--surface);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  box-shadow: none;
  white-space: normal;
}
.product-card:hover {
  border-color: var(--ink);
  box-shadow: var(--shadow-offset);
  transform: translate(-1px, -1px);
}
.product-card b {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.25;
}
.product-price {
  font-size: 12.5px;
  color: var(--ink-soft);
}

/* --- cart --- */

.mode-switch {
  display: inline-flex;
  gap: 3px;
  background: var(--surface-subtle);
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  padding: 3px;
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

.amount-input {
  font-size: 22px !important;
  font-weight: 600;
  text-align: right;
}

.cart-lines {
  border-color: var(--separator);
}
.cell-right {
  text-align: right;
}
.cell-nowrap {
  white-space: nowrap;
}
.cell-name {
  min-width: 0;
}

.qty {
  display: inline-flex;
  align-items: center;
  gap: 4px;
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

.line-remove {
  width: 44px;
  height: 44px;
  min-height: 44px;
  padding: 0;
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink-soft);
}
.line-remove:hover {
  background: var(--danger-soft);
  color: var(--danger);
  box-shadow: none;
  transform: none;
}

.total-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  padding: 14px 2px 2px;
  margin-top: 10px;
  border-top: 1px solid var(--separator);
  font-size: 17px;
}
.total-row b {
  font-size: 24px;
}

.calc {
  margin-top: 12px;
  padding: 6px 12px;
  background: var(--surface-subtle);
  border-radius: var(--radius-sm);
}

.sale-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 16px;
}
.sale-actions .sale-primary {
  flex: 1 1 auto;
}

/* Confirmed redemption awaiting the sale outcome. */
.pending-redeem {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin-top: 12px;
  padding: 10px 12px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm);
  background: var(--accent-soft);
  font-size: 13px;
  line-height: 1.35;
}
.pending-redeem svg {
  flex: 0 0 auto;
  margin-top: 1px;
}
.sale-primary {
  background: var(--accent);
  color: var(--ink);
  min-height: 44px;
}
.sale-primary:hover {
  background: var(--accent);
  color: var(--ink);
  box-shadow: var(--shadow-offset);
}

/* --- done panel --- */

.sale-done {
  max-width: 560px;
  width: 100%;
  margin: 0 auto;
}
.done-rows {
  margin: 6px 0 18px;
}
.done-ok {
  color: var(--ok);
}
.done-btn {
  width: 100%;
  min-height: 44px;
}

/* --- redeem drawer --- */

.redeem {
  width: min(440px, 100vw);
}
.redeem-close {
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  min-height: 44px;
  padding: 0;
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink-soft);
}
.redeem-close:hover {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}
.redeem-note {
  font-size: 13px;
  margin: 0 0 12px;
}
.otp-input {
  font-size: 26px !important;
  letter-spacing: 0.35em;
  text-align: center;
}
.redeem-foot {
  justify-content: stretch;
}
.redeem-foot .redeem-submit {
  flex: 1 1 auto;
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

@media (max-width: 1023px) {
  .sale-grid,
  .sale-grid.solo {
    grid-template-columns: 1fr;
    justify-content: stretch;
  }
}

@media (max-width: 720px) {
  .catalog {
    grid-template-columns: 1fr;
  }
  .groups {
    flex-direction: row;
    flex-wrap: nowrap;
    overflow-x: auto;
  }
  .group-btn {
    white-space: nowrap;
  }
}
</style>
