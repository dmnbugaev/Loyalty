<script setup lang="ts">
import { computed } from "vue";

export interface DonutSegment {
  label: string;
  value: number;
  color?: string;
}

const props = defineProps<{
  segments: DonutSegment[];
  size?: number;
}>();

/* Orange / ink / gray palette to match the ProHook theme */
const PALETTE = [
  "var(--accent)",
  "#1a1a1a",
  "#c2410c",
  "#ffc266",
  "#595959",
  "#8c8c8c",
  "#ffd9b3",
  "#b3b3b3",
];

const RADIUS = 15.9155; // circumference ≈ 100 for easy stroke math

const total = computed(() =>
  props.segments.reduce((acc, s) => acc + Math.max(0, s.value), 0),
);

const arcs = computed(() => {
  let offset = 25; // start at 12 o'clock
  return props.segments.map((segment, index) => {
    const share = total.value > 0 ? Math.max(0, segment.value) / total.value : 0;
    const arc = {
      ...segment,
      color: segment.color ?? PALETTE[index % PALETTE.length],
      dash: `${share * 100} ${100 - share * 100}`,
      offset: 100 - offset,
      percent: Math.round(share * 1000) / 10,
    };
    offset += share * 100;
    return arc;
  });
});
</script>

<template>
  <div
    style="display: flex; align-items: center; gap: 22px; flex-wrap: wrap;"
    role="img"
    :aria-label="`Диаграмма распределения: ${segments.map((s) => `${s.label} — ${s.value}`).join(', ')}`"
  >
    <svg viewBox="0 0 42 42" :style="{ width: `${size ?? 132}px`, height: `${size ?? 132}px`, minWidth: `${size ?? 132}px` }">
      <circle cx="21" cy="21" :r="RADIUS" fill="none" stroke="var(--border)" stroke-width="5.5" />
      <circle
        v-for="arc in arcs"
        :key="arc.label"
        cx="21"
        cy="21"
        :r="RADIUS"
        fill="none"
        :stroke="arc.color"
        stroke-width="5.5"
        :stroke-dasharray="arc.dash"
        :stroke-dashoffset="arc.offset"
      >
        <title>{{ arc.label }}: {{ arc.value }} ({{ arc.percent }}%)</title>
      </circle>
      <text x="21" y="20" text-anchor="middle" style="font-size: 6.5px; font-weight: 700;" fill="var(--ink)">
        {{ total.toLocaleString("ru-RU") }}
      </text>
      <text x="21" y="26" text-anchor="middle" style="font-size: 3.2px;" fill="var(--ink-soft)">
        всего
      </text>
    </svg>
    <ul style="list-style: none; margin: 0; padding: 0; display: grid; gap: 7px; min-width: 150px;">
      <li
        v-for="arc in arcs"
        :key="arc.label"
        style="display: flex; align-items: center; gap: 8px; font-size: 13px;"
      >
        <i
          :style="{ background: arc.color }"
          style="width: 10px; height: 10px; border-radius: 3px; flex: none;"
          aria-hidden="true"
        />
        <span class="grow">{{ arc.label }}</span>
        <b class="num">{{ arc.value.toLocaleString("ru-RU") }}</b>
        <span class="muted num" style="font-size: 12px; width: 44px; text-align: right;">{{ arc.percent }}%</span>
      </li>
    </ul>
  </div>
</template>
