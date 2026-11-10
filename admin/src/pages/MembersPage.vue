<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";
import { auth } from "../auth.js";

interface Member {
  id: string;
  phone: string;
  lastName: string | null;
  firstName: string | null;
  status: string;
  createdAt: string;
}

const router = useRouter();
const items = ref<Member[]>([]);
const total = ref(0);
const page = ref(1);
const query = ref("");
const searchPhone = ref("");
const searchName = ref("");
const error = ref("");
const busy = ref(false);

const newPhone = ref("");
const newFirstName = ref("");
const newLastName = ref("");
const createError = ref("");
const creating = ref(false);

async function load(): Promise<void> {
  busy.value = true;
  error.value = "";
  try {
    const params = new URLSearchParams({ page: String(page.value), limit: "25" });
    if (searchPhone.value.trim()) params.set("phone", searchPhone.value.trim());
    if (searchName.value.trim()) params.set("name", searchName.value.trim());
    const result = await api.get<{ items: Member[]; total: number }>(
      `/v1/members/search?${params.toString()}`,
    );
    items.value = result.items;
    total.value = result.total;
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  } finally {
    busy.value = false;
  }
}

onMounted(load);

async function createMember(): Promise<void> {
  createError.value = "";
  creating.value = true;
  try {
    const created = await api.post<{ member: Member }>("/v1/members", {
      phone: newPhone.value,
      ...(newFirstName.value ? { firstName: newFirstName.value } : {}),
      ...(newLastName.value ? { lastName: newLastName.value } : {}),
    });
    newPhone.value = "";
    newFirstName.value = "";
    newLastName.value = "";
    void router.push(`/members/${created.member.id}`);
  } catch (e) {
    createError.value = e instanceof Error ? e.message : "Ошибка регистрации";
  } finally {
    creating.value = false;
  }
}

function fmtDate(value: string): string {
  return new Date(value).toLocaleDateString("ru-RU");
}

function totalPages(): number {
  return Math.max(1, Math.ceil(total.value / 25));
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Покупатели</h1>
      <p>{{ total }} участников</p>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>

    <div class="filters">
      <input v-model="searchPhone" placeholder="Телефон" @keydown.enter="page = 1; load()" />
      <input v-model="searchName" placeholder="Фамилия или имя" @keydown.enter="page = 1; load()" />
      <button type="button" class="ghost" @click="page = 1; load()">Искать</button>
    </div>

    <table class="list" v-if="items.length">
      <thead>
        <tr><th>Телефон</th><th>Имя</th><th>Статус</th><th>С нами с</th></tr>
      </thead>
      <tbody>
        <tr v-for="member in items" :key="member.id" class="clickable" @click="router.push(`/members/${member.id}`)">
          <td class="mono">{{ member.phone }}</td>
          <td>{{ [member.lastName, member.firstName].filter(Boolean).join(" ") || "—" }}</td>
          <td><span class="chip" :class="member.status">{{ member.status === "active" ? "активен" : "заблокирован" }}</span></td>
          <td class="muted">{{ fmtDate(member.createdAt) }}</td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty panel">
      <template v-if="searchPhone || searchName">Ничего не найдено.</template>
      <template v-else>Покупателей пока нет. Зарегистрируйте первого.</template>
    </div>

    <div class="row-actions" style="margin-top: 14px;" v-if="total > 25">
      <button type="button" class="ghost" :disabled="page <= 1" @click="page -= 1; load()">Назад</button>
      <span class="muted">страница {{ page }} из {{ totalPages() }}</span>
      <button type="button" class="ghost" :disabled="page >= totalPages()" @click="page += 1; load()">Вперёд</button>
    </div>

    <form v-if="auth.user && auth.user.role !== 'manager'" class="panel" style="max-width: 520px; margin-top: 28px;" @submit.prevent="createMember">
      <h2 style="margin-bottom: 12px;">Зарегистрировать покупателя</h2>
      <div class="grid-2">
        <div class="field">
          <label for="m-last">Фамилия</label>
          <input id="m-last" v-model="newLastName" />
        </div>
        <div class="field">
          <label for="m-first">Имя</label>
          <input id="m-first" v-model="newFirstName" />
        </div>
      </div>
      <div class="field">
        <label for="m-phone">Телефон</label>
        <input id="m-phone" v-model="newPhone" placeholder="+7 900 000-00-00" required />
      </div>
      <div v-if="createError" class="error-note">{{ createError }}</div>
      <button type="submit" :disabled="creating || !newPhone">Зарегистрировать</button>
    </form>
  </AppLayout>
</template>
