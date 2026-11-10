<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";
import { auth } from "../auth.js";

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
const error = ref("");
const busy = ref(false);
const dryRun = ref(true);
const fileInput = ref<HTMLInputElement | null>(null);
const lastReport = ref<BatchStats | null>(null);

async function load(): Promise<void> {
  try {
    batches.value = await api.get<Batch[]>("/v1/imports");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

async function uploadTeyca(): Promise<void> {
  const file = fileInput.value?.files?.[0];
  if (!file) return;
  error.value = "";
  busy.value = true;
  try {
    const form = new FormData();
    form.append("file", file);
    const token = localStorage.getItem("loyalty_admin_token") ?? "";
    const response = await fetch(`/v1/imports/teyca?dryRun=${dryRun.value}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const data = (await response.json()) as { stats?: BatchStats; message?: string };
    if (!response.ok) throw new Error(Array.isArray(data.message) ? data.message.join("; ") : data.message ?? "Ошибка импорта");
    lastReport.value = data.stats ?? null;
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка импорта";
  } finally {
    busy.value = false;
    if (fileInput.value) fileInput.value.value = "";
  }
}

async function pullMoysklad(): Promise<void> {
  error.value = "";
  busy.value = true;
  try {
    const report = await api.post<{ stats: BatchStats }>("/v1/imports/moysklad", { dryRun: dryRun.value });
    lastReport.value = report.stats;
    await load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка импорта";
  } finally {
    busy.value = false;
  }
}

function fmtDate(value: string): string {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Импорт данных</h1>
      <p>перенос покупателей и балансов из Тейки и МойСклад</p>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>

    <div class="two-col">
      <form class="panel" @submit.prevent="uploadTeyca">
        <h2 style="margin-bottom: 8px;">Выгрузка Тейки (Excel)</h2>
        <p class="muted" style="font-size: 13px; margin: 0 0 14px;">
          Файл «Экспорт данных» из личного кабинета Тейки. Колонки распознаются автоматически;
          нужен столбец с телефоном.
        </p>
        <div class="field">
          <label for="imp-file">XLSX-файл</label>
          <input id="imp-file" ref="fileInput" type="file" accept=".xlsx" style="padding: 8px;" />
        </div>
        <label class="row-actions" style="font-weight: 400; margin-bottom: 14px; gap: 8px;">
          <input type="checkbox" v-model="dryRun" style="min-height: 0;" />
          Сначала проверить без изменений (dry-run)
        </label>
        <button type="submit" :disabled="busy || !fileInput?.files?.length">
          {{ dryRun ? "Проверить файл" : "Импортировать" }}
        </button>
      </form>

      <form class="panel" @submit.prevent="pullMoysklad">
        <h2 style="margin-bottom: 8px;">МойСклад (Бункер)</h2>
        <p class="muted" style="font-size: 13px; margin: 0 0 14px;">
          Балансы берутся из поля «бонусные баллы» контрагентов МойСклад этой сети.
        </p>
        <label class="row-actions" style="font-weight: 400; margin-bottom: 14px; gap: 8px;">
          <input type="checkbox" v-model="dryRun" style="min-height: 0;" />
          Сначала проверить без изменений (dry-run)
        </label>
        <button type="submit" :disabled="busy">
          {{ dryRun ? "Проверить данные" : "Импортировать" }}
        </button>
      </form>
    </div>

    <div v-if="lastReport" class="ok-note">
      Проверка: строк {{ lastReport.total }}, будет импортировано {{ lastReport.imported }},
      пропущено {{ lastReport.skipped }}, ошибок {{ lastReport.errors }}.
      Балансы к переносу: {{ lastReport.openingPoints }} б. (в источнике: {{ lastReport.sourceBalanceSum }} б.)
      <template v-if="lastReport.errorSamples.length">
        <br />Примеры ошибок: {{ lastReport.errorSamples.slice(0, 3).join("; ") }}
      </template>
    </div>

    <h2 style="margin: 26px 0 10px;">Журнал импортов</h2>
    <table class="list" v-if="batches.length">
      <thead>
        <tr><th>Когда</th><th>Источник</th><th>Файл</th><th>Режим</th><th>Итог</th><th>Баллы</th></tr>
      </thead>
      <tbody>
        <tr v-for="batch in batches" :key="batch.id">
          <td class="muted">{{ fmtDate(batch.createdAt) }}</td>
          <td>{{ batch.source === "teyca" ? "Тейка" : "МойСклад" }}</td>
          <td class="muted">{{ batch.fileName ?? "—" }}</td>
          <td>
            <span class="chip" :class="batch.dryRun ? 'draft' : 'confirmed'">
              {{ batch.dryRun ? "проверка" : "импорт" }}
            </span>
          </td>
          <td v-if="batch.stats" class="muted" style="font-size: 13px;">
            импортировано {{ batch.stats.imported }}, пропущено {{ batch.stats.skipped }}, ошибок {{ batch.stats.errors }}
          </td>
          <td v-else class="muted">{{ batch.status }}</td>
          <td v-if="batch.stats" class="mono">{{ batch.stats.openingPoints }}</td>
          <td v-else></td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty panel">Импортов пока не было.</div>
  </AppLayout>
</template>
