<script setup lang="ts">
import { onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import Drawer from "../components/ui/Drawer.vue";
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

interface Card {
  member: Member & { middleName: string | null; birthDate: string | null };
  account: { id: string; balancePoints: number; status: string };
  identities: { provider: string; verifiedAt: string }[];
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

const selected = ref<Card | null>(null);
const selectedBusy = ref(false);

const drawerOpen = ref(false);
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

async function select(member: Member): Promise<void> {
  selectedBusy.value = true;
  selected.value = null;
  try {
    selected.value = await api.get<Card>(`/v1/members/${member.id}`);
  } catch {
    selected.value = null;
  } finally {
    selectedBusy.value = false;
  }
}

async function createMember(): Promise<void> {
  createError.value = "";
  creating.value = true;
  try {
    const created = await api.post<{ member: Member }>("/v1/members", {
      phone: newPhone.value,
      ...(newFirstName.value ? { firstName: newFirstName.value } : {}),
      ...(newLastName.value ? { lastName: newLastName.value } : {}),
    });
    drawerOpen.value = false;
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

function memberName(member: { lastName: string | null; firstName: string | null }): string {
  return [member.lastName, member.firstName].filter(Boolean).join(" ") || "Без имени";
}

function totalPages(): number {
  return Math.max(1, Math.ceil(total.value / 25));
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Покупатели</h1>
        <p>{{ total.toLocaleString("ru-RU") }} участников программы</p>
      </div>
      <div class="actions">
        <button
          v-if="auth.user && auth.user.role !== 'manager'"
          type="button"
          @click="drawerOpen = true"
        >
          <AppIcon name="plus" :size="16" />
          Зарегистрировать
        </button>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <div class="split">
      <section>
        <div class="toolbar">
          <input
            v-model="searchPhone"
            placeholder="Телефон"
            style="width: 180px;"
            @keydown.enter="page = 1; load()"
          />
          <input
            v-model="searchName"
            placeholder="Фамилия или имя"
            style="width: 220px;"
            @keydown.enter="page = 1; load()"
          />
          <button type="button" class="ghost" @click="page = 1; load()">
            <AppIcon name="search" :size="15" />
            Искать
          </button>
          <span class="grow" />
          <span v-if="busy" class="faint" style="font-size: 13px;">Загрузка…</span>
        </div>

        <div class="table-wrap" v-if="items.length">
          <table class="list">
            <thead>
              <tr>
                <th>Телефон</th>
                <th>Имя</th>
                <th>Статус</th>
                <th>С нами с</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="member in items"
                :key="member.id"
                class="clickable"
                :class="{ selected: selected?.member.id === member.id }"
                @click="select(member)"
                @keydown.enter="select(member)"
                tabindex="0"
              >
                <td class="mono">{{ member.phone }}</td>
                <td>{{ memberName(member) }}</td>
                <td>
                  <span class="chip" :class="member.status">
                    {{ member.status === "active" ? "активен" : "заблокирован" }}
                  </span>
                </td>
                <td class="muted">{{ fmtDate(member.createdAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty panel">
          <span class="empty-icon"><AppIcon name="users" :size="20" /></span>
          <template v-if="searchPhone || searchName">Ничего не найдено — уточните запрос</template>
          <template v-else>Покупателей пока нет. Зарегистрируйте первого</template>
        </div>

        <div class="pager" v-if="total > 25">
          <button type="button" class="ghost sm" :disabled="page <= 1" @click="page -= 1; load()">
            <AppIcon name="chevronLeft" :size="15" />
          </button>
          <span>страница <b class="num">{{ page }}</b> из <b class="num">{{ totalPages() }}</b></span>
          <button type="button" class="ghost sm" :disabled="page >= totalPages()" @click="page += 1; load()">
            <AppIcon name="chevronRight" :size="15" />
          </button>
        </div>
      </section>

      <aside class="panel" aria-label="Инспектор покупателя">
        <template v-if="selected">
          <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 14px;">
            <span class="avatar" aria-hidden="true">
              {{ (memberName(selected.member)[0] ?? "?").toUpperCase() }}
            </span>
            <div style="min-width: 0;">
              <b style="font-size: 15px;">{{ memberName(selected.member) }}</b>
              <div class="mono muted" style="font-size: 12.5px;">{{ selected.member.phone }}</div>
            </div>
          </div>

          <div class="balance-hero" style="font-size: 32px; margin-bottom: 2px;">
            {{ selected.account.balancePoints.toLocaleString("ru-RU") }}
          </div>
          <p class="muted" style="margin: 0 0 12px; font-size: 12.5px;">
            баллов · счёт {{ selected.account.status === "active" ? "активен" : "заблокирован" }}
          </p>

          <dl style="margin: 0;">
            <div class="inspector-row">
              <dt>Статус</dt>
              <dd>
                <span class="chip" :class="selected.member.status">
                  {{ selected.member.status === "active" ? "активен" : "заблокирован" }}
                </span>
              </dd>
            </div>
            <div class="inspector-row">
              <dt>С нами с</dt>
              <dd class="num">{{ fmtDate(selected.member.createdAt) }}</dd>
            </div>
            <div v-if="selected.identities.length" class="inspector-row">
              <dt>Привязки</dt>
              <dd>{{ selected.identities.map((i) => (i.provider === "telegram" ? "Telegram" : i.provider)).join(", ") }}</dd>
            </div>
          </dl>

          <button
            type="button"
            class="subtle"
            style="width: 100%; margin-top: 14px;"
            @click="router.push(`/members/${selected.member.id}`)"
          >
            Открыть карточку
            <AppIcon name="chevronRight" :size="15" />
          </button>
        </template>

        <template v-else-if="selectedBusy">
          <p class="muted" style="text-align: center; padding: 24px 0;">Загружаем данные покупателя…</p>
        </template>

        <template v-else>
          <div class="panel-head" style="margin-bottom: 8px;">
            <h2 style="margin: 0;">Инспектор</h2>
          </div>
          <div class="empty" style="padding: 28px 8px;">
            <span class="empty-icon"><AppIcon name="user" :size="20" /></span>
            Выберите покупателя в таблице — здесь появятся его баланс и быстрые действия
          </div>
        </template>
      </aside>
    </div>

    <Drawer
      :open="drawerOpen"
      title="Зарегистрировать покупателя"
      subtitle="Телефон обязателен, имя — по желанию"
      @close="drawerOpen = false"
    >
      <form id="member-form" @submit.prevent="createMember">
        <div class="grid-2">
          <div class="field">
            <label for="m-last">Фамилия</label>
            <input id="m-last" v-model="newLastName" autocomplete="off" />
          </div>
          <div class="field">
            <label for="m-first">Имя</label>
            <input id="m-first" v-model="newFirstName" autocomplete="off" />
          </div>
        </div>
        <div class="field">
          <label for="m-phone">Телефон</label>
          <input id="m-phone" v-model="newPhone" placeholder="+7 900 000-00-00" required />
        </div>
        <div v-if="createError" class="error-note" role="alert">{{ createError }}</div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="drawerOpen = false">Отмена</button>
        <button type="submit" form="member-form" :disabled="creating || !newPhone">
          {{ creating ? "Регистрируем…" : "Зарегистрировать" }}
        </button>
      </template>
    </Drawer>
  </AppLayout>
</template>
