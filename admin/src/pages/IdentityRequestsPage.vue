<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import { api } from "../api.js";
import { auth } from "../auth.js";

interface IdentityRequest {
  id: string;
  provider: string;
  providerUsername: string | null;
  providerUserId: string;
  phone: string;
  status: string;
  pairingCode: string;
  createdAt: string;
  reviewNote: string | null;
}

const requests = ref<IdentityRequest[]>([]);
const error = ref("");
const actionError = ref("");
const filter = ref("pending");

async function load(): Promise<void> {
  try {
    const params = filter.value ? `?status=${filter.value}` : "";
    requests.value = await api.get<IdentityRequest[]>(`/v1/identity-requests${params}`);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

async function approve(request: IdentityRequest): Promise<void> {
  actionError.value = "";
  try {
    await api.post(`/v1/identity-requests/${request.id}/approve`, {
      note: "Личность проверена в магазине",
    });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка";
  }
}

async function reject(request: IdentityRequest): Promise<void> {
  actionError.value = "";
  try {
    await api.post(`/v1/identity-requests/${request.id}/reject`, {
      note: "Личность не подтверждена",
    });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка";
  }
}

function fmtDate(value: string): string {
  return new Date(value).toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" });
}

const canReview = () => auth.user?.role === "super_admin" || auth.user?.role === "tenant_admin";
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Привязки Telegram</h1>
        <p>заявки покупателей на подтверждение списаний кодом</p>
      </div>
      <div class="actions">
        <div class="tabs" style="margin-bottom: 0; border-bottom: 0;">
          <button type="button" class="tab" :class="{ on: filter === 'pending' }" @click="filter = 'pending'; load()">
            Ожидают
          </button>
          <button type="button" class="tab" :class="{ on: filter === 'approved' }" @click="filter = 'approved'; load()">
            Одобренные
          </button>
          <button type="button" class="tab" :class="{ on: filter === 'rejected' }" @click="filter = 'rejected'; load()">
            Отклонённые
          </button>
          <button type="button" class="tab" :class="{ on: filter === '' }" @click="filter = ''; load()">
            Все
          </button>
        </div>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>
    <div v-if="actionError" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ actionError }}
    </div>

    <p class="muted" style="max-width: 720px;">
      Покупатель просит привязать свой Telegram в мини-приложении и называет вам код подтверждения.
      Сверьте личность покупателя (телефон и код на экране) — только после этого привязывайте аккаунт:
      на него будут приходить коды списания баллов.
    </p>

    <div class="table-wrap" v-if="requests.length">
      <table class="list">
        <thead>
          <tr>
            <th>Когда</th>
            <th>Телефон</th>
            <th>Telegram</th>
            <th>Код</th>
            <th>Статус</th>
            <th v-if="canReview()" style="text-align: right;"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="request in requests" :key="request.id">
            <td class="muted" style="white-space: nowrap;">{{ fmtDate(request.createdAt) }}</td>
            <td class="mono">{{ request.phone }}</td>
            <td>
              {{ request.providerUsername ? `@${request.providerUsername}` : `ID ${request.providerUserId}` }}
            </td>
            <td><span class="code-big" style="font-size: 14px; padding: 2px 8px;">{{ request.pairingCode }}</span></td>
            <td>
              <span class="chip" :class="request.status">
                {{ request.status === "pending" ? "ожидает" : request.status === "approved" ? "привязан" : "отклонена" }}
              </span>
            </td>
            <td v-if="canReview()" style="text-align: right;">
              <div class="row-actions" style="flex-wrap: nowrap; justify-content: flex-end;" v-if="request.status === 'pending'">
                <button type="button" class="sm" @click="approve(request)">
                  <AppIcon name="check" :size="14" />
                  Привязать
                </button>
                <button type="button" class="ghost sm" @click="reject(request)">Отклонить</button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="send" :size="20" /></span>
      Заявок нет — все обработаны
    </div>
  </AppLayout>
</template>
