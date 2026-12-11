<script setup lang="ts">
import { computed } from 'vue';
import AppIcon from '../AppIcon.vue';
import type { Card, Progress } from '../../pages/rmk/types.js';
import { clientName } from '../../pages/rmk/types.js';

/**
 * Shared buyer block of the РМК desktop: either the lookup row (phone, card
 * number, QR) or the selected buyer card with balance / cashback / tier.
 * Used by both the «Продажа» and «Возврат» modes.
 */
const props = defineProps<{
  client: Card | null;
  progress: Progress | null;
  busy: boolean;
  error: string;
  query: string;
  context: 'sale' | 'refund';
}>();
const emit = defineEmits<{
  'update:query': [value: string];
  search: [];
  scan: [];
  reset: [];
}>();

const title = computed(() =>
  props.context === 'refund'
    ? 'Найдите покупателя для возврата'
    : 'Найдите покупателя',
);
const hint = computed(() =>
  props.context === 'refund'
    ? 'телефон или номер карты — затем выберите чек'
    : 'телефон, номер карты или QR-код с экрана покупателя',
);
const name = computed(() => clientName(props.client));
const initial = computed(() => (name.value[0] ?? '?').toUpperCase());

function onInput(event: Event): void {
  emit('update:query', (event.target as HTMLInputElement).value);
}
</script>

<template>
  <section class="panel buyer" aria-label="Покупатель">
    <template v-if="!client">
      <div class="buyer-titles">
        <h2>{{ title }}</h2>
        <p>{{ hint }}</p>
      </div>
      <div class="buyer-row">
        <label class="sr-only" for="buyer-query"
          >Телефон, номер карты или QR-ссылка покупателя</label
        >
        <input
          id="buyer-query"
          :value="query"
          placeholder="Телефон, № карты или QR-ссылка"
          autocomplete="off"
          autofocus
          @input="onInput"
          @keydown.enter="emit('search')"
        />
        <button
          type="button"
          class="buyer-find"
          :disabled="busy"
          @click="emit('search')"
        >
          <AppIcon name="search" :size="17" />
          {{ busy ? 'Ищем…' : 'Найти' }}
        </button>
        <button
          type="button"
          class="buyer-scan"
          :disabled="busy"
          @click="emit('scan')"
        >
          <AppIcon name="qr" :size="17" />
          Сканировать карту
        </button>
      </div>
      <div v-if="error" class="error-note buyer-error" role="alert">
        {{ error }}
      </div>
    </template>

    <template v-else>
      <div class="buyer-card">
        <span class="buyer-avatar" aria-hidden="true">{{ initial }}</span>
        <div class="buyer-who">
          <b>{{ name }}</b>
          <span class="mono">{{ client.member.phone }}</span>
        </div>
        <dl class="buyer-stats">
          <div class="buyer-stat">
            <dt>Бонусы</dt>
            <dd class="num">
              {{ client.account.balancePoints.toLocaleString('ru-RU') }}
            </dd>
          </div>
          <div class="buyer-stat">
            <dt>Кешбэк</dt>
            <dd class="num">{{ progress?.cashback?.percent ?? '—' }}%</dd>
          </div>
          <div class="buyer-stat">
            <dt>Статус</dt>
            <dd>{{ progress?.tier?.name ?? '—' }}</dd>
          </div>
        </dl>
        <button type="button" class="buyer-change" @click="emit('reset')">
          <AppIcon name="refresh" :size="15" />
          Сменить покупателя
        </button>
      </div>
    </template>
  </section>
</template>

<style scoped>
.buyer {
  padding: 16px 18px;
}

.buyer-titles {
  margin-bottom: 12px;
}
.buyer-titles h2 {
  font-size: 16px;
}
.buyer-titles p {
  margin: 2px 0 0;
  color: var(--ink-soft);
  font-size: 13px;
}

.buyer-row {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
.buyer-row input {
  flex: 1 1 240px;
  font: inherit;
  font-size: 16px;
  min-height: 44px;
  padding: 10px 14px;
  border: 1px solid var(--separator);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink);
}
.buyer-row input:focus {
  outline: 2px solid var(--ink);
  outline-offset: 2px;
}
.buyer-row input::placeholder {
  color: var(--ink-faint);
}

.buyer-find,
.buyer-scan {
  min-height: 44px;
}
.buyer-find {
  border-color: var(--separator);
  background: var(--ink);
  color: #fff;
}
.buyer-find:hover {
  background: var(--ink);
  color: #fff;
  box-shadow: var(--shadow-offset);
}
.buyer-scan {
  border-color: var(--separator);
  background: var(--surface-subtle);
  color: var(--ink);
}
.buyer-scan:hover {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}

.buyer-error {
  margin: 12px 0 0;
}

.buyer-card {
  display: flex;
  align-items: center;
  gap: 14px;
  flex-wrap: wrap;
}

.buyer-avatar {
  flex: 0 0 auto;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--ink);
  color: #fff;
  font-size: 16px;
  font-weight: 700;
}

.buyer-who {
  min-width: 0;
  line-height: 1.25;
}
.buyer-who b {
  display: block;
  font-size: 15.5px;
}
.buyer-who span {
  font-size: 12.5px;
  color: var(--ink-soft);
}

.buyer-stats {
  display: flex;
  gap: 26px;
  margin: 0 0 0 auto;
  padding: 0;
  flex-wrap: wrap;
}
.buyer-stat dt {
  font-size: 11.5px;
  color: var(--ink-faint);
}
.buyer-stat dd {
  margin: 0;
  font-size: 17px;
  font-weight: 600;
}

.buyer-change {
  min-height: 44px;
  border-color: var(--separator);
  background: var(--surface-subtle);
  color: var(--ink);
}
.buyer-change:hover {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}

@media (max-width: 720px) {
  .buyer-stats {
    margin-left: 0;
    gap: 18px;
  }
  .buyer-scan {
    flex: 1 1 100%;
  }
}
</style>
