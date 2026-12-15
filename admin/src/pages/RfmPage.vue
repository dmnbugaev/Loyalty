<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import Drawer from '../components/ui/Drawer.vue';
import { api } from '../api.js';
import { auth, FULL_ACCESS_ROLES } from '../auth.js';

interface Segment {
  key: string;
  title: string;
  group: 'best' | 'good' | 'bad';
  count: number;
  percent: number;
  codes: string[];
}

interface Thresholds {
  recencyLow: number;
  recencyHigh: number;
  frequencyLow: number;
  frequencyHigh: number;
  monetaryLow: number;
  monetaryHigh: number;
}

interface Report {
  settings: { days: number; mode: 'auto' | 'manual'; thresholds?: Thresholds };
  thresholdsUsed: Thresholds;
  totalMembers: number;
  segments: Segment[];
}

interface MemberRow {
  memberId: string;
  phone: string;
  cardNumber: number | null;
  lastName: string | null;
  firstName: string | null;
  recencyDays: number;
  frequency: number;
  monetaryMinor: number;
  code: string;
}

const GROUPS: { key: Segment['group']; title: string; tone: string }[] = [
  { key: 'best', title: 'Лучшие', tone: 'var(--ok-dot)' },
  { key: 'good', title: 'Хорошие', tone: 'var(--accent)' },
  { key: 'bad', title: 'Плохие', tone: 'var(--danger-dot)' },
];

const report = ref<Report | null>(null);
const error = ref('');
const busy = ref(false);
const selectedSegment = ref('');
const members = ref<MemberRow[]>([]);
const membersTotal = ref(0);
const membersPage = ref(1);
const tenantsList = ref<{ id: string; name: string }[]>([]);
const tenantId = ref('');

const isSuperAdmin = () => auth.user?.role === 'super_admin';
/**
 * Full access drills into segment member lists and edits RFM settings;
 * marketer/smm see the aggregated report and the current settings only.
 */
const hasFullAccess = () =>
  auth.user !== null && FULL_ACCESS_ROLES.includes(auth.user.role);
const tenantQuery = () =>
  isSuperAdmin() && tenantId.value ? `tenantId=${tenantId.value}` : '';

async function loadTenants(): Promise<void> {
  if (!isSuperAdmin()) return;
  try {
    tenantsList.value =
      await api.get<{ id: string; name: string }[]>('/v1/tenants');
    tenantId.value = tenantsList.value[0]?.id ?? '';
  } catch {
    tenantsList.value = [];
  }
}

const settingsOpen = ref(false);
const formMode = ref<'auto' | 'manual'>('auto');
const formDays = ref(360);
const formThresholds = ref<Thresholds>({
  recencyLow: 30,
  recencyHigh: 90,
  frequencyLow: 2,
  frequencyHigh: 5,
  monetaryLow: 100_000,
  monetaryHigh: 500_000,
});
const saving = ref(false);

async function load(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    const query = tenantQuery();
    report.value = await api.get<Report>(
      `/v1/admin/rfm${query ? `?${query}` : ''}`,
    );
    if (selectedSegment.value) await loadMembers();
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  } finally {
    busy.value = false;
  }
}

async function loadMembers(): Promise<void> {
  if (!selectedSegment.value) return;
  const params = new URLSearchParams({
    segment: selectedSegment.value,
    page: String(membersPage.value),
  });
  const query = tenantQuery();
  if (query) params.set('tenantId', tenantId.value);
  const result = await api.get<{ items: MemberRow[]; total: number }>(
    `/v1/admin/rfm/members?${params.toString()}`,
  );
  members.value = result.items;
  membersTotal.value = result.total;
}

function selectSegment(key: string): void {
  if (!hasFullAccess()) return;
  selectedSegment.value = selectedSegment.value === key ? '' : key;
  membersPage.value = 1;
  if (selectedSegment.value) void loadMembers();
  else members.value = [];
}

function openSettings(): void {
  if (!report.value) return;
  formMode.value = report.value.settings.mode;
  formDays.value = report.value.settings.days;
  formThresholds.value = { ...report.value.thresholdsUsed };
  settingsOpen.value = true;
}

async function saveSettings(): Promise<void> {
  saving.value = true;
  error.value = '';
  try {
    const query = tenantQuery();
    await api.post(`/v1/admin/rfm/settings${query ? `?${query}` : ''}`, {
      days: formDays.value,
      mode: formMode.value,
      ...(formMode.value === 'manual'
        ? { thresholds: formThresholds.value }
        : {}),
    });
    settingsOpen.value = false;
    await load();
  } catch (e) {
    error.value =
      e instanceof Error ? e.message : 'Не удалось сохранить настройки';
  } finally {
    saving.value = false;
  }
}

onMounted(async () => {
  await loadTenants();
  await load();
});

const groupSum = computed(() => {
  const byGroup = new Map<string, number>();
  for (const segment of report.value?.segments ?? []) {
    byGroup.set(
      segment.group,
      (byGroup.get(segment.group) ?? 0) + segment.count,
    );
  }
  return byGroup;
});

/* Horizontal bar chart of segment shares. */
const chart = computed(() => {
  const segments = (report.value?.segments ?? []).filter((s) => s.count > 0);
  const max = Math.max(1, ...segments.map((s) => s.count));
  return segments.map((segment) => ({
    ...segment,
    widthPercent: Math.max(4, Math.round((segment.count / max) * 100)),
    tone:
      segment.group === 'best'
        ? 'var(--ok-dot)'
        : segment.group === 'good'
          ? 'var(--accent)'
          : 'var(--danger-dot)',
  }));
});

function memberName(row: MemberRow): string {
  return [row.lastName, row.firstName].filter(Boolean).join(' ') || 'Без имени';
}

function fmtRub(minor: number): string {
  return `${Math.round(minor / 100).toLocaleString('ru-RU')} ₽`;
}

function totalPages(): number {
  return Math.max(1, Math.ceil(membersTotal.value / 25));
}

function thresholdLabel(key: keyof Thresholds): string {
  const labels: Record<keyof Thresholds, string> = {
    recencyLow: 'Давность: граница 3/2, дней',
    recencyHigh: 'Давность: граница 2/1, дней',
    frequencyLow: 'Частота: граница 2/1, покупок',
    frequencyHigh: 'Частота: граница 3/2, покупок',
    monetaryLow: 'Сумма: граница 2/1, ₽',
    monetaryHigh: 'Сумма: граница 3/2, ₽',
  };
  return labels[key];
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>RFM-анализ</h1>
        <p v-if="report">
          {{ report.totalMembers.toLocaleString('ru-RU') }} покупателей за окно
          {{ report.settings.days }} дней · режим:
          {{ report.settings.mode === 'auto' ? 'автоматический' : 'ручной' }}
        </p>
      </div>
      <div class="actions">
        <span v-if="isSuperAdmin() && tenantsList.length" class="select-wrap">
          <select
            v-model="tenantId"
            aria-label="Сеть для анализа"
            @change="
              selectedSegment = '';
              load();
            "
          >
            <option
              v-for="tenant in tenantsList"
              :key="tenant.id"
              :value="tenant.id"
            >
              {{ tenant.name }}
            </option>
          </select>
          <AppIcon name="chevronDown" :size="16" />
        </span>
        <button
          v-if="hasFullAccess()"
          type="button"
          class="ghost"
          @click="openSettings"
        >
          <AppIcon name="sliders" :size="15" />
          Настройка RFM
        </button>
        <button type="button" @click="load" :disabled="busy">
          <AppIcon name="refresh" :size="15" />
          {{ busy ? 'Считаем…' : 'Обновить' }}
        </button>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <template v-if="report">
      <div class="rfm-groups">
        <div
          v-for="group in GROUPS"
          :key="group.key"
          class="panel group-card"
          :aria-label="`Группа ${group.title}`"
        >
          <div class="group-head">
            <h2>{{ group.title }}</h2>
            <b class="num" :style="{ color: group.tone }">
              {{
                report.totalMembers > 0
                  ? Math.round(
                      ((groupSum.get(group.key) ?? 0) / report.totalMembers) *
                        100,
                    )
                  : 0
              }}%
            </b>
          </div>
          <div class="group-list">
            <button
              v-for="segment in report.segments.filter(
                (s) => s.group === group.key,
              )"
              :key="segment.key"
              type="button"
              class="subtle seg-btn"
              :class="{ on: selectedSegment === segment.key }"
              :style="{
                borderColor:
                  selectedSegment === segment.key ? group.tone : undefined,
              }"
              :aria-pressed="selectedSegment === segment.key"
              @click="selectSegment(segment.key)"
            >
              <span class="seg-name">
                <i :style="{ background: group.tone }" aria-hidden="true" />
                {{ segment.title }}
              </span>
              <span class="num">{{
                segment.count.toLocaleString('ru-RU')
              }}</span>
            </button>
          </div>
        </div>
      </div>

      <div class="panel chart-panel">
        <div class="panel-head">
          <div>
            <h2>Распределение по сегментам</h2>
            <p v-if="hasFullAccess()">
              нажмите на строку — откроется список покупателей сегмента
            </p>
            <p v-else>агрегированная сводка по сегментам сети</p>
          </div>
        </div>
        <div v-if="chart.length" class="chart-rows">
          <button
            v-for="bar in chart"
            :key="bar.key"
            type="button"
            class="chart-row"
            :title="`${bar.title}: клиентов ${bar.count.toLocaleString('ru-RU')}, от всех ${bar.percent}%, коды ${bar.codes.join(', ')}`"
            @click="selectSegment(bar.key)"
          >
            <span class="chart-label">{{ bar.title }}</span>
            <span class="chart-track">
              <span
                class="chart-fill"
                :style="{ width: `${bar.widthPercent}%`, background: bar.tone }"
              />
            </span>
            <b class="num chart-pct">{{ bar.percent }}%</b>
          </button>
        </div>
        <p v-else class="muted">Покупок в окне анализа пока нет</p>
      </div>

      <div class="panel members-panel" v-if="selectedSegment">
        <div class="panel-head">
          <div>
            <h2>
              {{
                report.segments.find((s) => s.key === selectedSegment)?.title
              }}
              — участники
            </h2>
            <p>{{ membersTotal.toLocaleString('ru-RU') }} покупателей</p>
          </div>
        </div>
        <div class="table-wrap members-table" v-if="members.length">
          <table class="list">
            <thead>
              <tr>
                <th>Покупатель</th>
                <th>Телефон</th>
                <th>№ карты</th>
                <th class="num">RFM-код</th>
                <th class="num">Давность, дн.</th>
                <th class="num">Покупок</th>
                <th class="num">Сумма</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in members" :key="row.memberId">
                <td>
                  <router-link
                    :to="`/members/${row.memberId}`"
                    style="text-decoration: none"
                  >
                    {{ memberName(row) }}
                  </router-link>
                </td>
                <td class="mono">{{ row.phone }}</td>
                <td class="mono muted">{{ row.cardNumber ?? '—' }}</td>
                <td class="num mono">{{ row.code }}</td>
                <td class="num">{{ row.recencyDays }}</td>
                <td class="num">{{ row.frequency }}</td>
                <td class="num">{{ fmtRub(row.monetaryMinor) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div class="pager" v-if="membersTotal > 25">
          <button
            type="button"
            class="ghost sm"
            :disabled="membersPage <= 1"
            @click="
              membersPage -= 1;
              loadMembers();
            "
          >
            <AppIcon name="chevronLeft" :size="15" />
          </button>
          <span
            >страница <b class="num">{{ membersPage }}</b> из
            <b class="num">{{ totalPages() }}</b></span
          >
          <button
            type="button"
            class="ghost sm"
            :disabled="membersPage >= totalPages()"
            @click="
              membersPage += 1;
              loadMembers();
            "
          >
            <AppIcon name="chevronRight" :size="15" />
          </button>
        </div>
      </div>
    </template>

    <Drawer
      :open="settingsOpen"
      title="Настройка RFM"
      subtitle="период окна и границы сегментов"
      @close="settingsOpen = false"
    >
      <form id="rfm-form" @submit.prevent="saveSettings">
        <div class="field">
          <label>Режим</label>
          <div class="row-actions" style="gap: 16px">
            <label class="check-line" style="gap: 6px">
              <input v-model="formMode" type="radio" value="auto" />
              <span>Автоматический (по tercile рангам)</span>
            </label>
            <label class="check-line" style="gap: 6px">
              <input v-model="formMode" type="radio" value="manual" />
              <span>Ручной</span>
            </label>
          </div>
        </div>
        <div class="field">
          <label for="rfm-days">Окно анализа, дней</label>
          <input
            id="rfm-days"
            v-model.number="formDays"
            type="number"
            min="30"
            max="1095"
            required
          />
        </div>
        <template v-if="formMode === 'manual'">
          <div v-for="(value, key) in formThresholds" :key="key" class="field">
            <label :for="`rfm-${key}`">{{
              thresholdLabel(key as keyof Thresholds)
            }}</label>
            <input
              :id="`rfm-${key}`"
              :value="
                key.startsWith('monetary')
                  ? Math.round((value as number) / 100)
                  : value
              "
              type="number"
              min="0"
              required
              @input="
                (event) => {
                  const parsed = Number(
                    (event.target as HTMLInputElement).value,
                  );
                  formThresholds[key as keyof Thresholds] = key.startsWith(
                    'monetary',
                  )
                    ? Math.round(parsed * 100)
                    : parsed;
                }
              "
            />
          </div>
        </template>
        <div v-if="error" class="error-note" role="alert">{{ error }}</div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="settingsOpen = false">
          Отмена
        </button>
        <button type="submit" form="rfm-form" :disabled="saving">
          {{ saving ? 'Сохраняем…' : 'Сохранить и пересчитать' }}
        </button>
      </template>
    </Drawer>
  </AppLayout>
</template>

<style scoped>
/* all toolbar controls — one 44px height */
.page-head .actions button,
.page-head .actions select {
  min-height: 44px;
  height: 44px;
}

.select-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
}
.select-wrap select {
  appearance: none;
  width: 190px;
  padding: 0 40px 0 14px;
  font-weight: 500;
  cursor: pointer;
}
.select-wrap svg {
  position: absolute;
  right: 13px;
  top: 50%;
  translate: 0 -50%;
  color: var(--ink-soft);
  pointer-events: none;
}

/* group cards */
.rfm-groups {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 16px;
}
.group-card {
  padding: 16px;
}
.group-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: 10px;
}
.group-head h2 {
  margin: 0;
  font-size: 15px;
}
.group-list {
  display: grid;
  gap: 6px;
}

/* segment buttons: identical size, aligned label/value */
.seg-btn {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 44px;
  padding: 8px 12px;
}
.seg-name {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}
.seg-name i {
  width: 9px;
  height: 9px;
  border-radius: 3px;
  flex: 0 0 auto;
}

/* chart rows are real buttons: keyboard accessible, even rhythm */
.chart-panel,
.members-panel {
  margin-top: 16px;
}
.chart-rows {
  display: grid;
  gap: 6px;
  padding: 4px 0;
}
.chart-row {
  display: grid;
  grid-template-columns: 150px 1fr 60px;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 3px 8px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  text-align: left;
}
.chart-row:hover {
  background: var(--accent-soft);
  box-shadow: none;
  transform: none;
}
.chart-label {
  font-size: 13px;
}
.chart-track {
  background: var(--border);
  border-radius: 5px;
  height: 14px;
  overflow: hidden;
}
.chart-fill {
  display: block;
  height: 100%;
}
.chart-pct {
  font-size: 13px;
  text-align: right;
}

.members-table {
  box-shadow: none;
}

@media (max-width: 639px) {
  .chart-row {
    grid-template-columns: 110px 1fr 48px;
  }
  .select-wrap select {
    width: 100%;
  }
}
</style>
