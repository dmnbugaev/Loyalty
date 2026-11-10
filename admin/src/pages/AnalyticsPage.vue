<script setup lang="ts">
import { onMounted, ref } from "vue";
import AppLayout from "../components/AppLayout.vue";
import { api } from "../api.js";

interface Overview {
  range: { from: string; to: string };
  membersTotal: number;
  membersNew: number;
  accrualCount: number;
  accrualPoints: number;
  redemptionCount: number;
  redemptionPoints: number;
  outstandingBalance: number;
  activePromotions: number;
  slots: { max: number; used: number; byTenant: { tenantName: string; active: number; scheduled: number }[] };
}

const overview = ref<Overview | null>(null);
const error = ref("");
const from = ref("");
const to = ref("");

async function load(): Promise<void> {
  error.value = "";
  try {
    const params = new URLSearchParams();
    if (from.value) params.set("from", new Date(from.value).toISOString());
    if (to.value) params.set("to", new Date(to.value).toISOString());
    const query = params.toString() ? `?${params.toString()}` : "";
    overview.value = await api.get<Overview>(`/v1/admin/analytics${query}`);
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Ошибка загрузки";
  }
}

onMounted(load);
</script>

<template>
  <AppLayout>
    <div class="page-head">
      <h1>Аналитика</h1>
      <p v-if="overview">
        период: {{ new Date(overview.range.from).toLocaleDateString("ru-RU") }} —
        {{ new Date(overview.range.to).toLocaleDateString("ru-RU") }}
      </p>
    </div>
    <div v-if="error" class="error-note">{{ error }}</div>

    <div class="filters">
      <label class="muted" for="a-from">с</label>
      <input id="a-from" v-model="from" type="date" @change="load" />
      <label class="muted" for="a-to">по</label>
      <input id="a-to" v-model="to" type="date" @change="load" />
    </div>

    <template v-if="overview">
      <div class="tiles" style="margin-bottom: 24px;">
        <div class="tile">
          <div class="label">Новых покупателей</div>
          <div class="value num">{{ overview.membersNew }}</div>
          <div class="label">всего: {{ overview.membersTotal }}</div>
        </div>
        <div class="tile">
          <div class="label">Начисления</div>
          <div class="value num">+{{ overview.accrualPoints }}</div>
          <div class="label">{{ overview.accrualCount }} операций</div>
        </div>
        <div class="tile">
          <div class="label">Списания</div>
          <div class="value num">−{{ overview.redemptionPoints }}</div>
          <div class="label">{{ overview.redemptionCount }} операций</div>
        </div>
        <div class="tile">
          <div class="label">Остаток на счетах</div>
          <div class="value num">{{ overview.outstandingBalance }}</div>
          <div class="label">бонусные обязательства</div>
        </div>
      </div>

      <div class="panel" v-if="overview.slots.byTenant.length">
        <h2 style="margin-bottom: 12px;">Активные акции по сетям</h2>
        <table class="list">
          <thead>
            <tr><th>Сеть</th><th style="text-align: right;">Активные</th><th style="text-align: right;">Запланированные</th></tr>
          </thead>
          <tbody>
            <tr v-for="tenant in overview.slots.byTenant" :key="tenant.tenantName">
              <td>{{ tenant.tenantName }}</td>
              <td class="num" style="text-align: right; font-weight: 600;">{{ tenant.active }}</td>
              <td class="num muted" style="text-align: right;">{{ tenant.scheduled }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <p class="muted" style="margin-top: 20px; max-width: 720px;">
        Выручка и средний чек здесь не показываются: для их честного расчёта нужны данные обо всех
        продажах, а не только о покупках с начислением баллов.
      </p>
    </template>
  </AppLayout>
</template>
