<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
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
      <h1>Привязки Telegram</h1>
      <p>заявки покупателей на подтверждение списаний кодом</p>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>
    <div v-if="actionError" class="error-note">{{ actionError }}</div>

    <p class="muted" style="max-width: 720px;">
      Покупатель просит привязать свой Telegram в мини-приложении и называет вам код подтверждения.
      Сверьте личность покупателя (телефон и код на экране) — только после этого привязывайте аккаунт:
      на него будут приходить коды списания баллов.
    </p>

    <div class="filters">
      <select v-model="filter" @change="load">
        <option value="pending">Ожидают решения</option>
        <option value="approved">Одобренные</option>
        <option value="rejected">Отклонённые</option>
        <option value="">Все</option>
      </select>
    </div>

    <table class="list" v-if="requests.length">
      <thead>
        <tr><th>Когда</th><th>Телефон</th><th>Telegram</th><th>Код</th><th>Статус</th><th v-if="canReview()"></th></tr>
      </thead>
      <tbody>
        <tr v-for="request in requests" :key="request.id">
          <td class="muted">{{ fmtDate(request.createdAt) }}</td>
          <td class="mono">{{ request.phone }}</td>
          <td>
            {{ request.providerUsername ? `@${request.providerUsername}` : `ID ${request.providerUserId}` }}
          </td>
          <td><b class="mono" style="font-size: 17px; letter-spacing: 0.08em;">{{ request.pairingCode }}</b></td>
          <td><span class="chip" :class="request.status">{{ request.status === "pending" ? "ожидает" : request.status === "approved" ? "привязан" : "отклонена" }}</span></td>
          <td v-if="canReview()">
            <div class="row-actions" style="flex-wrap: nowrap;" v-if="request.status === 'pending'">
              <button type="button" @click="approve(request)">Привязать</button>
              <button type="button" class="ghost" @click="reject(request)">Отклонить</button>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty panel">Заявок нет — все обработаны.</div>
  </AppLayout>
</template>
