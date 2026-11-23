<script setup lang="ts">
import { onBeforeUnmount, watch } from "vue";
import AppIcon from "../AppIcon.vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    subtitle?: string;
  }>(),
  { subtitle: "" },
);

const emit = defineEmits<{ close: [] }>();

function onKeydown(event: KeyboardEvent): void {
  if (event.key === "Escape") emit("close");
}

watch(
  () => props.open,
  (open) => {
    document.removeEventListener("keydown", onKeydown);
    if (open) {
      document.addEventListener("keydown", onKeydown);
      document.body.style.overflow = "hidden";
    } else {
      document.body.style.overflow = "";
    }
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown);
  document.body.style.overflow = "";
});
</script>

<template>
  <Teleport to="body">
    <div v-if="open">
      <div class="drawer-backdrop" @click="emit('close')" />
      <aside class="drawer" role="dialog" aria-modal="true" :aria-label="title">
        <header class="drawer-head">
          <div>
            <h2>{{ title }}</h2>
            <p v-if="subtitle">{{ subtitle }}</p>
          </div>
          <button type="button" class="icon-btn" aria-label="Закрыть" @click="emit('close')">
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
