<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";
import { auth } from "../auth.js";

interface Tenant { id: string; slug: string; name: string }
interface SyncReport {
  created: number;
  updated: number;
  unchanged: number;
  archived: number;
  dryRun: boolean;
}
interface WebhookRow {
  id: string;
  url: string;
  entityType?: string;
  action?: string | string[];
}

const tenants = ref<Tenant[]>([]);
const tenantId = ref("");
const error = ref("");
const note = ref("");

const catalogBusy = ref(false);
const catalogReport = ref<SyncReport | null>(null);

const webhookBaseUrl = ref("");
const webhookBusy = ref(false);
const webhooks = ref<WebhookRow[]>([]);

const isSuper = computed(() => auth.user?.role === "super_admin");

const tenantQuery = computed(() =>
  isSuper.value && tenantId.value ? `?tenantId=${tenantId.value}` : "",
);
const tenantBody = computed(() => (isSuper.value && tenantId.value ? { tenantId: tenantId.value } : {}));

async function load(): Promise<void> {
  error.value = "";
  try {
    if (isSuper.value) {
      tenants.value = await api.get<Tenant[]>("/v1/tenants");
      if (tenants.value.length > 0) tenantId.value = tenants.value[0].id;
    }
    await loadWebhooks();
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

async function syncCatalog(dryRun: boolean): Promise<void> {
  error.value = "";
  note.value = "";
  catalogBusy.value = true;
  try {
    const report = await api.post<SyncReport>("/v1/moysklad/products/sync", {
      ...tenantBody.value,
      dryRun,
    });
    catalogReport.value = report;
    note.value = dryRun
      ? `Проверка: будет создано ${report.created}, обновлено ${report.updated}, в архив ${report.archived}.`
      : `Каталог синхронизирован: +${report.created} новых, ${report.updated} обновлено, ${report.archived} в архив.`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка синхронизации";
  } finally {
    catalogBusy.value = false;
  }
}

async function loadWebhooks(): Promise<void> {
  webhooks.value = (
    await api.get<{ items: WebhookRow[] }>(`/v1/moysklad/webhooks${tenantQuery.value}`)
  ).items;
}

async function registerWebhooks(): Promise<void> {
  error.value = "";
  note.value = "";
  webhookBusy.value = true;
  try {
    const result = await api.post<{ registered: number; skipped: number; webhooks: WebhookRow[] }>(
      "/v1/moysklad/webhooks",
      { ...tenantBody.value, baseUrl: webhookBaseUrl.value.trim() },
    );
    webhooks.value = result.webhooks;
    note.value =
      result.registered > 0
        ? `Зарегистрировано подписок: ${result.registered}.`
        : `Все подписки уже зарегистрированы (${result.skipped}).`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка регистрации";
  } finally {
    webhookBusy.value = false;
  }
}

async function removeWebhook(id: string): Promise<void> {
  error.value = "";
  try {
    await api.del(`/v1/moysklad/webhooks/${id}`, tenantBody.value);
    await loadWebhooks();
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка удаления";
  }
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Интеграции</h1>
      <p>МойСклад: каталог с минимальными ценами и вебхуки (ADR 0008)</p>
    </div>

    <div v-if="error" class="error-note" role="alert">{{ error }}</div>
    <div v-if="note" class="ok-note">{{ note }}</div>

    <div class="field" style="max-width: 360px; margin-bottom: 20px;" v-if="isSuper">
      <label for="tenant">Сеть</label>
      <select id="tenant" v-model="tenantId" @change="loadWebhooks">
        <option v-for="tenant in tenants" :key="tenant.id" :value="tenant.id">
          {{ tenant.name }} ({{ tenant.slug }})
        </option>
      </select>
    </div>

    <div class="two-col">
      <div class="panel">
        <h2 style="margin-bottom: 10px;">Каталог товаров</h2>
        <p class="muted" style="font-size: 13px;">
          Снапшот из МойСклад с минимальными ценами — они ограничивают списание баллов
          по корзине (нельзя пробить ниже минимальной). Ночная синхронизация — в 03:00.
        </p>
        <div class="row-actions">
          <button type="button" class="ghost" :disabled="catalogBusy" @click="syncCatalog(true)">
            {{ catalogBusy ? "Работаем…" : "Проверить (без записи)" }}
          </button>
          <button type="button" :disabled="catalogBusy" @click="syncCatalog(false)">
            Синхронизировать
          </button>
        </div>
        <p v-if="catalogReport" class="muted" style="font-size: 13px;">
          Отчёт: создано {{ catalogReport.created }}, обновлено {{ catalogReport.updated }},
          без изменений {{ catalogReport.unchanged }}, в архив {{ catalogReport.archived }}.
        </p>
      </div>

      <div class="panel">
        <h2 style="margin-bottom: 10px;">Вебхуки МойСклад</h2>
        <p class="muted" style="font-size: 13px;">
          Регистрации контрагентов, продажи и изменения товаров приходят автоматически.
          Нужен публичный адрес Лои (https) — например, https://loyalty.prohook.ru.
        </p>
        <div class="field">
          <label for="base-url">Публичный адрес Лои</label>
          <input
            id="base-url"
            v-model="webhookBaseUrl"
            placeholder="https://loyalty.example"
          />
        </div>
        <button
          type="button"
          :disabled="webhookBusy || !webhookBaseUrl.trim()"
          style="width: 100%;"
          @click="registerWebhooks"
        >
          {{ webhookBusy ? "Регистрируем…" : "Зарегистрировать подписки" }}
        </button>

        <div v-if="webhooks.length" style="margin-top: 16px; border-top: 1px solid var(--line); padding-top: 12px;">
          <div class="muted" style="font-size: 13px; margin-bottom: 6px;">Активные подписки:</div>
          <div
            v-for="webhook in webhooks"
            :key="webhook.id"
            class="row-actions"
            style="justify-content: space-between; align-items: baseline; gap: 8px;"
          >
            <div style="min-width: 0;">
              <b>{{ webhook.entityType ?? "?" }}</b>
              <span class="muted" style="font-size: 12px; word-break: break-all;">
                {{ Array.isArray(webhook.action) ? webhook.action.join(", ") : webhook.action }} · {{ webhook.url }}
              </span>
            </div>
            <button type="button" class="ghost" @click="removeWebhook(webhook.id)">Удалить</button>
          </div>
        </div>
        <div v-else class="muted" style="font-size: 13px; margin-top: 12px;">
          Подписок пока нет.
        </div>
      </div>
    </div>
  </AppLayout>
</template>
