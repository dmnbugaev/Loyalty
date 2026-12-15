<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import { api } from "../api.js";
import { auth, OFFICE_ROLES } from "../auth.js";

interface SeriesPoint {
  bucket: string;
  revenueMinor: number;
  salesCount: number;
  changePercent: number | null;
}

interface SalesReport {
  range: { from: string; to: string };
  groupBy: "day" | "week" | "month";
  revenueNetMinor: number;
  refundedMinor: number;
  avgCheckMinor: number | null;
  clientsCount: number;
  accrualPoints: number;
  redemptionPoints: number;
  salesCount: number;
  returnsCount: number;
  series: SeriesPoint[];
}

interface StoreRow {
  id: string;
  name: string;
  city: string | null;
  status: string;
}

const GROUP_LABELS: Record<string, string> = {
  day: "По дням",
  week: "По неделям",
  month: "По месяцам",
};

const report = ref<SalesReport | null>(null);
const stores = ref<StoreRow[]>([]);
const storeId = ref("");
const groupBy = ref<"day" | "week" | "month">("day");
const error = ref("");
const busy = ref(false);

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

const from = ref(isoDaysAgo(7));
const to = ref(new Date().toISOString().slice(0, 10));

/** Every cabinet role reads stores, so all of them can filter sales by store. */
const canPickStore = () =>
  auth.user !== null && OFFICE_ROLES.includes(auth.user.role);

async function load(): Promise<void> {
  busy.value = true;
  error.value = "";
  try {
    const params = new URLSearchParams({ groupBy: groupBy.value });
    if (from.value) params.set("from", new Date(`${from.value}T00:00:00`).toISOString());
    if (to.value) params.set("to", new Date(`${to.value}T23:59:59`).toISOString());
    if (storeId.value) params.set("storeId", storeId.value);
    report.value = await api.get<SalesReport>(`/v1/admin/analytics/sales?${params.toString()}`);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  } finally {
    busy.value = false;
  }
}

onMounted(async () => {
  if (canPickStore()) {
    try {
      stores.value = await api.get<StoreRow[]>("/v1/stores");
    } catch {
      stores.value = [];
    }
  }
  await load();
});

/* Revenue bars + percent-change line (Teyca «Выручка» chart). */
const CHART_W = 760;
const CHART_H = 220;
const PAD_L = 8;
const PAD_R = 44;
const PAD_T = 14;
const PAD_B = 22;

const chart = computed(() => {
  const series = report.value?.series ?? [];
  if (series.length === 0) return null;
  const maxRevenue = Math.max(1, ...series.map((d) => d.revenueMinor));
  const changes = series.map((d) => d.changePercent).filter((c): c is number => c !== null);
  const maxChange = Math.max(10, ...changes.map((c) => Math.abs(c)));
  const plotW = CHART_W - PAD_L - PAD_R;
  const plotH = CHART_H - PAD_T - PAD_B;
  const step = plotW / series.length;
  const barW = Math.max(4, Math.min(26, step * 0.6));
  const yRevenue = (value: number) => PAD_T + plotH - (value / maxRevenue) * plotH;
  const zeroChange = PAD_T + plotH / 2;
  const yChange = (value: number) => zeroChange - (value / maxChange) * (plotH / 2 - 6);

  const bars = series.map((d, i) => ({
    x: PAD_L + i * step + (step - barW) / 2,
    y: yRevenue(d.revenueMinor),
    h: PAD_T + plotH - yRevenue(d.revenueMinor),
    w: barW,
    ...d,
  }));
  const line = series
    .map((d, i) => {
      if (d.changePercent === null) return null;
      return {
        x: PAD_L + i * step + step / 2,
        y: yChange(d.changePercent),
        changePercent: d.changePercent,
        bucket: d.bucket,
      };
    })
    .filter((p): p is { x: number; y: number; changePercent: number; bucket: string } => p !== null);

  return {
    bars,
    line,
    zeroChange,
    maxRevenue,
    gridY: [0.25, 0.5, 0.75, 1].map((f) => PAD_T + plotH - f * plotH),
  };
});

function fmtNum(value: number): string {
  return value.toLocaleString("ru-RU");
}

function fmtRub(minor: number | null): string {
  if (minor === null) return "—";
  return `${Math.round(minor / 100).toLocaleString("ru-RU")} ₽`;
}

function fmtCompactRub(minor: number): string {
  const rub = Math.round(minor / 100);
  if (rub >= 1_000_000) return `${(rub / 1_000_000).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} млн`;
  if (rub >= 1000) return `${(rub / 1000).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} тыс`;
  return String(rub);
}

function fmtBucket(bucket: string): string {
  return new Date(bucket).toLocaleDateString("ru-RU", { day: "2-digit", month: "2-digit" });
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Продажи</h1>
        <p v-if="report">
          {{ new Date(report.range.from).toLocaleDateString("ru-RU") }} —
          {{ new Date(report.range.to).toLocaleDateString("ru-RU") }}
        </p>
      </div>
    </div>

    <div class="toolbar" style="flex-wrap: wrap;">
      <label class="muted" for="s-from" style="font-size: 13px;">Период с</label>
      <input id="s-from" v-model="from" type="date" style="width: 150px;" @change="load" />
      <label class="muted" for="s-to" style="font-size: 13px;">по</label>
      <input id="s-to" v-model="to" type="date" style="width: 150px;" @change="load" />
      <select v-model="groupBy" style="width: 140px;" @change="load">
        <option v-for="(label, value) in GROUP_LABELS" :key="value" :value="value">{{ label }}</option>
      </select>
      <select v-if="canPickStore()" v-model="storeId" style="width: 200px;" @change="load">
        <option value="">Все точки продаж</option>
        <option v-for="store in stores" :key="store.id" :value="store.id">
          {{ store.city ? `${store.city} · ` : "" }}{{ store.name }}
        </option>
      </select>
      <button type="button" @click="load" :disabled="busy">
        <AppIcon name="refresh" :size="15" />
        {{ busy ? "Считаем…" : "Обновить" }}
      </button>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <template v-if="report">
      <section class="kpi-grid" aria-label="Метрики периода">
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon ok"><AppIcon name="trendingUp" :size="16" /></span>
            <span class="kpi-label">Выручка</span>
          </div>
          <div class="kpi-value">{{ fmtRub(report.revenueNetMinor) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">возвраты <b>{{ fmtRub(report.refundedMinor) }}</b></span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon"><AppIcon name="file" :size="16" /></span>
            <span class="kpi-label">Средний чек</span>
          </div>
          <div class="kpi-value">{{ fmtRub(report.avgCheckMinor) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">по покупкам через программу</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon"><AppIcon name="users" :size="16" /></span>
            <span class="kpi-label">Клиентов</span>
          </div>
          <div class="kpi-value">{{ fmtNum(report.clientsCount) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">покупали в периоде</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon ok"><AppIcon name="trendingUp" :size="16" /></span>
            <span class="kpi-label">Начислено баллов</span>
          </div>
          <div class="kpi-value">+{{ fmtNum(report.accrualPoints) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub"><b>{{ fmtNum(report.salesCount) }}</b> продаж</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon danger"><AppIcon name="trendingDown" :size="16" /></span>
            <span class="kpi-label">Списано баллов</span>
          </div>
          <div class="kpi-value">−{{ fmtNum(report.redemptionPoints) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub"><b>{{ fmtNum(report.returnsCount) }}</b> возвратов</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon warn"><AppIcon name="refresh" :size="16" /></span>
            <span class="kpi-label">Продажи и возвраты</span>
          </div>
          <div class="kpi-value">
            <span class="num" style="color: var(--accent);">{{ fmtNum(report.salesCount) }}</span>
            <span class="muted"> / </span>
            <span class="num" style="color: var(--danger-dot);">{{ fmtNum(report.returnsCount) }}</span>
          </div>
          <div class="kpi-foot">
            <span class="kpi-sub">штук за период</span>
          </div>
        </div>
      </section>

      <div class="panel" v-if="chart">
        <div class="panel-head">
          <div>
            <h2>Выручка</h2>
            <p>по покупкам, проведённым через программу лояльности</p>
          </div>
          <div class="row-actions" style="gap: 16px;">
            <span class="kpi-sub" style="display: inline-flex; align-items: center; gap: 6px;">
              <i style="width: 9px; height: 9px; border-radius: 2px; background: var(--accent);" /> выручка за период
            </span>
            <span class="kpi-sub" style="display: inline-flex; align-items: center; gap: 6px;">
              <i style="width: 9px; height: 3px; border-radius: 2px; background: var(--ok-dot);" /> процентное изменение
            </span>
          </div>
        </div>
        <svg
          :viewBox="`0 0 ${CHART_W} ${CHART_H}`"
          style="width: 100%; height: auto; display: block;"
          role="img"
          aria-label="Выручка по периодам и процентное изменение"
        >
          <g v-for="(gy, i) in chart.gridY" :key="i">
            <line :y1="gy" :y2="gy" x1="8" :x2="CHART_W - 44" stroke="var(--border)" stroke-dasharray="3 4" />
          </g>
          <g v-for="bar in chart.bars" :key="bar.bucket">
            <rect
              :x="bar.x"
              :y="bar.y"
              :width="bar.w"
              :height="bar.h"
              rx="2"
              fill="var(--accent)"
              opacity="0.85"
            >
              <title>{{ bar.bucket }}: {{ fmtRub(bar.revenueMinor) }}, продаж {{ bar.salesCount }}</title>
            </rect>
          </g>
          <polyline
            :points="chart.line.map((p) => `${p.x},${p.y}`).join(' ')"
            fill="none"
            stroke="var(--ok-dot)"
            stroke-width="2"
            stroke-linejoin="round"
          />
          <g v-for="point in chart.line" :key="`p-${point.bucket}`">
            <circle :cx="point.x" :cy="point.y" r="3" fill="var(--ok-dot)">
              <title>{{ point.bucket }}: {{ point.changePercent > 0 ? "+" : "" }}{{ point.changePercent }}%</title>
            </circle>
          </g>
        </svg>
        <div
          style="display: flex; justify-content: space-between; padding: 6px 8px 0;"
          class="kpi-sub"
          v-if="chart.bars.length"
        >
          <span>{{ fmtBucket(chart.bars[0].bucket) }}</span>
          <span>{{ fmtBucket(chart.bars[Math.floor(chart.bars.length / 2)].bucket) }}</span>
          <span>{{ fmtBucket(chart.bars[chart.bars.length - 1].bucket) }}</span>
        </div>
      </div>

      <p class="muted" style="margin-top: 20px; max-width: 720px; font-size: 13.5px;">
        Выручка учитывает покупки, проведённые через программу лояльности (продажи РМК и начисления из МойСклад),
        за вычетом возвратов — как и «Продажи» в Тейке. Общая кассовая выручка магазинов здесь не видна.
      </p>
    </template>
  </AppLayout>
</template>
