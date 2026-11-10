<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";

interface Rule {
  id: string;
  name: string;
  ruleType: string;
  parameters: Record<string, unknown>;
  status: string;
  priority: number;
  version: number;
}

const rules = ref<Rule[]>([]);
const error = ref("");
const actionError = ref("");

const name = ref("");
const ruleType = ref("accrual_percent");
const percent = ref("5");
const rounding = ref("floor");
const capPercent = ref("50");
const busy = ref(false);

const typeLabel: Record<string, string> = {
  accrual_percent: "процент начисления",
  redemption_cap: "лимит списания",
};

async function load(): Promise<void> {
  try {
    rules.value = await api.get<Rule[]>("/v1/loyalty-rules");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);

async function createRule(): Promise<void> {
  actionError.value = "";
  busy.value = true;
  try {
    const parameters =
      ruleType.value === "accrual_percent"
        ? { percent: Number(percent.value), rounding: rounding.value }
        : { maxPercentOfPurchase: Number(capPercent.value) };
    const created = await api.post<Rule>("/v1/loyalty-rules", {
      name: name.value,
      ruleType: ruleType.value,
      parameters,
    });
    await api.patch(`/v1/loyalty-rules/${created.id}/status`, { status: "active" });
    name.value = "";
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка создания";
  } finally {
    busy.value = false;
  }
}

async function toggle(rule: Rule): Promise<void> {
  actionError.value = "";
  try {
    await api.patch(`/v1/loyalty-rules/${rule.id}/status`, {
      status: rule.status === "active" ? "archived" : "active",
    });
    await load();
  } catch (e) {
    actionError.value = e instanceof Error ? e.message : "Ошибка";
  }
}

function describe(rule: Rule): string {
  const p = rule.parameters;
  if (rule.ruleType === "accrual_percent") {
    return `${p.percent}% · округление: ${p.rounding ?? "floor"}${
      p.maxPointsPerPurchase !== undefined ? ` · максимум ${p.maxPointsPerPurchase} б.` : ""
    }`;
  }
  if (rule.ruleType === "redemption_cap") {
    return `не больше ${p.maxPercentOfPurchase}% покупки${
      p.maxPointsPerPurchase !== undefined ? ` · максимум ${p.maxPointsPerPurchase} б.` : ""
    }`;
  }
  return JSON.stringify(p);
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Правила лояльности</h1>
      <p>базовые правила сети: без активного правила начисления баллы не начисляются</p>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>
    <div v-if="actionError" class="error-note">{{ actionError }}</div>

    <table class="list" v-if="rules.length" style="margin-bottom: 28px;">
      <thead>
        <tr><th>Название</th><th>Тип</th><th>Условия</th><th>Статус</th><th></th></tr>
      </thead>
      <tbody>
        <tr v-for="rule in rules" :key="rule.id">
          <td><b>{{ rule.name }}</b><div class="muted" style="font-size: 12px;">версия {{ rule.version }}</div></td>
          <td>{{ typeLabel[rule.ruleType] ?? rule.ruleType }}</td>
          <td class="muted">{{ describe(rule) }}</td>
          <td><span class="chip" :class="rule.status">{{ rule.status === "active" ? "активно" : rule.status === "draft" ? "черновик" : "в архиве" }}</span></td>
          <td>
            <button type="button" class="link" @click="toggle(rule)">
              {{ rule.status === "active" ? "В архив" : "Активировать" }}
            </button>
          </td>
        </tr>
      </tbody>
    </table>
    <div v-else class="empty panel" style="margin-bottom: 28px;">Правил пока нет.</div>

    <form class="panel" style="max-width: 560px;" @submit.prevent="createRule">
      <h2 style="margin-bottom: 12px;">Новое правило</h2>
      <div class="field">
        <label for="r-name">Название</label>
        <input id="r-name" v-model="name" placeholder="Например: Базовые 5%" required />
      </div>
      <div class="field">
        <label for="r-type">Тип</label>
        <select id="r-type" v-model="ruleType">
          <option value="accrual_percent">Процент начисления</option>
          <option value="redemption_cap">Лимит списания (доля покупки)</option>
        </select>
      </div>
      <div class="grid-2" v-if="ruleType === 'accrual_percent'">
        <div class="field">
          <label for="r-percent">Процент</label>
          <input id="r-percent" v-model="percent" inputmode="numeric" />
        </div>
        <div class="field">
          <label for="r-round">Округление</label>
          <select id="r-round" v-model="rounding">
            <option value="floor">вниз</option>
            <option value="round">арифметическое</option>
            <option value="ceil">вверх</option>
          </select>
        </div>
      </div>
      <div class="field" v-else>
        <label for="r-cap">Максимум от суммы покупки, %</label>
        <input id="r-cap" v-model="capPercent" inputmode="numeric" />
      </div>
      <button type="submit" :disabled="busy || !name">Создать и активировать</button>
    </form>
  </AppLayout>
</template>
