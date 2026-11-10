<script setup lang="ts">
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { login } from "../auth.js";

const router = useRouter();
const route = useRoute();
const loginName = ref("");
const password = ref("");
const error = ref("");
const busy = ref(false);

async function submit(): Promise<void> {
  error.value = "";
  busy.value = true;
  try {
    await login(loginName.value.trim(), password.value);
    void router.push((route.query.back as string) ?? "/");
  } catch (e) {
    error.value = e instanceof Error ? e.message : "Не удалось войти";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div style="min-height: 100vh; display: grid; place-items: center; padding: 20px;">
    <form class="panel" style="width: 380px;" @submit.prevent="submit">
      <h1 style="margin-bottom: 4px;">Панель бонусной программы</h1>
      <p class="muted" style="margin: 0 0 18px;">ProHook &amp; Бункер</p>
      <div class="field">
        <label for="login">Логин</label>
        <input id="login" v-model="loginName" autocomplete="username" required />
      </div>
      <div class="field">
        <label for="password">Пароль</label>
        <input id="password" v-model="password" type="password" autocomplete="current-password" required />
      </div>
      <div v-if="error" class="error-note" role="alert">{{ error }}</div>
      <button type="submit" style="width: 100%" :disabled="busy">
        {{ busy ? "Входим…" : "Войти" }}
      </button>
    </form>
  </div>
</template>
