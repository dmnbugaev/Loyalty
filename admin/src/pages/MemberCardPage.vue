<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";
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

const props = defineProps<{ id: string }>();
const router = useRouter();
const card = ref<Card | null>(null);
const entries = ref<Entry[]>([]);
const error = ref("");
const actionError = ref("");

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

async function load(): Promise<void> {
  error.value = "";
  try {
    card.value = await api.get<Card>(`/v1/members/${props.id}`);
    const [history, progressResponse] = await Promise.all([
      api.get<{ items: Entry[] }>(`/v1/ops/accounts/${props.id}/entries?limit=50`),
      api.get<Progress>(`/v1/ops/accounts/${props.id}/progress`),
    ]);
    entries.value = history.items;
    progress.value = progressResponse;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

async function toggleStatus(): Promise<void> {
  actionError.value = "";
  if (!card.value) return;
  const next = card.value.member.status === "active" ? "blocked" : "active";
  try {
    await api.patch(`/v1/members/${props.id}/status`, { status: next });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка";
  }
}

async function adjust(): Promise<void> {
  actionError.value = "";
  try {
    await api.post("/v1/ops/adjustments", {
      memberId: props.id,
      points: Number(adjustPoints.value),
      reason: adjustReason.value,
    });
    adjustPoints.value = "";
    adjustReason.value = "";
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка корректировки";
  }
}

function fmtDate(value: string): string {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}

const canManage = () => auth.user?.role === "super_admin" || auth.user?.role === "tenant_admin";
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div>
        <h1>
          {{ card ? [card.member.lastName, card.member.firstName].filter(Boolean).join(" ") || "Покупатель" : "Покупатель" }}
        </h1>
        <p v-if="card"><span class="mono">{{ card.member.phone }}</span> · с {{ fmtDate(card.member.createdAt) }}</p>
      </div>
      <button type="button" class="ghost" @click="router.back()">← Назад</button>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>

    <div class="two-col" v-if="card">
      <div>
        <div class="panel">
          <div class="muted" style="font-size: 13px;">Баланс</div>
          <div class="balance-hero">{{ card.account.balancePoints }}</div>
          <div class="muted" style="font-size: 13px; margin-top: 2px;">
            баллов · счёт {{ card.account.status === "active" ? "активен" : "заблокирован" }}
          </div>
        </div>
        <div class="panel" style="margin-top: 16px;" v-if="progress">
          <div class="row-actions" style="justify-content: space-between; align-items: baseline; margin-bottom: 6px;">
            <h2 style="margin: 0;">Статус «Лоя»</h2>
            <span v-if="progress.tier" class="chip active" style="font-size: 14px;">{{ progress.tier.name }}</span>
          </div>
          <template v-if="progress.cashback">
            <div class="muted" style="font-size: 13px;">
              Кешбэк в этом месяце: <b>{{ progress.cashback.percent }}%</b>
              · траты {{ (progress.monthSpendMinor / 100).toLocaleString("ru-RU") }} ₽
            </div>
            <div
              v-if="progress.cashback.nextStepProgress !== null"
              style="height: 8px; border-radius: 4px; background: var(--line); margin-top: 8px; overflow: hidden;"
            >
              <div
                style="height: 100%; border-radius: 4px; background: var(--accent, #2e7cf6);"
                :style="{ width: `${Math.round(progress.cashback.nextStepProgress * 100)}%` }"
              />
            </div>
            <div class="muted" style="font-size: 12px; margin-top: 4px;">
              до следующего процента {{ Math.round((progress.cashback.nextStepProgress ?? 0) * 100) }}%
            </div>
          </template>
          <div v-else class="muted" style="font-size: 13px;">
            Правило «Личный кешбэк» не настроено — проценты и статусы не считаются.
          </div>
          <div v-if="progress.expiry.length" style="margin-top: 12px; border-top: 1px solid var(--line); padding-top: 10px;">
            <div class="muted" style="font-size: 13px; margin-bottom: 4px;">Сгорают по сроку годности:</div>
            <div v-for="month in progress.expiry" :key="month.earnedPeriod" class="muted" style="font-size: 13px;">
              {{ month.points }} б. — до {{ new Date(month.expiresAt).toLocaleDateString("ru-RU") }}
            </div>
          </div>
        </div>
        <div class="panel" style="margin-top: 16px;" v-if="card.identities.length">
          <h2 style="margin-bottom: 8px;">Подтверждения</h2>
          <div v-for="identity in card.identities" :key="identity.provider" class="muted" style="font-size: 14px;">
            {{ identity.provider === "telegram" ? "Telegram" : identity.provider }} — привязан {{ fmtDate(identity.verifiedAt) }}
          </div>
        </div>
        <div class="panel" style="margin-top: 16px;" v-if="canManage()">
          <h2 style="margin-bottom: 8px;">Действия</h2>
          <div v-if="actionError" class="error-note">{{ actionError }}</div>
          <div class="row-actions">
            <button v-if="card.member.status === 'active'" type="button" class="danger" @click="toggleStatus">
              Заблокировать счёт
            </button>
            <button v-else type="button" @click="toggleStatus">Разблокировать счёт</button>
          </div>
          <form style="margin-top: 18px; border-top: 1px solid var(--line); padding-top: 14px;" @submit.prevent="adjust">
            <div class="grid-2">
              <div class="field">
                <label for="adj-points">Корректировка, ±баллы</label>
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
      </div>

      <div>
        <h2 style="margin-bottom: 10px;">История операций</h2>
        <table class="list" v-if="entries.length">
          <thead>
            <tr><th>Когда</th><th>Тип</th><th style="text-align: right;">Баллы</th><th style="text-align: right;">Баланс</th><th>Основание</th></tr>
          </thead>
          <tbody>
            <tr v-for="entry in entries" :key="entry.id">
              <td class="muted">{{ fmtDate(entry.createdAt) }}</td>
              <td>{{ typeLabel[entry.entryType] ?? entry.entryType }}</td>
              <td class="mono" style="text-align: right; font-weight: 600;" :style="{ color: entry.points > 0 ? 'var(--ok)' : 'var(--danger)' }">
                {{ entry.points > 0 ? "+" : "" }}{{ entry.points }}
              </td>
              <td class="mono muted" style="text-align: right;">{{ entry.balanceAfter }}</td>
              <td class="muted" style="font-size: 13px;">{{ entry.reason ?? "" }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="empty panel">Операций пока нет.</div>
      </div>
    </div>
  </AppLayout>
</template>
