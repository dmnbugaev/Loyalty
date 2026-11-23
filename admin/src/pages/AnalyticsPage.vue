<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import { api } from "../api.js";

interface DailyPoint {
  day: string;
  accrualPoints: number;
  redemptionPoints: number;
  newMembers: number;
}

interface Overview {
  range: { from: string; to: string };
  membersTotal: number;
  membersNew: number;
  accrualCount: number;
  accrualPoints: number;
  redemptionCount: number;
  redemptionPoints: number;
  outstandingBalance: number;
  activePromotions: number;
  slots: { max: number; used: number; byTenant: { tenantName: string; active: number; scheduled: number }[] };
  dailySeries?: DailyPoint[];
}

const overview = ref<Overview | null>(null);
const error = ref("");
const from = ref("");
const to = ref("");

async function load(): Promise<void> {
  error.value = "";
  try {
    const params = new URLSearchParams();
    if (from.value) params.set("from", new Date(from.value).toISOString());
    if (to.value) params.set("to", new Date(to.value).toISOString());
    const query = params.toString() ? `?${params.toString()}` : "";
    overview.value = await api.get<Overview>(`/v1/admin/analytics${query}`);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

/* Mirrored daily bars: accruals up (green), redemptions down (red). */
const CHART_W = 720;
const CHART_H = 180;

const chart = computed(() => {
  const series = overview.value?.dailySeries ?? [];
  if (series.length === 0) return null;
  const max = Math.max(1, ...series.map((d) => Math.max(d.accrualPoints, d.redemptionPoints)));
  const plotH = (CHART_H - 24) / 2;
  const step = CHART_W / series.length;
  const barW = Math.max(3, Math.min(14, step * 0.55));
  const bars = series.map((d, i) => {
    const cx = i * step + step / 2;
    const upH = (d.accrualPoints / max) * plotH;
    const downH = (d.redemptionPoints / max) * plotH;
    const mid = 12 + plotH;
    return {
      x: cx - barW / 2,
      up: mid - upH,
      upH,
      down: mid,
      downH,
      day: d.day,
      accrualPoints: d.accrualPoints,
      redemptionPoints: d.redemptionPoints,
    };
  });
  return { bars, mid: 12 + plotH, barW };
});

function fmtNum(value: number): string {
  return value.toLocaleString("ru-RU");
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Аналитика</h1>
        <p v-if="overview">
          период: {{ new Date(overview.range.from).toLocaleDateString("ru-RU") }} —
          {{ new Date(overview.range.to).toLocaleDateString("ru-RU") }}
        </p>
      </div>
      <div class="actions">
        <div class="toolbar" style="margin-bottom: 0;">
          <label class="muted" for="a-from" style="font-size: 13px;">с</label>
          <input id="a-from" v-model="from" type="date" @change="load" />
          <label class="muted" for="a-to" style="font-size: 13px;">по</label>
          <input id="a-to" v-model="to" type="date" @change="load" />
        </div>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <template v-if="overview">
      <section class="kpi-grid" aria-label="Метрики периода">
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon"><AppIcon name="users" :size="16" /></span>
            <span class="kpi-label">Новых покупателей</span>
          </div>
          <div class="kpi-value">{{ fmtNum(overview.membersNew) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">всего <b>{{ fmtNum(overview.membersTotal) }}</b></span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon ok"><AppIcon name="trendingUp" :size="16" /></span>
            <span class="kpi-label">Начисления</span>
          </div>
          <div class="kpi-value">+{{ fmtNum(overview.accrualPoints) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub"><b>{{ fmtNum(overview.accrualCount) }}</b> операций</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon danger"><AppIcon name="trendingDown" :size="16" /></span>
            <span class="kpi-label">Списания</span>
          </div>
          <div class="kpi-value">−{{ fmtNum(overview.redemptionPoints) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub"><b>{{ fmtNum(overview.redemptionCount) }}</b> операций</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon warn"><AppIcon name="wallet" :size="16" /></span>
            <span class="kpi-label">Остаток на счетах</span>
          </div>
          <div class="kpi-value">{{ fmtNum(overview.outstandingBalance) }} <small>б.</small></div>
          <div class="kpi-foot">
            <span class="kpi-sub">бонусные обязательства</span>
          </div>
        </div>
      </section>

      <div class="panel" v-if="chart" style="margin-bottom: 16px;">
        <div class="panel-head">
          <div>
            <h2>Баллы по дням</h2>
            <p>начисления вверх, списания вниз</p>
          </div>
          <div class="row-actions" style="gap: 16px;">
            <span class="kpi-sub" style="display: inline-flex; align-items: center; gap: 6px;">
              <i style="width: 9px; height: 9px; border-radius: 2px; background: var(--ok-dot);" /> начисления
            </span>
            <span class="kpi-sub" style="display: inline-flex; align-items: center; gap: 6px;">
              <i style="width: 9px; height: 9px; border-radius: 2px; background: var(--danger-dot);" /> списания
            </span>
          </div>
        </div>
        <svg
          :viewBox="`0 0 ${CHART_W} ${CHART_H}`"
          style="width: 100%; height: auto; display: block;"
          role="img"
          aria-label="Баллы по дням: начисления и списания"
        >
          <line :y1="chart.mid" :y2="chart.mid" x2="720" stroke="var(--border-strong)" stroke-width="1" />
          <g v-for="bar in chart.bars" :key="bar.day">
            <rect
              :x="bar.x"
              :y="bar.up"
              :width="chart.barW"
              :height="bar.upH"
              rx="2"
              fill="var(--ok-dot)"
              opacity="0.85"
            >
              <title>{{ bar.day }}: +{{ bar.accrualPoints }} б. начислено</title>
            </rect>
            <rect
              :x="bar.x"
              :y="bar.down"
              :width="chart.barW"
              :height="bar.downH"
              rx="2"
              fill="var(--danger-dot)"
              opacity="0.85"
            >
              <title>{{ bar.day }}: −{{ bar.redemptionPoints }} б. списано</title>
            </rect>
          </g>
        </svg>
      </div>

      <div class="panel" v-if="overview.slots.byTenant.length">
        <div class="panel-head">
          <div>
            <h2>Активные акции по сетям</h2>
            <p>сколько слотов занято в каждой сети</p>
          </div>
        </div>
        <div class="table-wrap" style="box-shadow: none;">
          <table class="list">
            <thead>
              <tr>
                <th>Сеть</th>
                <th style="text-align: right;">Активные</th>
                <th style="text-align: right;">Запланированные</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="tenant in overview.slots.byTenant" :key="tenant.tenantName">
                <td>{{ tenant.tenantName }}</td>
                <td class="num" style="text-align: right; font-weight: 600;">{{ tenant.active }}</td>
                <td class="num muted" style="text-align: right;">{{ tenant.scheduled }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <p class="muted" style="margin-top: 20px; max-width: 720px; font-size: 13.5px;">
        Выручка и средний чек здесь не показываются: для их честного расчёта нужны данные обо всех
        продажах, а не только о покупках с начислением баллов.
      </p>
    </template>
  </AppLayout>
</template>
