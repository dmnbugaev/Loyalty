<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import DonutChart, { type DonutSegment } from "../components/ui/DonutChart.vue";
import { api } from "../api.js";
import { auth } from "../auth.js";

interface StatsReport {
  membersTotal: number;
  boundIdentities: number;
  activeMembers: number;
  blockedMembers: number;
  bySource: { source: string; count: number }[];
  byTenant: { tenantId: string; tenantName: string; total: number; active: number; blocked: number }[];
}

const SOURCE_LABELS: Record<string, string> = {
  admin_panel: "Панель управления",
  manual: "Вручную",
  miniapp_telegram: "Telegram",
  miniapp_max: "MAX",
  website: "Сайт",
  import_teyca: "Импорт из Тейки",
  import_moysklad: "МойСклад",
};

const stats = ref<StatsReport | null>(null);
const error = ref("");
const networkMode = ref<"total" | "active" | "blocked">("total");

const isSuperAdmin = () => auth.user?.role === "super_admin";

async function load(): Promise<void> {
  error.value = "";
  try {
    stats.value = await api.get<StatsReport>("/v1/admin/analytics/stats");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

const sourceSegments = computed<DonutSegment[]>(() =>
  (stats.value?.bySource ?? []).map((row) => ({
    label: SOURCE_LABELS[row.source] ?? row.source,
    value: row.count,
  })),
);

const statusSegments = computed<DonutSegment[]>(() => [
  { label: "Активные", value: stats.value?.activeMembers ?? 0, color: "var(--ok-dot)" },
  { label: "Заблокированные", value: stats.value?.blockedMembers ?? 0, color: "var(--danger-dot)" },
]);

const networkSegments = computed<DonutSegment[]>(() =>
  (stats.value?.byTenant ?? []).map((row) => ({
    label: row.tenantName,
    value: row[networkMode.value],
  })),
);

function fmtNum(value: number): string {
  return value.toLocaleString("ru-RU");
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Статистика</h1>
        <p>Сводка по базе покупателей и каналам регистрации</p>
      </div>
      <div class="actions">
        <button type="button" class="ghost" @click="load">
          <AppIcon name="refresh" :size="15" />
          Обновить
        </button>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <template v-if="stats">
      <section class="kpi-grid" aria-label="Сводка базы">
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon"><AppIcon name="users" :size="16" /></span>
            <span class="kpi-label">Покупателей всего</span>
          </div>
          <div class="kpi-value">{{ fmtNum(stats.membersTotal) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">зарегистрировано в сети{{ isSuperAdmin() ? "ях" : "" }}</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon ok"><AppIcon name="send" :size="16" /></span>
            <span class="kpi-label">С привязкой</span>
          </div>
          <div class="kpi-value">{{ fmtNum(stats.boundIdentities) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">Telegram или MAX — «установленные карты»</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon ok"><AppIcon name="check" :size="16" /></span>
            <span class="kpi-label">Активных</span>
          </div>
          <div class="kpi-value">{{ fmtNum(stats.activeMembers) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">участие в программе</span>
          </div>
        </div>
        <div class="kpi">
          <div class="kpi-top">
            <span class="kpi-icon danger"><AppIcon name="alert" :size="16" /></span>
            <span class="kpi-label">Заблокированных</span>
          </div>
          <div class="kpi-value">{{ fmtNum(stats.blockedMembers) }}</div>
          <div class="kpi-foot">
            <span class="kpi-sub">доступ к бонусам закрыт</span>
          </div>
        </div>
      </section>

      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 16px;">
        <div class="panel">
          <div class="panel-head">
            <div>
              <h2>Источники регистрации</h2>
              <p>откуда приходят покупатели — аналог охвата устройств в Тейке</p>
            </div>
          </div>
          <DonutChart v-if="sourceSegments.length" :segments="sourceSegments" />
          <p v-else class="muted" style="padding: 8px 0;">Данных пока нет</p>
        </div>

        <div class="panel">
          <div class="panel-head">
            <div>
              <h2>Статусы покупателей</h2>
              <p>активные и заблокированные</p>
            </div>
          </div>
          <DonutChart :segments="statusSegments" />
        </div>

        <div v-if="isSuperAdmin() && stats.byTenant.length" class="panel" style="grid-column: 1 / -1;">
          <div class="panel-head">
            <div>
              <h2>Покупатели по сетям</h2>
              <p>аналог «выдачи карт по макетам» в Тейке</p>
            </div>
            <div class="row-actions">
              <label class="check-line" style="gap: 6px;">
                <input v-model="networkMode" type="radio" value="total" />
                <span>Всего</span>
              </label>
              <label class="check-line" style="gap: 6px;">
                <input v-model="networkMode" type="radio" value="active" />
                <span>Активные</span>
              </label>
              <label class="check-line" style="gap: 6px;">
                <input v-model="networkMode" type="radio" value="blocked" />
                <span>Заблокированные</span>
              </label>
            </div>
          </div>
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(480px, 1fr)); gap: 12px; align-items: start;">
            <DonutChart :segments="networkSegments" :size="150" />
            <div class="table-wrap" style="box-shadow: none;">
              <table class="list">
                <thead>
                  <tr>
                    <th>Сеть</th>
                    <th style="text-align: right;">Всего</th>
                    <th style="text-align: right;">Активные</th>
                    <th style="text-align: right;">Заблокированные</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="tenant in stats.byTenant" :key="tenant.tenantId">
                    <td>{{ tenant.tenantName }}</td>
                    <td class="num" style="text-align: right; font-weight: 600;">{{ fmtNum(tenant.total) }}</td>
                    <td class="num" style="text-align: right;">{{ fmtNum(tenant.active) }}</td>
                    <td class="num muted" style="text-align: right;">{{ fmtNum(tenant.blocked) }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </template>
  </AppLayout>
</template>
