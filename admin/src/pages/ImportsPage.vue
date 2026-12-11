<script setup lang="ts">
import { onMounted, ref } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import { api } from '../api.js';

interface BatchStats {
  total: number;
  imported: number;
  skipped: number;
  errors: number;
  openingPoints: number;
  sourceBalanceSum: number;
  errorSamples: string[];
}

interface Batch {
  id: string;
  source: string;
  fileName: string | null;
  dryRun: boolean;
  status: string;
  stats: BatchStats | null;
  createdAt: string;
}

const batches = ref<Batch[]>([]);
const error = ref('');
const busy = ref(false);
const dryRun = ref(true);
const fileInput = ref<HTMLInputElement | null>(null);
const fileName = ref('');
const lastReport = ref<BatchStats | null>(null);

function onFileChange(): void {
  fileName.value = fileInput.value?.files?.[0]?.name ?? '';
}

async function load(): Promise<void> {
  try {
    batches.value = await api.get<Batch[]>('/v1/imports');
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  }
}

onMounted(load);

async function uploadTeyca(): Promise<void> {
  const file = fileInput.value?.files?.[0];
  if (!file) return;
  error.value = '';
  busy.value = true;
  try {
    const form = new FormData();
    form.append('file', file);
    const token = localStorage.getItem('loyalty_admin_token') ?? '';
    const response = await fetch(`/v1/imports/teyca?dryRun=${dryRun.value}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const data = (await response.json()) as {
      stats?: BatchStats;
      message?: string;
    };
    if (!response.ok)
      throw new Error(
        Array.isArray(data.message)
          ? data.message.join('; ')
          : (data.message ?? 'Ошибка импорта'),
      );
    lastReport.value = data.stats ?? null;
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка импорта';
  } finally {
    busy.value = false;
    if (fileInput.value) fileInput.value.value = '';
    fileName.value = '';
  }
}

async function pullMoysklad(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    const report = await api.post<{ stats: BatchStats }>(
      '/v1/imports/moysklad',
      { dryRun: dryRun.value },
    );
    lastReport.value = report.stats;
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка импорта';
  } finally {
    busy.value = false;
  }
}

function fmtDate(value: string): string {
  return new Date(value).toLocaleString('ru-RU', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Импорт данных</h1>
        <p>перенос покупателей и балансов из Тейки и МойСклад</p>
      </div>
      <div class="actions">
        <label class="dry-toggle" :class="{ on: dryRun }">
          <input type="checkbox" v-model="dryRun" />
          <span class="track" aria-hidden="true"><span class="knob" /></span>
          <span class="dry-text">{{
            dryRun ? 'Сначала проверка (dry-run)' : 'Сразу импорт'
          }}</span>
        </label>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <div class="sources">
      <form class="panel src-card" @submit.prevent="uploadTeyca">
        <div class="src-head">
          <span class="kpi-icon"><AppIcon name="file" :size="16" /></span>
          <div>
            <h2>Выгрузка Тейки</h2>
            <p>
              Excel «Экспорт данных» из кабинета Тейки, колонки распознаются
              автоматически
            </p>
          </div>
        </div>
        <label class="file-drop" :class="{ filled: fileName }">
          <input
            ref="fileInput"
            type="file"
            accept=".xlsx"
            aria-label="XLSX-файл выгрузки Тейки"
            @change="onFileChange"
          />
          <span class="file-cta">
            <AppIcon name="upload" :size="16" />
            {{ fileName ? 'Заменить файл' : 'Выбрать XLSX-файл' }}
          </span>
          <span v-if="fileName" class="file-name mono">
            <AppIcon name="file" :size="14" />
            {{ fileName }}
          </span>
          <span v-else class="file-hint"
            >нужен телефон покупателя в одной из колонок</span
          >
        </label>
        <button type="submit" class="src-submit" :disabled="busy || !fileName">
          {{ busy ? 'Работаем…' : dryRun ? 'Проверить файл' : 'Импортировать' }}
        </button>
      </form>

      <form class="panel src-card" @submit.prevent="pullMoysklad">
        <div class="src-head">
          <span class="kpi-icon"><AppIcon name="plug" :size="16" /></span>
          <div>
            <h2>МойСклад (Бункер)</h2>
            <p>балансы из поля «бонусные баллы» контрагентов</p>
          </div>
        </div>
        <div class="src-note">
          <AppIcon name="refresh" :size="16" />
          <p>
            Файл не нужен — данные подтянутся по API прямо из МойСклада. В
            режиме проверки покажем, сколько балансов перенесётся, без записи.
          </p>
        </div>
        <button type="submit" class="src-submit" :disabled="busy">
          {{
            busy ? 'Работаем…' : dryRun ? 'Проверить данные' : 'Импортировать'
          }}
        </button>
      </form>
    </div>

    <div v-if="lastReport" class="ok-note">
      <AppIcon name="check" :size="15" />
      <span>
        Проверка: строк {{ lastReport.total }}, будет импортировано
        {{ lastReport.imported }}, пропущено {{ lastReport.skipped }}, ошибок
        {{ lastReport.errors }}. Балансы к переносу:
        {{ lastReport.openingPoints }} б. (в источнике:
        {{ lastReport.sourceBalanceSum }} б.)
        <template v-if="lastReport.errorSamples.length">
          <br />Примеры ошибок:
          {{ lastReport.errorSamples.slice(0, 3).join('; ') }}
        </template>
      </span>
    </div>

    <div class="panel-head journal-head">
      <div>
        <h2>Журнал импортов</h2>
        <p>история загрузок с итогами</p>
      </div>
    </div>
    <div class="table-wrap" v-if="batches.length">
      <table class="list">
        <thead>
          <tr>
            <th>Когда</th>
            <th>Источник</th>
            <th>Файл</th>
            <th class="mode-col">Режим</th>
            <th>Итог</th>
            <th class="points-col">Баллы</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="batch in batches" :key="batch.id">
            <td class="muted when-cell">{{ fmtDate(batch.createdAt) }}</td>
            <td>{{ batch.source === 'teyca' ? 'Тейка' : 'МойСклад' }}</td>
            <td class="muted file-cell">{{ batch.fileName ?? '—' }}</td>
            <td class="mode-col">
              <span class="chip" :class="batch.dryRun ? 'draft' : 'confirmed'">
                {{ batch.dryRun ? 'проверка' : 'импорт' }}
              </span>
            </td>
            <td v-if="batch.stats" class="muted stats-cell">
              импортировано {{ batch.stats.imported }}, пропущено
              {{ batch.stats.skipped }}, ошибок {{ batch.stats.errors }}
            </td>
            <td v-else class="muted">{{ batch.status }}</td>
            <td v-if="batch.stats" class="num points-col">
              {{ batch.stats.openingPoints }}
            </td>
            <td v-else class="points-col"></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="inbox" :size="20" /></span>
      Импортов пока не было
    </div>
  </AppLayout>
</template>

<style scoped>
/* dry-run toggle switch */
.dry-toggle {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 6px 16px 6px 8px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  user-select: none;
}
.dry-toggle input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
}
.dry-toggle .track {
  width: 40px;
  height: 24px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  display: inline-flex;
  align-items: center;
  padding: 2px;
  transition: background 0.15s;
  flex: 0 0 auto;
}
.dry-toggle .knob {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--ink);
  transition: translate 0.15s;
}
.dry-toggle.on .track {
  background: var(--accent);
}
.dry-toggle.on .knob {
  translate: 16px 0;
}
.dry-toggle:has(input:focus-visible) {
  outline: 2px solid var(--ink);
  outline-offset: 3px;
}

/* source cards */
.sources {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  align-items: stretch;
  margin-bottom: 16px;
}
.src-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.src-head {
  display: flex;
  gap: 12px;
  align-items: flex-start;
}
.src-head h2 {
  margin: 0;
}
.src-head p {
  margin: 2px 0 0;
  color: var(--ink-soft);
  font-size: 13px;
}

/* file picker */
.file-drop {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 108px;
  padding: 14px;
  border: 1.5px dashed var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-subtle);
  cursor: pointer;
  text-align: center;
  transition: background 0.15s;
}
.file-drop:hover {
  background: var(--accent-soft);
}
.file-drop.filled {
  border-style: solid;
  background: var(--accent-soft);
}
.file-drop input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
}
.file-drop:has(input:focus-visible) {
  outline: 2px solid var(--ink);
  outline-offset: 3px;
}
.file-cta {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: 13.5px;
  color: var(--accent-ink);
}
.file-hint {
  font-size: 12px;
  color: var(--ink-faint);
}
.file-name {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 4px 10px;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.src-note {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  flex: 1;
  padding: 14px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--surface-subtle);
  color: var(--ink-soft);
}
.src-note svg {
  flex: 0 0 auto;
  margin-top: 1px;
}
.src-note p {
  margin: 0;
  font-size: 13px;
  line-height: 1.5;
}

.src-submit {
  width: 100%;
  min-height: 44px;
  margin-top: auto;
}

/* journal */
.journal-head {
  padding: 0 4px;
}
.when-cell {
  white-space: nowrap;
}
.file-cell {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mode-col {
  width: 1%;
  white-space: nowrap;
}
table.list .chip {
  min-width: 96px;
  justify-content: center;
}
.stats-cell {
  font-size: 13px;
}
.points-col {
  text-align: right;
  white-space: nowrap;
}

@media (max-width: 1023px) {
  .sources {
    grid-template-columns: 1fr;
  }
}
</style>
