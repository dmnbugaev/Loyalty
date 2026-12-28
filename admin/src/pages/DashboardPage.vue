<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import Sparkline from "../components/ui/Sparkline.vue";
import { api } from "../api.js";
import { auth, FULL_ACCESS_ROLES } from "../auth.js";

interface DailyPoint {
  day: string;
  accrualPoints: number;
  redemptionPoints: number;
  newMembers: number;
}

interface Overview {
  membersTotal: number;
  membersNew: number;
  accrualCount: number;
  accrualPoints: number;
  redemptionCount: number;
  redemptionPoints: number;
  outstandingBalance: number;
  activePromotions: number;
  slots: {
    max: number;
    used: number;
    byTenant: {
      tenantId: string;
      tenantName: string;
      active: number;
      scheduled: number;
    }[];
  };
  dailySeries?: DailyPoint[];
  recentEntries: { id: string; entryType: string; points: number; createdAt: string; phone: string }[];
}

const overview = ref<Overview | null>(null);
const error = ref("");

/** РМК shortcuts and rules tuning are full-access only (not marketer/smm). */
const hasFullAccess = computed(
  () => auth.user !== null && FULL_ACCESS_ROLES.includes(auth.user.role),
);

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

const accrualSeries = computed(() => overview.value?.dailySeries?.map((d) => d.accrualPoints) ?? []);
const redemptionSeries = computed(() => overview.value?.dailySeries?.map((d) => d.redemptionPoints) ?? []);
const memberSeries = computed(() => overview.value?.dailySeries?.map((d) => d.newMembers) ?? []);

function fmtDate(value: string): string {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}

function fmtNum(value: number): string {
  return value.toLocaleString("ru-RU");
}

const slotsShare = computed(() => {
  const slots = overview.value?.slots;
  if (!slots || slots.max === 0) return 0;
  return slots.used / slots.max;
});
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Обзор</h1>
        <p>Метрики за последние 30 дней {{ auth.user?.role === 'super_admin' ? 'по обеим сетям' : 'по вашей сети' }}</p>
      </div>
      <div class="actions">
        <router-link
          v-if="hasFullAccess"
          to="/rmk"
          target="_blank"
          class="btn subtle"
        >
          <AppIcon name="ops" :size="16" />
          Открыть кассу
        </router-link>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <template v-if="overview">
      <section class="kpi-grid" aria-label="Ключевые метрики">
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon"><AppIcon name="users" :size="16" /></span>
            <span class="kpi-label">Покупателей всего</span>
          </div>
          <div class="kpi-value">{{ fmtNum(overview.membersTotal) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">
              <span v-if="overview.membersNew" class="delta up">
                <AppIcon name="trendingUp" :size="12" /> +{{ overview.membersNew }}
              </span>
              новых
            </span>
            <span v-if="memberSeries.length > 1" class="spark"><Sparkline :values="memberSeries" :width="84" :height="30" /></span>
          </div>
        </div>

        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon ok"><AppIcon name="trendingUp" :size="16" /></span>
            <span class="kpi-label">Начислено баллов</span>
          </div>
          <div class="kpi-value">+{{ fmtNum(overview.accrualPoints) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub"><b>{{ fmtNum(overview.accrualCount) }}</b> операций</span>
            <span v-if="accrualSeries.length > 1" class="spark" style="color: var(--ok-dot);">
              <Sparkline :values="accrualSeries" :width="84" :height="30" />
            </span>
          </div>
        </div>

        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon danger"><AppIcon name="trendingDown" :size="16" /></span>
            <span class="kpi-label">Списано баллов</span>
          </div>
          <div class="kpi-value">−{{ fmtNum(overview.redemptionPoints) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub"><b>{{ fmtNum(overview.redemptionCount) }}</b> операций</span>
            <span v-if="redemptionSeries.length > 1" class="spark" style="color: var(--danger-dot);">
              <Sparkline :values="redemptionSeries" :width="84" :height="30" />
            </span>
          </div>
        </div>

        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon warn"><AppIcon name="wallet" :size="16" /></span>
            <span class="kpi-label">Бонусные обязательства</span>
          </div>
          <div class="kpi-value">{{ fmtNum(overview.outstandingBalance) }} <small>б.</small></div>
          <div class="kpi-foot">
            <span class="kpi-sub">баллы на счетах покупателей</span>
          </div>
        </div>
      </section>

      <div class="split">
        <section v-if="hasFullAccess" aria-label="Последние операции">
          <div class="panel-head" style="padding: 0 4px;">
            <div>
              <h2>Последние операции</h2>
              <p>живая лента проводок журнала</p>
            </div>
            <router-link
              v-if="hasFullAccess"
              to="/rmk"
              target="_blank"
              class="btn ghost sm"
              >РМК</router-link
            >
          </div>
          <div class="table-wrap" v-if="overview.recentEntries.length">
            <table class="list">
              <thead>
                <tr>
                  <th>Когда</th>
                  <th>Тип</th>
                  <th>Покупатель</th>
                  <th style="text-align: right;">Баллы</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="entry in overview.recentEntries" :key="entry.id">
                  <td class="muted" style="white-space: nowrap;">{{ fmtDate(entry.createdAt) }}</td>
                  <td>{{ typeLabel[entry.entryType] ?? entry.entryType }}</td>
                  <td class="mono">{{ entry.phone }}</td>
                  <td
                    class="num"
                    style="text-align: right; font-weight: 600;"
                    :style="{ color: entry.points > 0 ? 'var(--ok)' : 'var(--danger)' }"
                  >
                    {{ entry.points > 0 ? "+" : "" }}{{ fmtNum(entry.points) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else class="empty panel">
            <span class="empty-icon"><AppIcon name="inbox" :size="20" /></span>
            Операций пока нет. Начните с
            <router-link to="/analytics">операции начисления</router-link>.
          </div>
        </section>

        <aside class="panel" aria-label="Программа и слоты">
          <div class="panel-head" style="margin-bottom: 10px;">
            <h2 style="margin: 0;">Акции и слоты</h2>
          </div>
          <div class="stat-line">
            <span class="label"><AppIcon name="tag" :size="15" /> Активных акций</span>
            <span class="value">{{ overview.activePromotions }}</span>
          </div>
          <!-- Лимит слотов действует на каждую сеть отдельно; у супер-админа
               показываем занятость по сетям, у сети — её занятость и прогресс. -->
          <template v-if="overview.slots.byTenant.length > 1">
            <div
              v-for="entry in overview.slots.byTenant"
              :key="entry.tenantId"
              class="stat-line"
            >
              <span class="label"><AppIcon name="calendar" :size="15" /> {{ entry.tenantName }}</span>
              <span class="value num">{{ entry.active }} / {{ overview.slots.max }}</span>
            </div>
          </template>
          <template v-else>
            <div class="stat-line">
              <span class="label"><AppIcon name="calendar" :size="15" /> Занято слотов</span>
              <span class="value">{{ overview.slots.used }} / {{ overview.slots.max }}</span>
            </div>
            <div class="progress" style="margin: 6px 0 12px;">
              <i :style="{ width: `${Math.round(slotsShare * 100)}%` }" />
            </div>
          </template>
          <div v-if="hasFullAccess" class="stat-line" style="border-top: 1px solid var(--border); padding-top: 12px;">
            <span class="label"><AppIcon name="sliders" :size="15" /> Правила начисления</span>
            <router-link to="/rules" class="btn link sm">Настроить</router-link>
          </div>
          <div class="stat-line" :style="hasFullAccess ? '' : 'border-top: 1px solid var(--border); padding-top: 12px;'">
            <span class="label"><AppIcon name="chart" :size="15" /> Аналитика</span>
            <router-link to="/analytics" class="btn link sm">Открыть</router-link>
          </div>
        </aside>
      </div>
    </template>
  </AppLayout>
</template>
