<script setup lang="ts">
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import AppIcon from "../../components/AppIcon.vue";
import { login } from "../../auth.js";

const router = useRouter();
const route = useRoute();
const loginName = ref("");
const password = ref("");
const showPassword = ref(false);
const error = ref("");
const busy = ref(false);

async function submit(): Promise<void> {
  error.value = "";
  busy.value = true;
  try {
    await login(loginName.value.trim(), password.value);
    void router.push((route.query.back as string) ?? "/rmk");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Не удалось войти";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="rmk-login">
    <form class="rmk-login-card" @submit.prevent="submit">
      <div class="rmk-brand">
        <span class="brand-mark" aria-hidden="true">Л</span>
        <span><b>Ло́я · РМК</b><span>рабочее место кассира</span></span>
      </div>
      <div class="field">
        <label for="rmk-login">Логин кассира</label>
        <input id="rmk-login" v-model="loginName" autocomplete="username" required autofocus />
      </div>
      <div class="field">
        <label for="rmk-password">Пароль</label>
        <div class="password-field">
          <input
            id="rmk-password"
            v-model="password"
            :type="showPassword ? 'text' : 'password'"
            autocomplete="current-password"
            required
          />
          <button
            type="button"
            class="password-toggle"
            :aria-label="showPassword ? 'Скрыть пароль' : 'Показать пароль'"
            @click="showPassword = !showPassword"
          >
            {{ showPassword ? "Скрыть" : "Показать" }}
          </button>
        </div>
      </div>
      <div v-if="error" class="error-note" role="alert">
        <AppIcon name="alert" :size="15" />
        {{ error }}
      </div>
      <button type="submit" :disabled="busy" style="width: 100%;">
        {{ busy ? "Входим…" : "Войти в РМК" }}
      </button>
      <p class="faint" style="text-align: center; font-size: 12px; margin: 10px 0 0;">
        Продажи · Возвраты · Регистрация покупателей
      </p>
    </form>
  </div>
</template>
