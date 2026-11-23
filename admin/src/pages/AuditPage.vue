<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import { api } from "../api.js";

interface AuditRow {
  id: string;
  actorType: string;
  action: string;
  entityType: string | null;
  entityId: string | null;
  details: Record<string, unknown> | null;
  createdAt: string;
}

const items = ref<AuditRow[]>([]);
const total = ref(0);
const page = ref(1);
const actionFilter = ref("");
const error = ref("");

async function load(): Promise<void> {
  error.value = "";
  try {
    const params = new URLSearchParams({ page: String(page.value), limit: "50" });
    if (actionFilter.value.trim()) params.set("action", actionFilter.value.trim());
    const result = await api.get<{ items: AuditRow[]; total: number }>(
      `/v1/audit-logs?${params.toString()}`,
    );
    items.value = result.items;
    total.value = result.total;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

function fmtDate(value: string): string {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "medium" });
}

function totalPages(): number {
  return Math.max(1, Math.ceil(total.value / 50));
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Журнал действий</h1>
        <p>{{ total.toLocaleString("ru-RU") }} записей — кто и что менял в системе</p>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <div class="toolbar">
      <input
        v-model="actionFilter"
        placeholder="Действие, например member.created"
        class="mono"
        style="width: 320px; max-width: 100%;"
        @keydown.enter="page = 1; load()"
      />
      <button type="button" class="ghost" @click="page = 1; load()">
        <AppIcon name="search" :size="15" />
        Искать
      </button>
    </div>

    <div class="table-wrap" v-if="items.length">
      <table class="list">
        <thead>
          <tr>
            <th>Когда</th>
            <th>Действие</th>
            <th>Объект</th>
            <th>Подробности</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in items" :key="row.id">
            <td class="muted" style="white-space: nowrap;">{{ fmtDate(row.createdAt) }}</td>
            <td><b class="mono" style="font-size: 12.5px;">{{ row.action }}</b></td>
            <td class="muted mono" style="font-size: 11.5px;">{{ row.entityType ?? "—" }}</td>
            <td
              class="muted mono"
              style="font-size: 11.5px; max-width: 380px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;"
            >
              {{ row.details ? JSON.stringify(row.details) : "—" }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="audit" :size="20" /></span>
      Записей нет
    </div>

    <div class="pager" v-if="total > 50">
      <button type="button" class="ghost sm" :disabled="page <= 1" @click="page -= 1; load()">
        <AppIcon name="chevronLeft" :size="15" />
      </button>
      <span>страница <b class="num">{{ page }}</b> из <b class="num">{{ totalPages() }}</b></span>
      <button type="button" class="ghost sm" :disabled="page >= totalPages()" @click="page += 1; load()">
        <AppIcon name="chevronRight" :size="15" />
      </button>
    </div>
  </AppLayout>
</template>
