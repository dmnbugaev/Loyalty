<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import AppIcon from './AppIcon.vue';
import { api } from '../api.js';
import { auth, logout } from '../auth.js';

const router = useRouter();

/**
 * Sidebar follows the Teyca cabinet layout (stage H): Клиенты, Аналитика,
 * Акции, Интеграция, Точки продаж. Обзор stays on top as the home screen.
 * Cashiers live in the РМК (cashier station) and see only these two items.
 */
interface NavLink {
  to: string;
  label: string;
  icon: string;
  group: string;
  roles?: string[];
}

const OFFICE_ROLES = ['super_admin', 'tenant_admin', 'manager'];
const ADMIN_ROLES = ['super_admin', 'tenant_admin'];

const links: NavLink[] = [
  { to: '/', label: 'Обзор', icon: 'dashboard', group: '' },
  {
    to: '/members',
    label: 'Покупатели',
    icon: 'users',
    group: 'Клиенты',
    roles: OFFICE_ROLES,
  },
  {
    to: '/identity-requests',
    label: 'Привязки Telegram',
    icon: 'send',
    group: 'Клиенты',
    roles: OFFICE_ROLES,
  },
  {
    to: '/analytics',
    label: 'Продажи',
    icon: 'chart',
    group: 'Аналитика',
    roles: OFFICE_ROLES,
  },
  {
    to: '/stats',
    label: 'Статистика',
    icon: 'chart',
    group: 'Аналитика',
    roles: OFFICE_ROLES,
  },
  {
    to: '/operations',
    label: 'Операции',
    icon: 'audit',
    group: 'Аналитика',
    roles: OFFICE_ROLES,
  },
  {
    to: '/audit',
    label: 'Журнал действий',
    icon: 'audit',
    group: 'Аналитика',
    roles: ADMIN_ROLES,
  },
  {
    to: '/rfm',
    label: 'RFM-анализ',
    icon: 'users',
    group: 'Сегментация',
    roles: OFFICE_ROLES,
  },
  {
    to: '/promotions',
    label: 'Акции',
    icon: 'tag',
    group: 'Акции',
    roles: OFFICE_ROLES,
  },
  {
    to: '/rules',
    label: 'Программа лояльности',
    icon: 'sliders',
    group: 'Интеграция',
    roles: OFFICE_ROLES,
  },
  {
    to: '/imports',
    label: 'Импорт и экспорт',
    icon: 'upload',
    group: 'Интеграция',
    roles: OFFICE_ROLES,
  },
  {
    to: '/integrations',
    label: 'МойСклад',
    icon: 'plug',
    group: 'Интеграция',
    roles: ADMIN_ROLES,
  },
  {
    to: '/stores',
    label: 'Магазины',
    icon: 'pin',
    group: 'Точки продаж',
    roles: OFFICE_ROLES,
  },
  {
    to: '/employees',
    label: 'Сотрудники',
    icon: 'briefcase',
    group: 'Точки продаж',
    roles: OFFICE_ROLES,
  },
  { to: '/rmk', label: 'РМК кассира', icon: 'ops', group: 'Точки продаж' },
];

const visibleLinks = computed(() =>
  links.filter(
    (link) =>
      !link.roles || (auth.user ? link.roles.includes(auth.user.role) : false),
  ),
);

const groups = computed(() => [
  ...new Set(visibleLinks.value.map((link) => link.group)),
]);

const roleLabel: Record<string, string> = {
  super_admin: 'Суперадминистратор',
  tenant_admin: 'Администратор сети',
  manager: 'Менеджер',
  cashier: 'Кассир',
};

/* --- sidebar state --- */

const COLLAPSE_KEY = 'loyalty_sidebar_collapsed';
const collapsed = ref(localStorage.getItem(COLLAPSE_KEY) === '1');
const mobileOpen = ref(false);

function toggleCollapse(): void {
  collapsed.value = !collapsed.value;
  localStorage.setItem(COLLAPSE_KEY, collapsed.value ? '1' : '0');
}

/* --- global member search --- */

interface MemberHit {
  id: string;
  phone: string;
  lastName: string | null;
  firstName: string | null;
}

const searchQuery = ref('');
const searchResults = ref<MemberHit[]>([]);
const searchActive = ref(false);
let searchTimer: ReturnType<typeof setTimeout> | undefined;

function runSearch(): void {
  const query = searchQuery.value.trim();
  if (query.length < 2) {
    searchResults.value = [];
    return;
  }
  const params = new URLSearchParams();
  if (/^[\d+()\-\s]+$/.test(query)) params.set('phone', query);
  else params.set('name', query);
  void api
    .get<{ items: MemberHit[] }>(`/v1/members/search?${params.toString()}`)
    .then((result) => {
      searchResults.value = result.items.slice(0, 7);
      searchActive.value = true;
    })
    .catch(() => {
      searchResults.value = [];
    });
}

function onSearchInput(): void {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 250);
}

function openMember(hit: MemberHit): void {
  searchActive.value = false;
  searchQuery.value = '';
  searchResults.value = [];
  void router.push(`/members/${hit.id}`);
}

function memberName(hit: MemberHit): string {
  return [hit.lastName, hit.firstName].filter(Boolean).join(' ') || 'Без имени';
}

/* --- notifications: pending Telegram pairing requests --- */

const pendingCount = ref(0);

onMounted(() => {
  void api
    .get<unknown[]>('/v1/identity-requests?status=pending')
    .then((items) => {
      pendingCount.value = items.length;
    })
    .catch(() => {
      pendingCount.value = 0;
    });
});

/* --- popovers --- */

const notifOpen = ref(false);
const userOpen = ref(false);

function closePopovers(): void {
  notifOpen.value = false;
  userOpen.value = false;
  searchActive.value = false;
}

function onDocClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  if (!target.closest('.topbar-right')) {
    notifOpen.value = false;
    userOpen.value = false;
  }
  if (!target.closest('.searchbox')) searchActive.value = false;
}

function onDocKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') closePopovers();
}

onMounted(() => document.addEventListener('click', onDocClick));
onMounted(() => document.addEventListener('keydown', onDocKey));
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('keydown', onDocKey);
  clearTimeout(searchTimer);
});

const initials = computed(() => {
  const name = auth.user?.fullName ?? '';
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('') || '?'
  );
});

function exit(): void {
  logout();
  void router.push('/login');
}
</script>

<template>
  <a class="skip-link" href="#main-content">Перейти к содержимому</a>
  <div class="shell" :class="{ collapsed }">
    <aside class="side" :class="{ open: mobileOpen }">
      <div class="side-brand">
        <span class="brand-mark" aria-hidden="true">Л</span>
        <span class="brand-text">
          <b>Ло́я</b>
          <span>ProHook · Бункер</span>
        </span>
      </div>

      <nav class="side-nav" aria-label="Разделы">
        <div v-for="group in groups" :key="group || 'root'" class="nav-group">
          <div v-if="group" class="nav-caption">{{ group }}</div>
          <router-link
            v-for="link in visibleLinks.filter((l) => l.group === group)"
            :key="link.to"
            :to="link.to"
            class="nav-link"
            :title="link.label"
            @click="mobileOpen = false"
          >
            <AppIcon :name="link.icon" :size="18" />
            <span class="nav-label">{{ link.label }}</span>
          </router-link>
        </div>
      </nav>

      <div class="side-foot">
        <button type="button" class="side-toggle" @click="toggleCollapse">
          <AppIcon name="panelLeft" :size="17" />
          <span>Свернуть меню</span>
        </button>
      </div>
    </aside>

    <div v-if="mobileOpen" class="side-backdrop" @click="mobileOpen = false" />

    <div class="main">
      <header class="topbar">
        <button
          type="button"
          class="burger"
          aria-label="Открыть меню"
          @click="mobileOpen = true"
        >
          <AppIcon name="menu" :size="19" />
        </button>

        <div class="searchbox">
          <AppIcon name="search" :size="16" />
          <input
            v-model="searchQuery"
            type="text"
            placeholder="Поиск покупателя: телефон или имя…"
            aria-label="Поиск покупателя"
            @input="onSearchInput"
            @focus="searchResults.length && (searchActive = true)"
            @keydown.enter="searchResults[0] && openMember(searchResults[0])"
            @keydown.esc="searchActive = false"
          />
          <div
            v-if="searchActive && searchQuery.trim().length >= 2"
            class="search-pop"
          >
            <button
              v-for="hit in searchResults"
              :key="hit.id"
              type="button"
              class="pop-item"
              @click="openMember(hit)"
            >
              <AppIcon name="user" :size="16" />
              <span class="who">
                {{ memberName(hit) }}
                <small class="mono">{{ hit.phone }}</small>
              </span>
              <AppIcon name="chevronRight" :size="14" />
            </button>
            <div v-if="!searchResults.length" class="pop-empty">
              Ничего не найдено
            </div>
          </div>
        </div>

        <div class="topbar-right">
          <router-link to="/rmk" target="_blank" class="btn ghost topbar-rmk">
            <AppIcon name="ops" :size="17" />
            <span>Открыть РМК</span>
          </router-link>

          <div class="topbar-action-wrap">
            <button
              type="button"
              class="icon-btn header-action"
              :class="{ active: notifOpen }"
              :aria-label="`Уведомления${pendingCount ? `, ${pendingCount} заявок` : ''}`"
              aria-controls="notifications-popover"
              :aria-expanded="notifOpen"
              @click="
                notifOpen = !notifOpen;
                userOpen = false;
              "
            >
              <AppIcon name="bell" :size="20" />
              <span v-if="pendingCount" class="badge">{{
                pendingCount > 99 ? '99+' : pendingCount
              }}</span>
            </button>
            <Transition name="popover">
              <div
                v-if="notifOpen"
                id="notifications-popover"
                class="notif-pop"
              >
                <header>Уведомления</header>
                <router-link
                  v-if="pendingCount"
                  class="notif-item"
                  to="/identity-requests"
                  @click="notifOpen = false"
                >
                  <i aria-hidden="true" />
                  <span>
                    <b>{{ pendingCount }}</b>
                    {{
                      pendingCount === 1
                        ? 'заявка'
                        : pendingCount < 5
                          ? 'заявки'
                          : 'заявок'
                    }}
                    на привязку Telegram
                    {{ pendingCount === 1 ? 'ждёт' : 'ждут' }} решения
                  </span>
                </router-link>
                <div v-else class="notif-empty">
                  Новых заявок нет — всё обработано
                </div>
              </div>
            </Transition>
          </div>

          <div v-if="auth.user" class="topbar-action-wrap">
            <button
              type="button"
              class="user-chip"
              :class="{ active: userOpen }"
              aria-controls="account-popover"
              :aria-expanded="userOpen"
              @click="
                userOpen = !userOpen;
                notifOpen = false;
              "
            >
              <span class="avatar" aria-hidden="true">{{ initials }}</span>
              <span class="who">
                <b>{{ auth.user.fullName }}</b>
                <small>{{ roleLabel[auth.user.role] ?? auth.user.role }}</small>
              </span>
              <AppIcon name="chevronDown" :size="15" />
            </button>
            <Transition name="popover">
              <div v-if="userOpen" id="account-popover" class="user-pop">
                <div class="pop-head">
                  <span class="avatar account-avatar" aria-hidden="true">{{
                    initials
                  }}</span>
                  <span>
                    <b>{{ auth.user.fullName }}</b>
                    <small>{{
                      roleLabel[auth.user.role] ?? auth.user.role
                    }}</small>
                  </span>
                </div>
                <button type="button" class="pop-link danger" @click="exit">
                  <AppIcon name="logout" :size="17" />
                  Выйти из аккаунта
                </button>
              </div>
            </Transition>
          </div>
        </div>
      </header>

      <main id="main-content" class="content" tabindex="-1">
        <slot />
      </main>
    </div>
  </div>
</template>
