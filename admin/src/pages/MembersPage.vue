<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import AppLayout from '../components/AppLayout.vue';
import AppIcon from '../components/AppIcon.vue';
import Drawer from '../components/ui/Drawer.vue';
import { api, downloadFile } from '../api.js';
import { auth } from '../auth.js';

interface Member {
  id: string;
  phone: string;
  cardNumber: number | null;
  lastName: string | null;
  firstName: string | null;
  status: string;
  source: string;
  createdAt: string;
  balancePoints: number;
  cashbackPercent: number | null;
  purchasesCount: number;
  totalSpendMinor: number;
  avgCheckMinor: number | null;
}

interface Card {
  member: Member & { middleName: string | null; birthDate: string | null };
  account: { id: string; balancePoints: number; status: string };
  identities: { provider: string; verifiedAt: string }[];
}

const SOURCE_LABELS: Record<string, string> = {
  admin_panel: 'панель',
  manual: 'вручную',
  miniapp_telegram: 'Telegram',
  miniapp_max: 'MAX',
  website: 'сайт',
  import_teyca: 'Тейка',
  import_moysklad: 'МойСклад',
};

const router = useRouter();
const items = ref<Member[]>([]);
const total = ref(0);
const page = ref(1);
const searchPhone = ref('');
const searchName = ref('');
const searchCard = ref('');
const searchStatus = ref<'' | 'active' | 'blocked'>('');
const error = ref('');
const busy = ref(false);
const exportBusy = ref(false);

const selected = ref<Card | null>(null);
const selectedBusy = ref(false);

const drawerOpen = ref(false);
const newPhone = ref('');
const newFirstName = ref('');
const newLastName = ref('');
const createError = ref('');
const creating = ref(false);

/* «Изменить таблицу» — Teyca-style column picker (persisted). */
const COLUMNS_KEY = 'loyalty_members_columns';
const DEFAULT_COLUMNS: Record<string, boolean> = {
  phone: true,
  name: true,
  card: false,
  bonuses: true,
  cashback: true,
  spend: false,
  status: true,
  source: false,
  createdAt: true,
};
const COLUMN_TITLES: Record<string, string> = {
  phone: 'Телефон',
  name: 'Имя',
  card: '№ карты',
  bonuses: 'Бонусы',
  cashback: 'Кешбэк',
  spend: 'Ср. чек и сумма',
  status: 'Статус',
  source: 'Источник',
  createdAt: 'С нами с',
};
const columns = ref<Record<string, boolean>>(
  (() => {
    try {
      return {
        ...DEFAULT_COLUMNS,
        ...(JSON.parse(localStorage.getItem(COLUMNS_KEY) ?? '{}') as Record<
          string,
          boolean
        >),
      };
    } catch {
      return { ...DEFAULT_COLUMNS };
    }
  })(),
);
const columnsOpen = ref(false);

function toggleColumn(key: string): void {
  columns.value[key] = !columns.value[key];
  localStorage.setItem(COLUMNS_KEY, JSON.stringify(columns.value));
}

const canExport = () =>
  auth.user?.role === 'super_admin' ||
  auth.user?.role === 'tenant_admin' ||
  auth.user?.role === 'manager';

async function exportMembers(): Promise<void> {
  exportBusy.value = true;
  try {
    await downloadFile('/v1/admin/export/members', 'loya-members.xlsx');
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка экспорта';
  } finally {
    exportBusy.value = false;
  }
}

async function load(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    const params = new URLSearchParams({
      page: String(page.value),
      limit: '25',
    });
    if (searchPhone.value.trim()) params.set('phone', searchPhone.value.trim());
    if (searchName.value.trim()) params.set('name', searchName.value.trim());
    if (/^\d{1,9}$/.test(searchCard.value.trim()))
      params.set('card', searchCard.value.trim());
    if (searchStatus.value) params.set('status', searchStatus.value);
    const result = await api.get<{ items: Member[]; total: number }>(
      `/v1/members/search?${params.toString()}`,
    );
    items.value = result.items;
    total.value = result.total;
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Ошибка загрузки';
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
  createError.value = '';
  creating.value = true;
  try {
    const created = await api.post<{ member: Member }>('/v1/members', {
      phone: newPhone.value,
      ...(newFirstName.value ? { firstName: newFirstName.value } : {}),
      ...(newLastName.value ? { lastName: newLastName.value } : {}),
    });
    drawerOpen.value = false;
    newPhone.value = '';
    newFirstName.value = '';
    newLastName.value = '';
    void router.push(`/members/${created.member.id}`);
  } catch (e) {
    createError.value = e instanceof Error ? e.message : 'Ошибка регистрации';
  } finally {
    creating.value = false;
  }
}

function fmtDate(value: string): string {
  return new Date(value).toLocaleDateString('ru-RU');
}

function fmtRub(minor: number | null): string {
  if (minor === null) return '—';
  return `${Math.round(minor / 100).toLocaleString('ru-RU')} ₽`;
}

function memberName(member: {
  lastName: string | null;
  firstName: string | null;
}): string {
  return (
    [member.lastName, member.firstName].filter(Boolean).join(' ') || 'Без имени'
  );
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
        <p>{{ total.toLocaleString('ru-RU') }} участников программы</p>
      </div>
      <div class="actions">
        <button
          v-if="auth.user && auth.user.role !== 'manager'"
          type="button"
          @click="drawerOpen = true"
        >
          <AppIcon name="plus" :size="16" />
          Добавить покупателя
        </button>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>

    <div class="split">
      <section>
        <form
          class="toolbar"
          aria-label="Фильтры покупателей"
          @submit.prevent="
            page = 1;
            load();
          "
        >
          <label class="filter-field filter-search">
            <span>Телефон</span>
            <input
              v-model="searchPhone"
              type="search"
              placeholder="7900…"
              autocomplete="off"
            />
          </label>
          <label class="filter-field filter-search">
            <span>Фамилия или имя</span>
            <input
              v-model="searchName"
              type="search"
              placeholder="Начните вводить"
              autocomplete="off"
            />
          </label>
          <label class="filter-field" style="width: 130px">
            <span>Номер карты</span>
            <input
              v-model="searchCard"
              inputmode="numeric"
              placeholder="1000001"
              autocomplete="off"
            />
          </label>
          <label class="filter-field" style="width: 170px">
            <span>Статус</span>
            <select
              v-model="searchStatus"
              @change="
                page = 1;
                load();
              "
            >
              <option value="">Все статусы</option>
              <option value="active">Активные</option>
              <option value="blocked">Заблокированные</option>
            </select>
          </label>
          <div class="filter-actions">
            <button type="submit" class="ghost">
              <AppIcon name="search" :size="17" />
              Найти
            </button>
            <router-link to="/imports" class="btn ghost">
              <AppIcon name="upload" :size="17" />
              Импорт
            </router-link>
            <button
              v-if="canExport()"
              type="button"
              class="ghost"
              :disabled="exportBusy"
              @click="exportMembers"
            >
              <AppIcon name="file" :size="17" />
              {{ exportBusy ? 'Готовим…' : 'Экспорт' }}
            </button>
            <div class="topbar-action-wrap">
              <button
                type="button"
                class="icon-btn"
                title="Настроить колонки"
                aria-label="Настроить колонки"
                aria-controls="member-columns"
                :aria-expanded="columnsOpen"
                @click="columnsOpen = !columnsOpen"
              >
                <AppIcon name="sliders" :size="18" />
              </button>
              <Transition name="popover">
                <div
                  v-if="columnsOpen"
                  id="member-columns"
                  class="notif-pop"
                  style="right: 0; min-width: 220px"
                >
                  <header>Колонки таблицы</header>
                  <label
                    v-for="(on, key) in columns"
                    :key="key"
                    class="check-line"
                  >
                    <input
                      type="checkbox"
                      :checked="on"
                      @change="toggleColumn(String(key))"
                    />
                    <span>{{ COLUMN_TITLES[String(key)] ?? key }}</span>
                  </label>
                </div>
              </Transition>
            </div>
          </div>
          <span v-if="busy" class="faint" role="status">Обновляем список…</span>
        </form>

        <div
          class="table-wrap"
          v-if="items.length"
          tabindex="0"
          role="region"
          aria-label="Список покупателей"
        >
          <table class="list">
            <thead>
              <tr>
                <th v-if="columns.phone">Телефон</th>
                <th v-if="columns.name">Имя</th>
                <th v-if="columns.card">№ карты</th>
                <th v-if="columns.bonuses" class="num">Бонусы</th>
                <th v-if="columns.cashback" class="num">Кешбэк</th>
                <th v-if="columns.spend">Средний чек / сумма</th>
                <th v-if="columns.status">Статус</th>
                <th v-if="columns.source">Источник</th>
                <th v-if="columns.createdAt">С нами с</th>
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
                <td v-if="columns.phone" class="mono">{{ member.phone }}</td>
                <td v-if="columns.name">{{ memberName(member) }}</td>
                <td v-if="columns.card" class="mono">
                  {{ member.cardNumber ?? '—' }}
                </td>
                <td v-if="columns.bonuses" class="num">
                  <b class="num">{{
                    member.balancePoints.toLocaleString('ru-RU')
                  }}</b>
                </td>
                <td v-if="columns.cashback" class="num">
                  {{
                    member.cashbackPercent === null
                      ? '—'
                      : `${member.cashbackPercent}%`
                  }}
                </td>
                <td v-if="columns.spend" class="muted">
                  <span v-if="member.purchasesCount > 0">
                    {{ fmtRub(member.avgCheckMinor) }} ·
                    {{ fmtRub(member.totalSpendMinor) }}
                  </span>
                  <span v-else>—</span>
                </td>
                <td v-if="columns.status">
                  <span class="chip" :class="member.status">
                    {{
                      member.status === 'active' ? 'активен' : 'заблокирован'
                    }}
                  </span>
                </td>
                <td v-if="columns.source" class="muted">
                  {{ SOURCE_LABELS[member.source] ?? member.source }}
                </td>
                <td v-if="columns.createdAt" class="muted">
                  {{ fmtDate(member.createdAt) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else class="empty panel">
          <span class="empty-icon"><AppIcon name="users" :size="20" /></span>
          <template v-if="searchPhone || searchName"
            >Ничего не найдено — уточните запрос</template
          >
          <template v-else
            >Покупателей пока нет. Зарегистрируйте первого</template
          >
        </div>

        <div class="pager" v-if="total > 25">
          <button
            type="button"
            class="ghost sm"
            :disabled="page <= 1"
            @click="
              page -= 1;
              load();
            "
          >
            <AppIcon name="chevronLeft" :size="15" />
          </button>
          <span
            >страница <b class="num">{{ page }}</b> из
            <b class="num">{{ totalPages() }}</b></span
          >
          <button
            type="button"
            class="ghost sm"
            :disabled="page >= totalPages()"
            @click="
              page += 1;
              load();
            "
          >
            <AppIcon name="chevronRight" :size="15" />
          </button>
        </div>
      </section>

      <aside class="panel" aria-label="Инспектор покупателя">
        <template v-if="selected">
          <div
            style="
              display: flex;
              align-items: center;
              gap: 12px;
              margin-bottom: 14px;
            "
          >
            <span class="avatar" aria-hidden="true">
              {{ (memberName(selected.member)[0] ?? '?').toUpperCase() }}
            </span>
            <div style="min-width: 0">
              <b style="font-size: 15px">{{ memberName(selected.member) }}</b>
              <div class="mono muted" style="font-size: 12.5px">
                {{ selected.member.phone }}
              </div>
            </div>
          </div>

          <div class="balance-hero" style="font-size: 32px; margin-bottom: 2px">
            {{ selected.account.balancePoints.toLocaleString('ru-RU') }}
          </div>
          <p class="muted" style="margin: 0 0 12px; font-size: 12.5px">
            баллов · счёт
            {{
              selected.account.status === 'active' ? 'активен' : 'заблокирован'
            }}
          </p>

          <dl style="margin: 0">
            <div class="inspector-row">
              <dt>Статус</dt>
              <dd>
                <span class="chip" :class="selected.member.status">
                  {{
                    selected.member.status === 'active'
                      ? 'активен'
                      : 'заблокирован'
                  }}
                </span>
              </dd>
            </div>
            <div class="inspector-row">
              <dt>С нами с</dt>
              <dd class="num">{{ fmtDate(selected.member.createdAt) }}</dd>
            </div>
            <div v-if="selected.member.cardNumber" class="inspector-row">
              <dt>Карта</dt>
              <dd class="mono num">№ {{ selected.member.cardNumber }}</dd>
            </div>
            <div v-if="selected.identities.length" class="inspector-row">
              <dt>Привязки</dt>
              <dd>
                {{
                  selected.identities
                    .map((i) =>
                      i.provider === 'telegram' ? 'Telegram' : i.provider,
                    )
                    .join(', ')
                }}
              </dd>
            </div>
          </dl>

          <button
            type="button"
            class="subtle"
            style="width: 100%; margin-top: 14px"
            @click="router.push(`/members/${selected.member.id}`)"
          >
            Открыть карточку
            <AppIcon name="chevronRight" :size="15" />
          </button>
        </template>

        <template v-else-if="selectedBusy">
          <p class="muted" style="text-align: center; padding: 24px 0">
            Загружаем данные покупателя…
          </p>
        </template>

        <template v-else>
          <div class="panel-head" style="margin-bottom: 8px">
            <h2 style="margin: 0">Инспектор</h2>
          </div>
          <div class="empty" style="padding: 28px 8px">
            <span class="empty-icon"><AppIcon name="user" :size="20" /></span>
            Выберите покупателя в таблице — здесь появятся его баланс и быстрые
            действия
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
          <input
            id="m-phone"
            v-model="newPhone"
            placeholder="+7 900 000-00-00"
            required
          />
        </div>
        <div v-if="createError" class="error-note" role="alert">
          {{ createError }}
        </div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="drawerOpen = false">
          Отмена
        </button>
        <button
          type="submit"
          form="member-form"
          :disabled="creating || !newPhone"
        >
          {{ creating ? 'Регистрируем…' : 'Зарегистрировать' }}
        </button>
      </template>
    </Drawer>
  </AppLayout>
</template>
