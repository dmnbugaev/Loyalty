<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import AppIcon from "../components/AppIcon.vue";
import Drawer from "../components/ui/Drawer.vue";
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

const drawerOpen = ref(false);
const name = ref("");
const ruleType = ref("accrual_percent");
const percent = ref("5");
const rounding = ref("floor");
const capPercent = ref("50");
// tiered_cashback (Loya) fields, rubles in the form — kopecks on the wire
const basePercent = ref("3");
const stepRub = ref("3000");
const stepPercent = ref("1");
const insiderRub = ref("10000");
const bossRub = ref("20000");
const maxPercent = ref("");
const busy = ref(false);

const typeLabel: Record<string, string> = {
  accrual_percent: "процент начисления",
  tiered_cashback: "личный кешбэк «Лоя»",
  redemption_cap: "лимит списания",
  welcome_bonus: "приветственные бонусы",
};

const typeIcon: Record<string, string> = {
  accrual_percent: "trendingUp",
  tiered_cashback: "sliders",
  redemption_cap: "wallet",
  welcome_bonus: "check",
};

// welcome_bonus (ADR 0009)
const welcomePoints = ref("100");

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
    let parameters: Record<string, unknown>;
    if (ruleType.value === "accrual_percent") {
      parameters = { percent: Number(percent.value), rounding: rounding.value };
    } else if (ruleType.value === "tiered_cashback") {
      parameters = {
        basePercent: Number(basePercent.value),
        stepMinor: Math.round(Number(stepRub.value) * 100),
        stepPercent: Number(stepPercent.value),
        tiers: [
          { key: "friend", name: "Друг", thresholdMinor: 0 },
          { key: "insider", name: "Свой", thresholdMinor: Math.round(Number(insiderRub.value) * 100) },
          { key: "boss", name: "Босс", thresholdMinor: Math.round(Number(bossRub.value) * 100) },
        ],
        ...(maxPercent.value ? { maxPercent: Number(maxPercent.value) } : {}),
      };
    } else if (ruleType.value === "welcome_bonus") {
      parameters = { points: Number(welcomePoints.value) };
    } else {
      parameters = { maxPercentOfPurchase: Number(capPercent.value) };
    }
    const created = await api.post<Rule>("/v1/loyalty-rules", {
      name: name.value,
      ruleType: ruleType.value,
      parameters,
    });
    await api.patch(`/v1/loyalty-rules/${created.id}/status`, { status: "active" });
    drawerOpen.value = false;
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
  if (rule.ruleType === "tiered_cashback") {
    const tiers = (p.tiers as { name: string; thresholdMinor: number }[] | undefined) ?? [];
    const tierText = tiers
      .filter((t) => t.thresholdMinor > 0)
      .map((t) => `${t.name} от ${t.thresholdMinor / 100} ₽/мес`)
      .join(" · ");
    return `${p.basePercent}% + ${p.stepPercent}% за каждые ${Number(p.stepMinor) / 100} ₽/мес${
      p.maxPercent !== undefined ? ` · потолок ${p.maxPercent}%` : ""
    }${tierText ? ` · ${tierText}` : ""}`;
  }
  if (rule.ruleType === "redemption_cap") {
    return `не больше ${p.maxPercentOfPurchase}% покупки${
      p.maxPointsPerPurchase !== undefined ? ` · максимум ${p.maxPointsPerPurchase} б.` : ""
    }`;
  }
  if (rule.ruleType === "welcome_bonus") {
    return `+${p.points} баллов новым покупателям при регистрации на кассе или в панели`;
  }
  return JSON.stringify(p);
}
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <div class="titles">
        <h1>Правила лояльности</h1>
        <p>без активного правила начисления баллы не начисляются</p>
      </div>
      <div class="actions">
        <button type="button" @click="drawerOpen = true">
          <AppIcon name="plus" :size="16" />
          Новое правило
        </button>
      </div>
    </div>

    <div v-if="error" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ error }}
    </div>
    <div v-if="actionError" class="error-note" role="alert">
      <AppIcon name="alert" :size="15" />
      {{ actionError }}
    </div>

    <div class="table-wrap" v-if="rules.length">
      <table class="list">
        <thead>
          <tr>
            <th>Название</th>
            <th>Тип</th>
            <th>Условия</th>
            <th>Статус</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="rule in rules" :key="rule.id">
            <td>
              <b>{{ rule.name }}</b>
              <div class="faint" style="font-size: 11.5px;">версия {{ rule.version }}</div>
            </td>
            <td>
              <span style="display: inline-flex; align-items: center; gap: 7px;">
                <AppIcon :name="typeIcon[rule.ruleType] ?? 'sliders'" :size="15" />
                {{ typeLabel[rule.ruleType] ?? rule.ruleType }}
              </span>
            </td>
            <td class="muted">{{ describe(rule) }}</td>
            <td>
              <span class="chip" :class="rule.status">
                {{ rule.status === "active" ? "активно" : rule.status === "draft" ? "черновик" : "в архиве" }}
              </span>
            </td>
            <td style="text-align: right;">
              <button type="button" class="link" @click="toggle(rule)">
                {{ rule.status === "active" ? "В архив" : "Активировать" }}
              </button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-else class="empty panel">
      <span class="empty-icon"><AppIcon name="sliders" :size="20" /></span>
      Правил пока нет. Создайте первое — без него баллы не начисляются
    </div>

    <Drawer
      :open="drawerOpen"
      title="Новое правило"
      subtitle="создаётся и сразу активируется"
      @close="drawerOpen = false"
    >
      <form id="rule-form" @submit.prevent="createRule">
        <div class="field">
          <label for="r-name">Название</label>
          <input id="r-name" v-model="name" placeholder="Например: Базовые 5%" required />
        </div>
        <div class="field">
          <label for="r-type">Тип</label>
          <select id="r-type" v-model="ruleType">
            <option value="accrual_percent">Процент начисления (плоский)</option>
            <option value="tiered_cashback">Личный кешбэк «Лоя» (тиры + шаг)</option>
            <option value="redemption_cap">Лимит списания (доля покупки)</option>
            <option value="welcome_bonus">Приветственные бонусы новым покупателям</option>
          </select>
        </div>
        <div class="grid-2" v-if="ruleType === 'accrual_percent'">
          <div class="field">
            <label for="r-percent">Процент</label>
            <input id="r-percent" v-model="percent" inputmode="numeric" class="num" />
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
        <template v-else-if="ruleType === 'tiered_cashback'">
          <div class="grid-2">
            <div class="field">
              <label for="r-base">Базовый процент (при нуле трат)</label>
              <input id="r-base" v-model="basePercent" inputmode="numeric" class="num" />
            </div>
            <div class="field">
              <label for="r-max">Потолок процента</label>
              <input id="r-max" v-model="maxPercent" inputmode="numeric" placeholder="без потолка" class="num" />
            </div>
          </div>
          <div class="grid-2">
            <div class="field">
              <label for="r-step">Шаг трат за месяц, ₽</label>
              <input id="r-step" v-model="stepRub" inputmode="numeric" class="num" />
            </div>
            <div class="field">
              <label for="r-stepp">+ процентов за каждый шаг</label>
              <input id="r-stepp" v-model="stepPercent" inputmode="numeric" class="num" />
            </div>
          </div>
          <div class="grid-2">
            <div class="field">
              <label for="r-insider">Статус «Свой» от трат, ₽/мес</label>
              <input id="r-insider" v-model="insiderRub" inputmode="numeric" class="num" />
            </div>
            <div class="field">
              <label for="r-boss">Статус «Босс» от трат, ₽/мес</label>
              <input id="r-boss" v-model="bossRub" inputmode="numeric" class="num" />
            </div>
          </div>
          <p class="hint" style="margin: -4px 0 14px;">
            Статус показывается по тратам прошлого месяца и продлевается, пока траты его поддерживают.
            Процент растёт в течение месяца от каждого полного тысячи шага.
          </p>
        </template>
        <div class="field" v-else-if="ruleType === 'welcome_bonus'">
          <label for="r-welcome">Сколько баллов выдавать новому покупателю</label>
          <input id="r-welcome" v-model="welcomePoints" inputmode="numeric" class="num" />
          <p class="hint" style="margin: 6px 0 0;">
            Выдаются один раз при регистрации покупателя кассиром или администратором.
            Импорт из Тейки и вебхуки МойСклад приветственных баллов не выдают (ADR 0009).
          </p>
        </div>
        <div class="field" v-else>
          <label for="r-cap">Максимум от суммы покупки, %</label>
          <input id="r-cap" v-model="capPercent" inputmode="numeric" class="num" />
        </div>
        <div v-if="actionError" class="error-note" role="alert">{{ actionError }}</div>
      </form>
      <template #foot>
        <button type="button" class="ghost" @click="drawerOpen = false">Отмена</button>
        <button type="submit" form="rule-form" :disabled="busy || !name">
          {{ busy ? "Создаём…" : "Создать и активировать" }}
        </button>
      </template>
    </Drawer>
  </AppLayout>
</template>
