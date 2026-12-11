<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import AppIcon from '../AppIcon.vue';
import type { Store } from '../../pages/rmk/types.js';

/**
 * Store picker for the РМК header: a soft button with a location icon and
 * a popup listbox (replaces the rough native <select>). Keyboard: Enter /
 * Space / arrows open the list, arrows move, Enter chooses, Escape closes.
 */
const props = defineProps<{ stores: Store[]; modelValue: string }>();
const emit = defineEmits<{ 'update:modelValue': [id: string] }>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);
const list = ref<HTMLElement | null>(null);
const activeIndex = ref(0);

const current = computed(
  () => props.stores.find((store) => store.id === props.modelValue) ?? null,
);
const buttonLabel = computed(() =>
  current.value
    ? `Магазин: ${current.value.city}, ${current.value.name}`
    : 'Выберите магазин',
);

async function toggle(): Promise<void> {
  if (open.value) {
    close(true);
    return;
  }
  open.value = true;
  activeIndex.value = Math.max(
    0,
    props.stores.findIndex((store) => store.id === props.modelValue),
  );
  await nextTick();
  focusOption(activeIndex.value);
}

function close(restoreFocus = false): void {
  open.value = false;
  if (restoreFocus) trigger.value?.focus();
}

function choose(store: Store): void {
  emit('update:modelValue', store.id);
  close(true);
}

function focusOption(index: number): void {
  const options = list.value?.querySelectorAll<HTMLElement>('[role="option"]');
  options?.[index]?.focus();
}

function onTriggerKeydown(event: KeyboardEvent): void {
  if (open.value) return;
  if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
    event.preventDefault();
    void toggle();
  }
}

function onListKeydown(event: KeyboardEvent): void {
  const last = props.stores.length - 1;
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = Math.min(last, activeIndex.value + 1);
    focusOption(activeIndex.value);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = Math.max(0, activeIndex.value - 1);
    focusOption(activeIndex.value);
  } else if (event.key === 'Home') {
    event.preventDefault();
    activeIndex.value = 0;
    focusOption(0);
  } else if (event.key === 'End') {
    event.preventDefault();
    activeIndex.value = last;
    focusOption(last);
  } else if (event.key === 'Tab') {
    close();
  }
}

function onDocClick(event: MouseEvent): void {
  if (open.value && root.value && !root.value.contains(event.target as Node))
    close();
}

function onDocKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && open.value) {
    event.preventDefault();
    close(true);
  }
}

onMounted(() => {
  document.addEventListener('click', onDocClick);
  document.addEventListener('keydown', onDocKey);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('keydown', onDocKey);
});
</script>

<template>
  <div ref="root" class="store-picker">
    <button
      ref="trigger"
      type="button"
      class="store-btn"
      aria-haspopup="listbox"
      :aria-expanded="open"
      :aria-label="buttonLabel"
      @click="toggle"
      @keydown="onTriggerKeydown"
    >
      <span class="store-ic" aria-hidden="true"
        ><AppIcon name="pin" :size="17"
      /></span>
      <span class="store-text">
        <b>{{ current?.name ?? 'Выберите магазин' }}</b>
        <small>{{ current ? current.city : 'точка продаж не выбрана' }}</small>
      </span>
      <AppIcon name="chevronDown" :size="15" class="store-chev" />
    </button>

    <div
      v-if="open"
      ref="list"
      class="store-pop"
      role="listbox"
      aria-label="Магазины сети"
      @keydown="onListKeydown"
    >
      <button
        v-for="store in stores"
        :key="store.id"
        type="button"
        role="option"
        tabindex="-1"
        class="store-opt"
        :class="{ on: store.id === modelValue }"
        :aria-selected="store.id === modelValue"
        @click="choose(store)"
      >
        <span class="opt-text">
          <b>{{ store.name }}</b>
          <small>{{ store.city }}</small>
        </span>
        <AppIcon v-if="store.id === modelValue" name="check" :size="16" />
      </button>
      <div v-if="!stores.length" class="store-empty">
        Нет активных магазинов
      </div>
    </div>
  </div>
</template>

<style scoped>
.store-picker {
  position: relative;
}

.store-btn {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 5px 14px 5px 6px;
  border: 1px solid var(--separator);
  border-radius: var(--radius-md);
  background: var(--surface-subtle);
  color: var(--ink);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
  box-shadow: none;
  max-width: 320px;
}
.store-btn:hover {
  background: var(--accent-soft);
  border-color: var(--separator);
  box-shadow: none;
  transform: none;
}

.store-ic {
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  border-radius: var(--radius-sm);
  display: grid;
  place-items: center;
  background: var(--accent-soft);
  color: var(--accent-ink);
  transition: background 0.15s;
}
.store-btn:hover .store-ic {
  background: var(--accent);
  color: var(--ink);
}

.store-text {
  min-width: 0;
  line-height: 1.2;
}
.store-text b {
  display: block;
  font-size: 13.5px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.store-text small {
  display: block;
  font-size: 11.5px;
  color: var(--ink-faint);
}

.store-chev {
  flex: 0 0 auto;
  color: var(--ink-faint);
  transition: transform 0.15s;
}
.store-btn[aria-expanded='true'] .store-chev {
  transform: rotate(180deg);
}

.store-pop {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  z-index: 60;
  min-width: 260px;
  width: max-content;
  max-width: min(360px, 90vw);
  background: var(--surface);
  border: 1px solid var(--separator);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-pop);
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.store-opt {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 44px;
  padding: 10px 12px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  font: inherit;
  font-weight: 500;
  text-align: left;
  cursor: pointer;
  color: var(--ink);
  box-shadow: none;
}
.store-opt:hover,
.store-opt:focus-visible {
  background: var(--accent-soft);
  box-shadow: none;
  transform: none;
}
.store-opt.on {
  background: var(--accent-soft);
}
.store-opt.on svg {
  color: var(--accent-ink);
}
.opt-text {
  flex: 1;
  min-width: 0;
  line-height: 1.25;
}
.opt-text b {
  display: block;
  font-size: 13.5px;
  font-weight: 600;
}
.opt-text small {
  color: var(--ink-faint);
  font-size: 12px;
}

.store-empty {
  padding: 12px;
  color: var(--ink-soft);
  font-size: 13px;
}

@media (max-width: 639px) {
  .store-btn {
    max-width: 220px;
  }
  .store-text small {
    display: none;
  }
}
</style>
