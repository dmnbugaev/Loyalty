<script setup lang="ts">
import { nextTick, onBeforeUnmount, useTemplateRef, watch } from 'vue';
import AppIcon from '../AppIcon.vue';

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    subtitle?: string;
  }>(),
  { subtitle: '' },
);

const emit = defineEmits<{ close: [] }>();
const dialog = useTemplateRef<HTMLElement>('dialog');
let returnFocus: HTMLElement | null = null;
let previousOverflow = '';

function focusableElements(): HTMLElement[] {
  if (!dialog.value) return [];
  return Array.from(
    dialog.value.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((element) => !element.hasAttribute('hidden'));
}

function onKeydown(event: KeyboardEvent): void {
  if (!props.open) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    emit('close');
    return;
  }
  if (event.key !== 'Tab') return;
  const elements = focusableElements();
  if (!elements.length) {
    event.preventDefault();
    dialog.value?.focus();
    return;
  }
  const first = elements[0];
  const last = elements[elements.length - 1];
  if (
    event.shiftKey &&
    (document.activeElement === first ||
      document.activeElement === dialog.value)
  ) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function setBackgroundInert(inert: boolean): void {
  const app = document.getElementById('app');
  if (inert) app?.setAttribute('inert', '');
  else app?.removeAttribute('inert');
}

async function restore(): Promise<void> {
  document.removeEventListener('keydown', onKeydown);
  document.body.style.overflow = previousOverflow;
  setBackgroundInert(false);
  await nextTick();
  returnFocus?.focus();
  returnFocus = null;
}

watch(
  () => props.open,
  async (open) => {
    if (!open) {
      await restore();
      return;
    }
    returnFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    setBackgroundInert(true);
    document.addEventListener('keydown', onKeydown);
    await nextTick();
    const preferred = dialog.value?.querySelector<HTMLElement>(
      'input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled])',
    );
    (preferred ?? focusableElements()[0] ?? dialog.value)?.focus();
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  void restore();
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open">
      <div class="drawer-backdrop" @click="emit('close')" />
      <aside
        ref="dialog"
        class="drawer"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        tabindex="-1"
      >
        <header class="drawer-head">
          <div>
            <h2>{{ title }}</h2>
            <p v-if="subtitle">{{ subtitle }}</p>
          </div>
          <button
            type="button"
            class="icon-btn"
            aria-label="Закрыть"
            @click="emit('close')"
          >
            <AppIcon name="x" :size="18" />
          </button>
        </header>
        <div class="drawer-body">
          <slot />
        </div>
        <footer v-if="$slots.foot" class="drawer-foot">
          <slot name="foot" />
        </footer>
      </aside>
    </div>
  </Teleport>
</template>
