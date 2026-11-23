<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import { api, downloadFile } from "../api.js";
import { auth } from "../auth.js";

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
    phone: string;
    lastName: string | null;
    firstName: string | null;
    middleName: string | null;
    birthDate: string | null;
    status: string;
    createdAt: string;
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
  expiry: ExpiryMonth[];
  monthSpendMinor: number;
  previousMonthSpendMinor: number;
}

const adjustPoints = ref("");
const adjustReason = ref("");
const progress = ref<Progress | null>(null);

/* Data tab edit form. */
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
    editLastName.value = card.value.member.lastName ?? "";
    editFirstName.value = card.value.member.firstName ?? "";
    editMiddleName.value = card.value.member.middleName ?? "";
    editBirthDate.value = card.value.member.birthDate ?? "";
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
    await api.patch(`/v1/members/${props.id}`, {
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

function memberName(): string {
  if (!card.value) return "Покупатель";
  const c = card.value.member;
  return [c.lastName, c.firstName, c.middleName].filter(Boolean).join(" ") || "Покупатель";
}

const canManage = () => auth.user?.role === "super_admin" || auth.user?.role === "tenant_admin";
const canExport = () =>
  auth.user?.role === "super_admin" || auth.user?.role === "tenant_admin" || auth.user?.role === "manager";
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
            <span v-if="card" class="chip" :class="card.member.status">
              {{ card.member.status === "active" ? "активен" : "заблокирован" }}
            </span>
          </h1>
          <p>
            <span class="mono">{{ card?.member.phone }}</span>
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
      </div>
    </template>
  </AppLayout>
</template>
