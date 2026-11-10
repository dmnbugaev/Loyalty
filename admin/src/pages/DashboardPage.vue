<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";

interface Overview {
  membersTotal: number;
  membersNew: number;
  accrualCount: number;
  accrualPoints: number;
  redemptionCount: number;
  redemptionPoints: number;
  outstandingBalance: number;
  activePromotions: number;
  slots: { max: number; used: number };
  recentEntries: { id: string; entryType: string; points: number; createdAt: string; phone: string }[];
}

const overview = ref<Overview | null>(null);
const error = ref("");

const typeLabel: Record<string, string> = {
  accrual: "Начисление",
  redemption: "Списание",
  refund: "Возврат",
  adjustment: "Корректировка",
  expire: "Сгорание",
  import_opening: "Входящий баланс",
};

onMounted(async () => {
  try {
    overview.value = await api.get<Overview>("/v1/admin/analytics");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
});

function fmtDate(value: string): string {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Обзор</h1>
      <p>метрики за последние 30 дней</p>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>
    <template v-if="overview">
      <div class="tiles" style="margin-bottom: 24px;">
        <div class="tile">
          <div class="label">Покупателей всего</div>
          <div class="value num">{{ overview.membersTotal }}</div>
          <div class="label">новых за период: <span class="num">{{ overview.membersNew }}</span></div>
        </div>
        <div class="tile">
          <div class="label">Начислено баллов</div>
          <div class="value num">+{{ overview.accrualPoints }}</div>
          <div class="label">операций: <span class="num">{{ overview.accrualCount }}</span></div>
        </div>
        <div class="tile">
          <div class="label">Списано баллов</div>
          <div class="value num">−{{ overview.redemptionPoints }}</div>
          <div class="label">операций: <span class="num">{{ overview.redemptionCount }}</span></div>
        </div>
        <div class="tile">
          <div class="label">Бонусные обязательства</div>
          <div class="value num">{{ overview.outstandingBalance }}</div>
          <div class="label">сумма баллов на счетах</div>
        </div>
        <div class="tile">
          <div class="label">Активные акции</div>
          <div class="value num">{{ overview.activePromotions }}</div>
          <div class="label">слоты: {{ overview.slots.used }} из {{ overview.slots.max }}</div>
          <div class="slots" style="margin-top: 8px;">
            <i v-for="i in overview.slots.max" :key="i" :class="{ used: i <= overview.slots.used }" />
          </div>
        </div>
      </div>

      <h2 style="margin-bottom: 10px;">Последние операции</h2>
      <table class="list" v-if="overview.recentEntries.length">
        <thead>
          <tr><th>Когда</th><th>Тип</th><th>Покупатель</th><th style="text-align: right;">Баллы</th></tr>
        </thead>
        <tbody>
          <tr v-for="entry in overview.recentEntries" :key="entry.id">
            <td class="muted">{{ fmtDate(entry.createdAt) }}</td>
            <td>{{ typeLabel[entry.entryType] ?? entry.entryType }}</td>
            <td class="mono">{{ entry.phone }}</td>
            <td class="mono" style="text-align: right; font-weight: 600;" :style="{ color: entry.points > 0 ? 'var(--ok)' : 'var(--danger)' }">
              {{ entry.points > 0 ? "+" : "" }}{{ entry.points }}
            </td>
          </tr>
        </tbody>
      </table>
      <div v-else class="empty panel">
        Операций пока нет. Начните с <router-link to="/ops">операции начисления</router-link>.
      </div>
    </template>
  </AppLayout>
</template>
