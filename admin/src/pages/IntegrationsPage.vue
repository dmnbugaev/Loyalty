<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import MoyskladDiscountFailures from '../components/integrations/MoyskladDiscountFailures.vue';
import { api } from '../api.js';
import { auth } from '../auth.js';

interface Tenant {
  id: string;
  slug: string;
  name: string;
}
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
const tenantId = ref('');
const error = ref('');
const note = ref('');

const catalogBusy = ref(false);
const catalogReport = ref<SyncReport | null>(null);

const webhookBaseUrl = ref('');
const webhookBusy = ref(false);
const webhooks = ref<WebhookRow[]>([]);

const isSuper = computed(() => auth.user?.role === 'super_admin');

const tenantQuery = computed(() =>
  isSuper.value && tenantId.value ? `?tenantId=${tenantId.value}` : '',
);
const tenantBody = computed(() =>
  isSuper.value && tenantId.value ? { tenantId: tenantId.value } : {},
);

async function load(): Promise<void> {
  error.value = '';
  try {
    if (isSuper.value) {
      tenants.value = await api.get<Tenant[]>('/v1/tenants');
      if (tenants.value.length > 0) tenantId.value = tenants.value[0].id;
    }
    await loadWebhooks();
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
  }
}

onMounted(load);

async function syncCatalog(dryRun: boolean): Promise<void> {
  error.value = '';
  note.value = '';
  catalogBusy.value = true;
  try {
    const report = await api.post<SyncReport>('/v1/moysklad/products/sync', {
      ...tenantBody.value,
      dryRun,
    });
    catalogReport.value = report;
    note.value = dryRun
      ? `Проверка: будет создано ${report.created}, обновлено ${report.updated}, в архив ${report.archived}.`
      : `Каталог синхронизирован: +${report.created} новых, ${report.updated} обновлено, ${report.archived} в архив.`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка синхронизации';
  } finally {
    catalogBusy.value = false;
  }
}

async function loadWebhooks(): Promise<void> {
  webhooks.value = (
    await api.get<{ items: WebhookRow[] }>(
      `/v1/moysklad/webhooks${tenantQuery.value}`,
    )
  ).items;
}

async function registerWebhooks(): Promise<void> {
  error.value = '';
  note.value = '';
  webhookBusy.value = true;
  try {
    const result = await api.post<{
      registered: number;
      skipped: number;
      webhooks: WebhookRow[];
    }>('/v1/moysklad/webhooks', {
      ...tenantBody.value,
      baseUrl: webhookBaseUrl.value.trim(),
    });
    webhooks.value = result.webhooks;
    note.value =
      result.registered > 0
        ? `Зарегистрировано подписок: ${result.registered}.`
        : `Все подписки уже зарегистрированы (${result.skipped}).`;
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка регистрации';
  } finally {
    webhookBusy.value = false;
  }
}

async function removeWebhook(id: string): Promise<void> {
  error.value = '';
  try {
    await api.del(`/v1/moysklad/webhooks/${id}`, tenantBody.value);
    await loadWebhooks();
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка удаления';
  }
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Интеграции</h1>
        <p>МойСклад: каталог с минимальными ценами и вебхуки (ADR 0008)</p>
      </div>
      <div class="actions" v-if="isSuper">
        <select v-model="tenantId" @change="loadWebhooks" class="toolbar">
          <option v-for="tenant in tenants" :key="tenant.id" :value="tenant.id">
            {{ tenant.name }} ({{ tenant.slug }})
          </option>
        </select>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>
    <div v-if="note" class="ok-note">
      <AppIcon name="check" :size="15" />
      {{ note }}
    </div>

    <div class="split-2">
      <section class="panel">
        <div class="panel-head">
          <span class="kpi-icon"><AppIcon name="refresh" :size="16" /></span>
          <div>
            <h2 style="margin: 0">Каталог товаров</h2>
            <p style="margin: 2px 0 0">
              снапшот из МойСклад с минимальными ценами
            </p>
          </div>
        </div>
        <p class="muted" style="font-size: 13.5px; margin: 0 0 14px">
          Минимальные цены ограничивают списание баллов по корзине — ниже
          пробить нельзя. Ночная синхронизация — в 03:00.
        </p>
        <div class="row-actions">
          <button
            type="button"
            class="ghost"
            :disabled="catalogBusy"
            @click="syncCatalog(true)"
          >
            {{ catalogBusy ? 'Работаем…' : 'Проверить (без записи)' }}
          </button>
          <button
            type="button"
            :disabled="catalogBusy"
            @click="syncCatalog(false)"
          >
            Синхронизировать
          </button>
        </div>
        <div
          v-if="catalogReport"
          class="row-actions"
          style="
            gap: 20px;
            margin-top: 16px;
            padding-top: 14px;
            border-top: 1px dashed var(--border);
          "
        >
          <div>
            <div class="kpi-value" style="font-size: 20px">
              {{ catalogReport.created }}
            </div>
            <div class="kpi-sub">создано</div>
          </div>
          <div>
            <div class="kpi-value" style="font-size: 20px">
              {{ catalogReport.updated }}
            </div>
            <div class="kpi-sub">обновлено</div>
          </div>
          <div>
            <div class="kpi-value" style="font-size: 20px">
              {{ catalogReport.unchanged }}
            </div>
            <div class="kpi-sub">без изменений</div>
          </div>
          <div>
            <div class="kpi-value" style="font-size: 20px">
              {{ catalogReport.archived }}
            </div>
            <div class="kpi-sub">в архив</div>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <span class="kpi-icon"><AppIcon name="plug" :size="16" /></span>
          <div>
            <h2 style="margin: 0">Вебхуки МойСклад</h2>
            <p style="margin: 2px 0 0">события приходят автоматически</p>
          </div>
        </div>
        <p class="muted" style="font-size: 13.5px; margin: 0 0 14px">
          Регистрации контрагентов, продажи и изменения товаров. Нужен публичный
          адрес Лои (https) — например, https://loyalty.prohook.ru.
        </p>
        <div class="field">
          <label for="base-url">Публичный адрес Лои</label>
          <input
            id="base-url"
            v-model="webhookBaseUrl"
            placeholder="https://loyalty.example"
            class="mono"
          />
        </div>
        <button
          type="button"
          style="width: 100%"
          :disabled="webhookBusy || !webhookBaseUrl.trim()"
          @click="registerWebhooks"
        >
          {{ webhookBusy ? 'Регистрируем…' : 'Зарегистрировать подписки' }}
        </button>

        <div
          v-if="webhooks.length"
          style="
            margin-top: 16px;
            border-top: 1px solid var(--border);
            padding-top: 12px;
          "
        >
          <div class="kpi-sub" style="margin-bottom: 8px">
            Активные подписки
          </div>
          <div
            v-for="webhook in webhooks"
            :key="webhook.id"
            class="row-actions"
            style="
              justify-content: space-between;
              align-items: baseline;
              gap: 8px;
              padding: 6px 0;
              border-bottom: 1px dashed var(--border);
            "
          >
            <div style="min-width: 0">
              <b class="mono" style="font-size: 13px">{{
                webhook.entityType ?? '?'
              }}</b>
              <div
                class="faint mono"
                style="font-size: 11px; word-break: break-all"
              >
                {{
                  Array.isArray(webhook.action)
                    ? webhook.action.join(', ')
                    : webhook.action
                }}
                · {{ webhook.url }}
              </div>
            </div>
            <button
              type="button"
              class="ghost sm"
              @click="removeWebhook(webhook.id)"
            >
              Удалить
            </button>
          </div>
        </div>
        <div v-else class="muted" style="font-size: 13px; margin-top: 12px">
          Подписок пока нет.
        </div>
      </section>
    </div>

    <MoyskladDiscountFailures
      :tenant-id="isSuper ? tenantId : undefined"
      style="margin-top: 20px"
    />
  </AppLayout>
</template>
