<script setup lang="ts">
import { shallowRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '../components/AppIcon.vue';
import { auth, homePathFor, login } from '../auth.js';

const router = useRouter();
const route = useRoute();
const loginName = shallowRef('');
const password = shallowRef('');
const showPassword = shallowRef(false);
const error = shallowRef('');
const busy = shallowRef(false);

async function submit(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    await login(loginName.value.trim(), password.value);
    // Fallback to the role's home when there is no saved destination; the
    // router guard rejects a saved destination outside the role's scope.
    const fallback = auth.user ? homePathFor(auth.user.role) : '/';
    void router.push((route.query.back as string) ?? fallback);
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Не удалось войти';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="login-wrap">
    <div class="login-side">
      <div class="login-brand">
        <span class="brand-mark" aria-hidden="true">Л</span>
        <span>
          <b>Ло́я</b>
          <span>ProHook · Бункер</span>
        </span>
      </div>

      <div class="login-hero">
        <h2>Бонусная программа двух сетей — в одной панели</h2>
        <p>
          Начисляйте и списывайте баллы, следите за балансами и статусами «Лоя»,
          управляйте акциями и правилами кешбэка. Подтверждения списаний
          покупатели получают кодом в Telegram.
        </p>
        <div class="hero-stats">
          <div class="hs"><b>2</b><span>сети в одной программе</span></div>
          <div class="hs"><b>1</b><span>телефон — участник обеих</span></div>
          <div class="hs"><b>100%</b><span>проводок — с балансом</span></div>
        </div>
      </div>

      <div class="login-foot">Панель сотрудников · Замена «Тейки» · 2026</div>
    </div>

    <div class="login-form-side">
      <form class="login-card" @submit.prevent="submit">
        <h1>Вход в панель</h1>
        <p>Учётная запись сотрудника сети</p>
        <div class="field">
          <label for="login">Логин</label>
          <input
            id="login"
            v-model="loginName"
            autocomplete="username"
            required
          />
        </div>
        <div class="field">
          <label for="password">Пароль</label>
          <div class="password-field">
            <input
              id="password"
              v-model="password"
              :type="showPassword ? 'text' : 'password'"
              autocomplete="current-password"
              :aria-invalid="Boolean(error)"
              :aria-describedby="error ? 'login-error' : undefined"
              required
            />
            <button
              type="button"
              class="password-toggle"
              :aria-label="showPassword ? 'Скрыть пароль' : 'Показать пароль'"
              :aria-pressed="showPassword"
              :title="showPassword ? 'Скрыть пароль' : 'Показать пароль'"
              @click="showPassword = !showPassword"
            >
              <AppIcon :name="showPassword ? 'eyeOff' : 'eye'" :size="20" />
            </button>
          </div>
        </div>
        <div v-if="error" id="login-error" class="error-note" role="alert">
          <AppIcon name="alert" :size="15" />
          {{ error }}
        </div>
        <button type="submit" :disabled="busy">
          {{ busy ? 'Входим…' : 'Войти' }}
          <AppIcon v-if="!busy" name="chevronRight" :size="16" />
        </button>
      </form>
    </div>
  </div>
</template>
