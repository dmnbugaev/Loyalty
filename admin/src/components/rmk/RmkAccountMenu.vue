<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import AppIcon from '../AppIcon.vue';

/**
 * Account chip for the РМК header: ФИО + роль in one soft button, the popup
 * repeats the identity and holds the sign-out action. Implemented as a plain
 * disclosure (aria-expanded + aria-controls, no menu semantics): the popup
 * follows the trigger in DOM order, so Tab reaches the sign-out button
 * naturally. Escape closes and returns focus to the trigger; outside click
 * and focus leaving the component close it without stealing focus.
 */
const props = defineProps<{ name: string; role: string }>();
const emit = defineEmits<{ logout: [] }>();

const open = ref(false);
const root = ref<HTMLElement | null>(null);
const trigger = ref<HTMLButtonElement | null>(null);

const initials = computed(
  () =>
    props.name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('') || '?',
);

function toggle(): void {
  open.value = !open.value;
}

function close(restoreFocus = false): void {
  open.value = false;
  if (restoreFocus) trigger.value?.focus();
}

function onLogout(): void {
  close();
  emit('logout');
}

function onDocClick(event: MouseEvent): void {
  if (open.value && root.value && !root.value.contains(event.target as Node))
    close();
}

function onDocFocusIn(event: FocusEvent): void {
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
  document.addEventListener('focusin', onDocFocusIn);
  document.addEventListener('keydown', onDocKey);
});
onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick);
  document.removeEventListener('focusin', onDocFocusIn);
  document.removeEventListener('keydown', onDocKey);
});
</script>

<template>
  <div ref="root" class="account">
    <button
      ref="trigger"
      type="button"
      class="account-btn"
      :aria-expanded="open"
      aria-controls="rmk-account-pop"
      :aria-label="`Аккаунт: ${name}, ${role}`"
      @click="toggle"
    >
      <span class="account-avatar" aria-hidden="true">{{ initials }}</span>
      <span class="account-who">
        <b>{{ name }}</b>
        <small>{{ role }}</small>
      </span>
      <AppIcon name="chevronDown" :size="15" class="account-chev" />
    </button>

    <div v-if="open" id="rmk-account-pop" class="account-pop">
      <div class="account-head">
        <b>{{ name }}</b>
        <small>{{ role }}</small>
      </div>
      <button type="button" class="account-item danger" @click="onLogout">
        <AppIcon name="logout" :size="16" />
        Выйти из РМК
      </button>
    </div>
  </div>
</template>

<style scoped>
.account {
  position: relative;
}

.account-btn {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 44px;
  padding: 5px 12px 5px 6px;
  border: 1px solid var(--separator);
  border-radius: var(--radius-md);
  background: var(--surface-subtle);
  color: var(--ink);
  font: inherit;
  cursor: pointer;
  box-shadow: none;
}
.account-btn:hover {
  background: var(--accent-soft);
  border-color: var(--separator);
  box-shadow: none;
  transform: none;
}

.account-avatar {
  flex: 0 0 auto;
  width: 34px;
  height: 34px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: var(--ink);
  color: #fff;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.account-who {
  min-width: 0;
  text-align: left;
  line-height: 1.2;
}
.account-who b {
  display: block;
  font-size: 13px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 180px;
}
.account-who small {
  display: block;
  color: var(--ink-faint);
  font-size: 11.5px;
}

.account-chev {
  flex: 0 0 auto;
  color: var(--ink-faint);
  transition: transform 0.15s;
}
.account-btn[aria-expanded='true'] .account-chev {
  transform: rotate(180deg);
}

.account-pop {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  min-width: 240px;
  background: var(--surface);
  border: 1px solid var(--separator);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-pop);
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.account-head {
  padding: 10px 12px;
  border-bottom: 1px solid var(--separator);
  margin-bottom: 4px;
  line-height: 1.3;
}
.account-head b {
  display: block;
  font-size: 14px;
}
.account-head small {
  color: var(--ink-soft);
  font-size: 12px;
}

.account-item {
  display: flex;
  align-items: center;
  gap: 9px;
  width: 100%;
  min-height: 44px;
  padding: 10px 12px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  font: inherit;
  font-weight: 500;
  font-size: 13.5px;
  color: var(--ink);
  text-align: left;
  cursor: pointer;
  box-shadow: none;
}
.account-item:hover {
  background: var(--accent-soft);
  box-shadow: none;
  transform: none;
}
.account-item.danger {
  color: var(--danger);
}
.account-item.danger:hover {
  background: var(--danger-soft);
}

@media (max-width: 639px) {
  .account-who {
    display: none;
  }
}
</style>
