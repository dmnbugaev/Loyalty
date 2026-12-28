<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import QRCode from "qrcode";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import Drawer from "../components/ui/Drawer.vue";
import { api, downloadFile } from "../api.js";
import { auth, FULL_ACCESS_ROLES, HISTORY_ROLES } from "../auth.js";

interface Entry {
  id: string;
  entryType: string;
  points: number;
  balanceAfter: number;
  reason: string | null;
  createdAt: string;
}

interface Card {
  member: {
    id: string;
    phone: string | null;
    cardNumber: number | null;
    lastName: string | null;
    firstName: string | null;
    middleName: string | null;
    birthDate: string | null;
    status: string;
    createdAt: string;
    anonymizedAt: string | null;
    fixedCashbackPercent: number | null;
  };
  account: { id: string; balancePoints: number; status: string };
  identities: { provider: string; verifiedAt: string }[];
}

interface Summary {
  purchasesCount: number;
  totalSpendMinor: number;
  avgCheckMinor: number | null;
  lastPurchaseAt: string | null;
  entriesCount: number;
}

const props = defineProps<{ id: string }>();
const router = useRouter();
const card = ref<Card | null>(null);
const entries = ref<Entry[]>([]);
const summary = ref<Summary | null>(null);
const error = ref("");
const actionError = ref("");
const actionNote = ref("");
const tab = ref<"operations" | "data" | "loya" | "actions">("operations");

/* Operations period filter (Teyca client card). */
const periodFrom = ref("");
const periodTo = ref("");
const exportBusy = ref(false);

const typeLabel: Record<string, string> = {
  accrual: "Начисление",
  redemption: "Списание",
  refund: "Возврат начисления",
  adjustment: "Корректировка",
  expire: "Сгорание",
  import_opening: "Входящий баланс",
};

interface ExpiryMonth { earnedPeriod: string; points: number; expiresAt: string }
interface Progress {
  tier: { key: string; name: string } | null;
  cashback: { percent: number; nextStepProgress: number | null } | null;
  fixedCashbackPercent: number | null;
  expiry: ExpiryMonth[];
  monthSpendMinor: number;
  previousMonthSpendMinor: number;
}

const adjustPoints = ref("");
const adjustReason = ref("");
const progress = ref<Progress | null>(null);

/* Фиксированный кешбэк: персональный процент вместо начисления по тратам. */
const fixedCashbackInput = ref("");
const fixedCashbackBusy = ref(false);
const fixedCashbackError = ref("");
const fixedCashbackNote = ref("");
const fixedCashbackInvalid = computed(() => {
  const raw = fixedCashbackInput.value.trim();
  if (raw === "") return false;
  const value = Number(raw);
  return !Number.isInteger(value) || value < 0 || value > 30;
});

async function saveFixedCashback(): Promise<void> {
  if (!card.value || fixedCashbackInvalid.value || fixedCashbackBusy.value) return;
  fixedCashbackError.value = "";
  fixedCashbackNote.value = "";
  fixedCashbackBusy.value = true;
  try {
    const raw = fixedCashbackInput.value.trim();
    await api.patch(`/v1/members/${props.id}`, {
      fixedCashbackPercent: raw === "" ? null : Number(raw),
    });
    await load();
    fixedCashbackNote.value =
      raw === ""
        ? "Кешбэк возвращён к начислению по тратам"
        : `Фиксированный кешбэк ${raw}% сохранён`;
  } catch (e) {
    fixedCashbackError.value = e instanceof Error ? e.message : "Ошибка сохранения";
  } finally {
    fixedCashbackBusy.value = false;
  }
}

/* Data tab edit form. */
const editPhone = ref("");
const editLastName = ref("");
const editFirstName = ref("");
const editMiddleName = ref("");
const editBirthDate = ref("");
const editBusy = ref(false);
const editError = ref("");
const editNote = ref("");

async function load(): Promise<void> {
  error.value = "";
  try {
    card.value = await api.get<Card>(`/v1/members/${props.id}`);
    const [history, progressResponse, summaryResponse] = await Promise.all([
      api.get<{ items: Entry[] }>(`/v1/ops/accounts/${props.id}/entries?limit=50`),
      api.get<Progress>(`/v1/ops/accounts/${props.id}/progress`),
      api.get<Summary>(`/v1/ops/accounts/${props.id}/summary`),
    ]);
    entries.value = history.items;
    progress.value = progressResponse;
    summary.value = summaryResponse;
    editPhone.value = card.value.member.phone ?? "";
    editLastName.value = card.value.member.lastName ?? "";
    editFirstName.value = card.value.member.firstName ?? "";
    editMiddleName.value = card.value.member.middleName ?? "";
    editBirthDate.value = card.value.member.birthDate ?? "";
    fixedCashbackInput.value =
      card.value.member.fixedCashbackPercent !== null
        ? String(card.value.member.fixedCashbackPercent)
        : "";
    fixedCashbackNote.value = "";
    fixedCashbackError.value = "";
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

async function toggleStatus(): Promise<void> {
  actionError.value = "";
  actionNote.value = "";
  if (!card.value) return;
  const next = card.value.member.status === "active" ? "blocked" : "active";
  try {
    await api.patch(`/v1/members/${props.id}/status`, { status: next });
    await load();
    actionNote.value = next === "blocked" ? "Счёт заблокирован" : "Счёт разблокирован";
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка";
  }
}

async function adjust(): Promise<void> {
  actionError.value = "";
  actionNote.value = "";
  try {
    await api.post("/v1/ops/adjustments", {
      memberId: props.id,
      points: Number(adjustPoints.value),
      reason: adjustReason.value,
    });
    adjustPoints.value = "";
    adjustReason.value = "";
    await load();
    actionNote.value = "Корректировка проведена";
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка корректировки";
  }
}

async function saveData(): Promise<void> {
  editError.value = "";
  editNote.value = "";
  editBusy.value = true;
  try {
    const phone = editPhone.value.trim();
    await api.patch(`/v1/members/${props.id}`, {
      ...(phone ? { phone } : {}),
      lastName: editLastName.value || null,
      firstName: editFirstName.value || null,
      middleName: editMiddleName.value || null,
      birthDate: editBirthDate.value || null,
    });
    await load();
    editNote.value = "Данные сохранены";
  } catch (e) {
    editError.value = e instanceof Error ? e.message : "Ошибка сохранения";
  } finally {
    editBusy.value = false;
  }
}

/** Экспорт операций за период — как «Экспорт» в карте клиента Тейки. */
async function exportOperations(): Promise<void> {
  exportBusy.value = true;
  try {
    const params = new URLSearchParams({ memberId: props.id });
    if (periodFrom.value) params.set("from", new Date(periodFrom.value).toISOString());
    if (periodTo.value) params.set("to", new Date(periodTo.value).toISOString());
    await downloadFile(`/v1/admin/export/operations?${params.toString()}`, "loya-operations.xlsx");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка экспорта";
  } finally {
    exportBusy.value = false;
  }
}

function fmtDate(value: string): string {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}

function fmtDay(value: string): string {
  return new Date(value).toLocaleDateString("ru-RU");
}

function fmtRub(minor: number): string {
  return `${(minor / 100).toLocaleString("ru-RU", { maximumFractionDigits: 0 })} ₽`;
}

/* ------------------------------------------------------------------ */
/* Member card: QR for the workstation + printable layout (ADR 0010)   */
/* ------------------------------------------------------------------ */

const cardQrOpen = ref(false);
const cardQrDataUrl = ref("");

async function showCardQr(): Promise<void> {
  if (!cardQrDataUrl.value) {
    // The QR carries the member UUID — the РМК scanner parses it from any text.
    cardQrDataUrl.value = await QRCode.toDataURL(props.id, { margin: 1, width: 360 });
  }
  cardQrOpen.value = true;
}

async function printMemberCard(): Promise<void> {
  if (!cardQrDataUrl.value && card.value) {
    cardQrDataUrl.value = await QRCode.toDataURL(props.id, { margin: 1, width: 360 });
  }
  window.print();
}

function memberName(): string {
  if (!card.value) return "Покупатель";
  // Anonymized clients carry no name any more (ADR 0025).
  if (card.value.member.anonymizedAt) return "Удалённый клиент";
  const c = card.value.member;
  return [c.lastName, c.firstName, c.middleName].filter(Boolean).join(" ") || "Покупатель";
}

const canManage = () =>
  auth.user !== null && FULL_ACCESS_ROLES.includes(auth.user.role);
const canExport = () =>
  auth.user !== null && FULL_ACCESS_ROLES.includes(auth.user.role);
/** Deleting (anonymizing) a client is audit-roles only (ADR 0025). */
const canDelete = () =>
  auth.user !== null && HISTORY_ROLES.includes(auth.user.role);

async function anonymize(): Promise<void> {
  if (!card.value) return;
  const confirmed = window.confirm(
    "Удалить клиента? Телефон, имя и привязки мессенджеров будут стёрты " +
      "безвозвратно. Баланс и история операций сохранятся в учёте.",
  );
  if (!confirmed) return;
  actionError.value = "";
  try {
    await api.del(`/v1/members/${props.id}`);
    void router.push("/members");
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка удаления";
  }
}
</script>

<template>
  <AppLayout>
    <nav class="breadcrumb" aria-label="Навигация">
      <router-link to="/members">Покупатели</router-link>
      <AppIcon name="chevronRight" :size="13" />
      <span>Карточка</span>
    </nav>

    <div class="page-head">
      <div class="titles" style="display: flex; gap: 14px; align-items: center;">
        <span class="avatar" style="width: 46px; height: 46px; font-size: 17px;" aria-hidden="true">
          {{ (memberName()[0] ?? "?").toUpperCase() }}
        </span>
        <div>
          <h1 style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
            {{ memberName() }}
            <span v-if="card?.member.anonymizedAt" class="chip archived">анонимизирован</span>
            <span v-else-if="card" class="chip" :class="card.member.status">
              {{ card.member.status === "active" ? "активен" : "заблокирован" }}
            </span>
          </h1>
          <p>
            <span class="mono">{{ card?.member.phone ?? "—" }}</span>
            <template v-if="card"> · с {{ fmtDate(card.member.createdAt) }}</template>
          </p>
        </div>
      </div>
      <div class="actions" v-if="card">
        <div style="text-align: right;">
          <div class="balance-hero">{{ card.account.balancePoints.toLocaleString("ru-RU") }}</div>
          <span class="muted" style="font-size: 12.5px;">
            баллов · {{ card.account.status === "active" ? "счёт активен" : "счёт заблокирован" }}
          </span>
        </div>
        <button type="button" class="ghost" @click="showCardQr">
          <AppIcon name="qr" :size="15" />
          Показать QR
        </button>
        <button type="button" class="ghost" @click="printMemberCard">
          <AppIcon name="printer" :size="15" />
          Печать карты
        </button>
        <button type="button" class="ghost" @click="router.back()">Назад</button>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <template v-if="card">
      <!-- Дашборд карты клиента, как в Тейке -->
      <section class="kpi-grid" aria-label="Показатели покупателя" v-if="summary">
        <div class="kpi">
          <span class="kpi-label">Сумма покупок</span>
          <b class="kpi-value num">{{ fmtRub(summary.totalSpendMinor) }}</b>
          <span class="kpi-foot">{{ summary.purchasesCount.toLocaleString("ru-RU") }} покупок</span>
        </div>
        <div class="kpi">
          <span class="kpi-label">Средний чек</span>
          <b class="kpi-value num">{{ summary.avgCheckMinor !== null ? fmtRub(summary.avgCheckMinor) : "—" }}</b>
          <span class="kpi-foot">по всем покупкам</span>
        </div>
        <div class="kpi">
          <span class="kpi-label">Операций</span>
          <b class="kpi-value num">{{ summary.entriesCount.toLocaleString("ru-RU") }}</b>
          <span class="kpi-foot">в журнале баллов</span>
        </div>
        <div class="kpi">
          <span class="kpi-label">Последняя покупка</span>
          <b class="kpi-value">{{ summary.lastPurchaseAt ? fmtDay(summary.lastPurchaseAt) : "—" }}</b>
          <span class="kpi-foot">{{ summary.lastPurchaseAt ? fmtDate(summary.lastPurchaseAt) : "покупок ещё не было" }}</span>
        </div>
      </section>

      <div class="tabs" role="tablist" aria-label="Разделы карточки">
        <button
          type="button"
          class="tab"
          :class="{ on: tab === 'operations' }"
          role="tab"
          :aria-selected="tab === 'operations'"
          @click="tab = 'operations'"
        >
          Операции
          <span class="count">{{ entries.length }}</span>
        </button>
        <button
          type="button"
          class="tab"
          :class="{ on: tab === 'data' }"
          role="tab"
          :aria-selected="tab === 'data'"
          @click="tab = 'data'"
        >
          Данные
        </button>
        <button
          type="button"
          class="tab"
          :class="{ on: tab === 'loya' }"
          role="tab"
          :aria-selected="tab === 'loya'"
          @click="tab = 'loya'"
        >
          Лояльность
        </button>
        <button
          v-if="canManage()"
          type="button"
          class="tab"
          :class="{ on: tab === 'actions' }"
          role="tab"
          :aria-selected="tab === 'actions'"
          @click="tab = 'actions'"
        >
          Действия
        </button>
      </div>

      <!-- Операции: фильтр по периоду + Обновить + Экспорт -->
      <div v-if="tab === 'operations'">
        <div class="toolbar" style="flex-wrap: wrap;">
          <label class="faint" style="font-size: 13px;">Период</label>
          <input v-model="periodFrom" type="date" style="width: 150px;" />
          <span class="faint">—</span>
          <input v-model="periodTo" type="date" style="width: 150px;" />
          <button type="button" class="ghost" @click="load">
            <AppIcon name="refresh" :size="15" />
            Обновить
          </button>
          <span class="grow" />
          <button
            v-if="canExport()"
            type="button"
            class="ghost"
            :disabled="exportBusy"
            @click="exportOperations"
          >
            <AppIcon name="file" :size="15" />
            {{ exportBusy ? "Готовим…" : "Экспорт" }}
          </button>
        </div>

        <div class="table-wrap" v-if="entries.length">
          <table class="list">
            <thead>
              <tr>
                <th>Когда</th>
                <th>Тип</th>
                <th style="text-align: right;">Баллы</th>
                <th style="text-align: right;">Баланс</th>
                <th>Основание</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="entry in entries" :key="entry.id">
                <td class="muted" style="white-space: nowrap;">{{ fmtDate(entry.createdAt) }}</td>
                <td>{{ typeLabel[entry.entryType] ?? entry.entryType }}</td>
                <td
                  class="num"
                  style="text-align: right; font-weight: 600;"
                  :style="{ color: entry.points > 0 ? 'var(--ok)' : 'var(--danger)' }"
                >
                  {{ entry.points > 0 ? "+" : "" }}{{ entry.points.toLocaleString("ru-RU") }}
                </td>
                <td class="num muted" style="text-align: right;">{{ entry.balanceAfter.toLocaleString("ru-RU") }}</td>
                <td class="muted" style="font-size: 13px;">{{ entry.reason ?? "" }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty">
          <span class="empty-icon"><AppIcon name="inbox" :size="20" /></span>
          Операций пока нет
        </div>
      </div>

      <!-- Данные: редактирование полей -->
      <form v-else-if="tab === 'data'" class="panel" style="max-width: 640px;" @submit.prevent="saveData">
        <div class="panel-head">
          <div>
            <h2>Персональные данные</h2>
            <p>исправляйте опечатки и дополняйте профиль</p>
          </div>
        </div>
        <div class="grid-2">
          <div class="field">
            <label for="d-phone">Телефон</label>
            <input id="d-phone" v-model="editPhone" autocomplete="off" inputmode="tel" />
          </div>
          <div class="field">
            <label for="d-last">Фамилия</label>
            <input id="d-last" v-model="editLastName" autocomplete="off" />
          </div>
          <div class="field">
            <label for="d-first">Имя</label>
            <input id="d-first" v-model="editFirstName" autocomplete="off" />
          </div>
          <div class="field">
            <label for="d-middle">Отчество</label>
            <input id="d-middle" v-model="editMiddleName" autocomplete="off" />
          </div>
          <div class="field">
            <label for="d-birth">Дата рождения</label>
            <input id="d-birth" v-model="editBirthDate" type="date" />
          </div>
        </div>
        <div v-if="editError" class="error-note" role="alert">{{ editError }}</div>
        <div v-if="editNote" class="ok-note"><AppIcon name="check" :size="15" />{{ editNote }}</div>
        <button type="submit" :disabled="editBusy">
          {{ editBusy ? "Сохраняем…" : "Сохранить изменения" }}
        </button>
      </form>

      <!-- Лояльность -->
      <div v-else-if="tab === 'loya'" class="split-2">
        <div class="panel" v-if="progress">
          <div class="panel-head">
            <div>
              <h2>Статус и кешбэк</h2>
              <p>по тратам прошлого месяца</p>
            </div>
            <span v-if="progress.fixedCashbackPercent !== null" class="chip" title="Персональный фиксированный процент">фикс. {{ progress.fixedCashbackPercent }}%</span>
            <span v-if="progress.tier" class="chip active" style="font-size: 13px;">{{ progress.tier.name }}</span>
          </div>
          <template v-if="progress.cashback">
            <div class="stat-line">
              <span class="label"><AppIcon name="trendingUp" :size="15" /> Кешбэк в этом месяце</span>
              <span class="value">{{ progress.cashback.percent }}%</span>
            </div>
            <div class="stat-line">
              <span class="label"><AppIcon name="wallet" :size="15" /> Траты за месяц</span>
              <span class="value">{{ fmtRub(progress.monthSpendMinor) }}</span>
            </div>
            <div class="stat-line">
              <span class="label"><AppIcon name="calendar" :size="15" /> Траты в прошлом месяце</span>
              <span class="value">{{ fmtRub(progress.previousMonthSpendMinor) }}</span>
            </div>
            <template v-if="progress.cashback.nextStepProgress !== null">
              <div class="progress" style="margin-top: 10px;">
                <i :style="{ width: `${Math.round(progress.cashback.nextStepProgress * 100)}%` }" />
              </div>
              <p class="muted" style="font-size: 12.5px; margin: 6px 0 0;">
                до следующего процента — {{ Math.round(progress.cashback.nextStepProgress * 100) }}%
              </p>
            </template>
          </template>
          <p v-else class="muted" style="margin: 0; font-size: 13.5px;">
            Правило «Личный кешбэк» не настроено — проценты и статусы не считаются.
          </p>
        </div>

        <div class="panel" v-if="canManage()">
          <div class="panel-head">
            <div>
              <h2>Фиксированный кешбэк</h2>
              <p>персональный процент вместо начисления по тратам</p>
            </div>
          </div>
          <div class="field">
            <label for="fixed-cashback">Процент 0–30 (пусто — обычный, по тратам)</label>
            <input
              id="fixed-cashback"
              v-model="fixedCashbackInput"
              type="number"
              inputmode="numeric"
              min="0"
              max="30"
              step="1"
              class="num"
              placeholder="например 10"
            />
          </div>
          <p class="muted" style="margin: -6px 0 12px; font-size: 12.5px;">
            начисления и превью на кассе считают именно этот процент; акции
            начисления остаются сильнее него
          </p>
          <div v-if="fixedCashbackInvalid" class="error-note" role="alert">
            Процент — целое число от 0 до 30.
          </div>
          <div v-if="fixedCashbackError" class="error-note" role="alert">{{ fixedCashbackError }}</div>
          <div v-if="fixedCashbackNote" class="ok-note"><AppIcon name="check" :size="15" />{{ fixedCashbackNote }}</div>
          <button
            type="button"
            :disabled="fixedCashbackInvalid || fixedCashbackBusy"
            @click="saveFixedCashback"
          >
            {{ fixedCashbackBusy ? "Сохраняем…" : "Сохранить процент" }}
          </button>
        </div>

        <div>
          <div class="panel" v-if="progress && progress.expiry.length" style="margin-bottom: 16px;">
            <div class="panel-head">
              <div>
                <h2>Сгорают по сроку годности</h2>
                <p>баллы сгорают, если их не тратить</p>
              </div>
            </div>
            <div
              v-for="month in progress.expiry"
              :key="month.earnedPeriod"
              class="stat-line"
            >
              <span class="label"><AppIcon name="calendar" :size="15" /> до {{ new Date(month.expiresAt).toLocaleDateString("ru-RU") }}</span>
              <span class="value">{{ month.points.toLocaleString("ru-RU") }} б.</span>
            </div>
          </div>

          <div class="panel" v-if="card.identities.length">
            <div class="panel-head">
              <div>
                <h2>Подтверждения</h2>
                <p>куда приходят коды списания</p>
              </div>
            </div>
            <div v-for="identity in card.identities" :key="identity.provider" class="stat-line">
              <span class="label"><AppIcon name="send" :size="15" /> {{ identity.provider === "telegram" ? "Telegram" : identity.provider }}</span>
              <span class="muted" style="font-size: 12.5px;">привязан {{ fmtDate(identity.verifiedAt) }}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Действия -->
      <div v-else-if="tab === 'actions'" class="split-2">
        <div v-if="card.member.anonymizedAt" class="panel">
          <div class="panel-head">
            <div>
              <h2>Клиент удалён</h2>
              <p>личные данные стёрты, история операций сохранена (ADR 0025)</p>
            </div>
          </div>
          <p class="muted" style="margin: 0; font-size: 13px;">
            Балансовые операции по анонимизированному клиенту недоступны. Найти
            карточку снова можно по номеру карты.
          </p>
        </div>

        <template v-else>
          <div class="panel">
            <div class="panel-head">
              <div>
                <h2>Блокировка счёта</h2>
                <p>заблокированный счёт не участвует в начислениях и списаниях</p>
              </div>
            </div>
            <div v-if="actionError" class="error-note">{{ actionError }}</div>
            <div v-if="actionNote" class="ok-note"><AppIcon name="check" :size="15" />{{ actionNote }}</div>
            <button v-if="card.member.status === 'active'" type="button" class="danger" @click="toggleStatus">
              <AppIcon name="lock" :size="15" />
              Заблокировать счёт
            </button>
            <button v-else type="button" @click="toggleStatus">Разблокировать счёт</button>
          </div>

          <form class="panel" @submit.prevent="adjust">
            <div class="panel-head">
              <div>
                <h2>Корректировка баланса</h2>
                <p>проводится с причиной — попадает в журнал</p>
              </div>
            </div>
            <div class="grid-2">
              <div class="field">
                <label for="adj-points">Баллы, ±</label>
                <input id="adj-points" v-model="adjustPoints" placeholder="Например, 5 или -3" />
              </div>
              <div class="field">
                <label for="adj-reason">Причина (обязательна)</label>
                <input id="adj-reason" v-model="adjustReason" placeholder="Почему корректируем" />
              </div>
            </div>
            <button type="submit" :disabled="!adjustPoints || !adjustReason">Провести корректировку</button>
          </form>

          <div v-if="canDelete()" class="panel" style="grid-column: 1 / -1;">
            <div class="panel-head">
              <div>
                <h2>Удаление клиента</h2>
                <p>стирает личные данные, сохраняет историю операций (ADR 0025)</p>
              </div>
            </div>
            <p class="muted" style="margin: 0 0 12px; font-size: 13px;">
              Телефон, ФИО, дата рождения и привязки мессенджеров будут стёрты
              безвозвратно; баланс и журнал останутся. Если нужно обнулить
              баланс — сначала проведите корректировку выше.
            </p>
            <button type="button" class="danger" @click="anonymize">
              <AppIcon name="alert" :size="15" />
              Удалить (анонимизировать)
            </button>
          </div>
        </template>
      </div>
    </template>

    <!-- Карта покупателя: показать QR кассиру -->
    <Drawer :open="cardQrOpen" title="Карта покупателя" subtitle="для идентификации на кассе" @close="cardQrOpen = false">
      <div v-if="card" style="display: grid; justify-items: center; gap: 14px; padding: 8px 0;">
        <img
          v-if="cardQrDataUrl"
          :src="cardQrDataUrl"
          alt="QR-код карты покупателя"
          style="width: 260px; height: 260px; border: 1px solid var(--border); border-radius: 12px; padding: 10px; background: #fff;"
        />
        <div style="text-align: center;">
          <div class="mono" style="font-size: 26px; font-weight: 700; letter-spacing: 2px;">
            {{ card.member.cardNumber ?? "—" }}
          </div>
          <p class="muted" style="margin: 6px 0 0; font-size: 13px;">
            {{ memberName() }} · {{ card.member.phone ?? "—" }}
          </p>
        </div>
        <p class="muted" style="margin: 0; font-size: 13px; text-align: center;">
          Покажите QR кассиру — сканер РМК распознает карту, либо продиктуйте номер карты
        </p>
        <button type="button" class="ghost" @click="printMemberCard">
          <AppIcon name="printer" :size="15" />
          Распечатать карту
        </button>
      </div>
    </Drawer>

    <!-- Печатный макет карты (виден только при печати) -->
    <div v-if="card" class="print-card" aria-hidden="true">
      <div class="print-card-inner">
        <div class="print-brand">Бонусная карта</div>
        <img v-if="cardQrDataUrl" :src="cardQrDataUrl" alt="" class="print-qr" @error="() => {}" />
        <div class="print-number">{{ card.member.cardNumber ?? "" }}</div>
        <div class="print-name">{{ memberName() }}</div>
        <div class="print-phone">{{ card.member.phone }}</div>
        <div class="print-hint">Покажите карту кассиру при покупке</div>
      </div>
    </div>
  </AppLayout>
</template>

<style scoped>
/* Печать карты: скрываем кабинет, оставляем только макет (ADR 0010). */
.print-card {
  display: none;
}

@media print {
  body :deep(.app-shell),
  body :deep(.page-head),
  body :deep(.split),
  body :deep(.panel),
  body :deep(.breadcrumb) {
    display: none !important;
  }
  .print-card {
    display: block;
    position: fixed;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #fff;
  }
  .print-card-inner {
    width: 320px;
    border: 2px solid #111;
    border-radius: 18px;
    padding: 22px;
    text-align: center;
    font-family: var(--font-sans, system-ui, sans-serif);
    color: #111;
    background: #fff;
  }
  .print-brand {
    font-size: 15px;
    font-weight: 800;
    letter-spacing: 3px;
    text-transform: uppercase;
    margin-bottom: 12px;
  }
  .print-qr {
    width: 210px;
    height: 210px;
    margin: 0 auto 12px;
    display: block;
  }
  .print-number {
    font-size: 30px;
    font-weight: 800;
    letter-spacing: 4px;
    font-variant-numeric: tabular-nums;
  }
  .print-name {
    font-size: 16px;
    margin-top: 6px;
  }
  .print-phone {
    font-size: 14px;
    color: #444;
    margin-top: 2px;
  }
  .print-hint {
    margin-top: 14px;
    font-size: 11px;
    color: #666;
  }
}
</style>
