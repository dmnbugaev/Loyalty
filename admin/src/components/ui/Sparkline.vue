<script setup lang="ts">
import { computed } from "vue";

/** Compact SVG sparkline with a soft area fill. Values are plotted as-is. */
const props = withDefaults(
  defineProps<{
    values: number[];
    width?: number;
    height?: number;
  }>(),
  { width: 120, height: 36 },
);

const pad = 3;

const points = computed(() => {
  const values = props.values;
  if (values.length < 2) return null;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const stepX = (props.width - pad * 2) / (values.length - 1);
  return values.map((value, index) => {
    const x = pad + index * stepX;
    const y = pad + (1 - (value - min) / span) * (props.height - pad * 2);
    return { x, y };
  });
});

const line = computed(() =>
  points.value ? points.value.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ") : "",
);

const area = computed(() =>
  points.value
    ? `${line.value} L${(props.width - pad).toFixed(1)} ${props.height - pad} L${pad} ${props.height - pad} Z`
    : "",
);

const last = computed(() => (points.value ? points.value[points.value.length - 1] : null));

const gradientId = `spark-${Math.random().toString(36).slice(2, 9)}`;
</script>

<template>
  <svg
    v-if="points"
    :width="width"
    :height="height"
    :viewBox="`0 0 ${width} ${height}`"
    fill="none"
    aria-hidden="true"
    class="spark-svg"
  >
    <defs>
      <linearGradient :id="gradientId" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="currentColor" stop-opacity="0.22" />
        <stop offset="100%" stop-color="currentColor" stop-opacity="0" />
      </linearGradient>
    </defs>
    <path :d="area" :fill="`url(#${gradientId})`" />
    <path :d="line" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    <circle v-if="last" :cx="last.x" :cy="last.y" r="2.4" fill="currentColor" />
  </svg>
</template>
