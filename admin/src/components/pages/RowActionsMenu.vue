<script setup lang="ts">
import {
  nextTick,
  onBeforeUnmount,
  ref,
  shallowRef,
  useId,
  useTemplateRef,
  watch,
} from 'vue';

export interface RowActionItem {
  key: string;
  label: string;
  disabled?: boolean;
}

withDefaults(defineProps<{ items: RowActionItem[]; label?: string }>(), {
  label: 'Действия',
});

const emit = defineEmits<{ select: [key: string] }>();
const open = shallowRef(false);
const trigger = useTemplateRef<HTMLButtonElement>('trigger');
const menu = useTemplateRef<HTMLElement>('menu');
const menuId = useId();
const menuStyle = ref({ top: '0px', left: '0px', width: '216px' });

function menuButtons(): HTMLButtonElement[] {
  return Array.from(
    menu.value?.querySelectorAll<HTMLButtonElement>(
      "[role='menuitem']:not([disabled])",
    ) ?? [],
  );
}

function close(): void {
  open.value = false;
}

function closeAndFocus(): void {
  close();
  trigger.value?.focus();
}

async function openMenu(focus: 'first' | 'last' | null = null): Promise<void> {
  const rect = trigger.value?.getBoundingClientRect();
  if (rect) {
    const width = 216;
    const left = Math.max(
      8,
      Math.min(rect.right - width, window.innerWidth - width - 8),
    );
    const spaceBelow = window.innerHeight - rect.bottom;
    const top =
      spaceBelow >= 220 || spaceBelow >= rect.top
        ? rect.bottom + 6
        : Math.max(8, rect.top - 6 - 220);
    menuStyle.value = {
      top: `${top}px`,
      left: `${left}px`,
      width: `${width}px`,
    };
  }
  open.value = true;
  if (focus) {
    await nextTick();
    const buttons = menuButtons();
    (focus === 'first' ? buttons[0] : buttons[buttons.length - 1])?.focus();
  }
}

function toggle(event: MouseEvent): void {
  if (open.value) close();
  else void openMenu(event.detail === 0 ? 'first' : null);
}

function choose(item: RowActionItem): void {
  if (item.disabled) return;
  closeAndFocus();
  emit('select', item.key);
}

function onMenuKey(event: KeyboardEvent): void {
  const buttons = menuButtons();
  const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === 'Tab') {
    close();
    trigger.value?.focus();
    return;
  }
  if (
    !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) ||
    !buttons.length
  )
    return;
  event.preventDefault();
  event.stopPropagation();
  const index =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? buttons.length - 1
        : (current + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) %
          buttons.length;
  buttons[index]?.focus();
}

function onDocClick(event: MouseEvent): void {
  if (!(event.target instanceof Node)) return;
  if (
    !trigger.value?.contains(event.target) &&
    !menu.value?.contains(event.target)
  )
    close();
}

function onDocFocus(event: FocusEvent): void {
  if (!(event.target instanceof Node)) return;
  if (
    !trigger.value?.contains(event.target) &&
    !menu.value?.contains(event.target)
  )
    close();
}

function onDocKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeAndFocus();
  }
}

watch(open, (value) => {
  if (value) {
    document.addEventListener('click', onDocClick, true);
    document.addEventListener('focusin', onDocFocus);
    document.addEventListener('keydown', onDocKey);
    window.addEventListener('resize', close);
    window.addEventListener('scroll', close, true);
  } else {
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('focusin', onDocFocus);
    document.removeEventListener('keydown', onDocKey);
    window.removeEventListener('resize', close);
    window.removeEventListener('scroll', close, true);
  }
});

onBeforeUnmount(() => {
  document.removeEventListener('click', onDocClick, true);
  document.removeEventListener('focusin', onDocFocus);
  document.removeEventListener('keydown', onDocKey);
  window.removeEventListener('resize', close);
  window.removeEventListener('scroll', close, true);
});
</script>

<template>
  <button
    ref="trigger"
    type="button"
    class="row-menu-btn"
    :aria-expanded="open"
    aria-haspopup="menu"
    :aria-controls="menuId"
    :aria-label="label"
    :title="label"
    @click.stop="toggle"
    @keydown.down.prevent="openMenu('first')"
    @keydown.up.prevent="openMenu('last')"
  >
    <span class="dots" aria-hidden="true"><i /><i /><i /></span>
  </button>
  <Teleport to="body">
    <div
      v-if="open"
      :id="menuId"
      ref="menu"
      class="row-menu-pop"
      :style="menuStyle"
      role="menu"
      :aria-label="label"
      @keydown="onMenuKey"
    >
      <button
        v-for="item in items"
        :key="item.key"
        type="button"
        role="menuitem"
        tabindex="-1"
        class="row-menu-item"
        :disabled="item.disabled"
        @click="choose(item)"
      >
        {{ item.label }}
      </button>
    </div>
  </Teleport>
</template>

<style scoped>
.row-menu-btn {
  width: 36px;
  height: 36px;
  min-height: 0;
  padding: 0;
  display: inline-grid;
  place-items: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--surface);
  color: var(--ink-soft);
}
.row-menu-btn:hover {
  background: var(--accent-soft);
  color: var(--ink);
  box-shadow: none;
  transform: none;
}
.row-menu-btn[aria-expanded='true'] {
  background: var(--accent-soft);
  color: var(--ink);
}
.dots {
  display: inline-flex;
  gap: 3px;
  align-items: center;
}
.dots i {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: currentColor;
}
.row-menu-pop {
  position: fixed;
  z-index: 120;
  display: grid;
  gap: 2px;
  padding: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-pop);
  animation: row-menu-in 0.14s ease;
}
@keyframes row-menu-in {
  from {
    opacity: 0;
    transform: translateY(-3px);
  }
}
.row-menu-item {
  display: flex;
  align-items: center;
  width: 100%;
  min-height: 36px;
  padding: 6px 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--ink);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  text-align: left;
  white-space: nowrap;
}
.row-menu-item:hover {
  background: var(--accent-soft);
  box-shadow: none;
  transform: none;
}
.row-menu-item:disabled {
  opacity: 0.5;
}
@media (pointer: coarse) {
  .row-menu-btn,
  .row-menu-item {
    min-height: 44px;
  }
}
</style>
