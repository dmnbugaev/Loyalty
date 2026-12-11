<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import AppIcon from '../../components/AppIcon.vue';
import { login } from '../../auth.js';

const router = useRouter();
const route = useRoute();
const loginName = ref('');
const password = ref('');
const showPassword = ref(false);
const error = ref('');
const busy = ref(false);

async function submit(): Promise<void> {
  error.value = '';
  busy.value = true;
  try {
    await login(loginName.value.trim(), password.value);
    void router.push((route.query.back as string) ?? '/rmk');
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
          <b>Ло́я · РМК</b>
          <span>рабочее место кассира</span>
        </span>
      </div>

      <div class="login-hero">
        <h2>Продажи, возвраты и регистрация покупателей — на одном экране</h2>
        <p>
          Единый рабочий стол кассира: найдите покупателя по телефону, карте или
          QR-коду, проведите чек с начислением и списанием баллов, оформите
          возврат. Подтверждения списаний покупатели получают кодом в Telegram.
        </p>
        <div class="hero-stats">
          <div class="hs">
            <b>3</b><span>режима: продажа · возврат · регистрация</span>
          </div>
          <div class="hs"><b>QR</b><span>сканирование карты камерой</span></div>
          <div class="hs"><b>2</b><span>сети — ProHook и Бункер</span></div>
        </div>
      </div>

      <div class="login-foot">
        Рабочее место кассира · Замена «Тейки» · 2026
      </div>
    </div>

    <div class="login-form-side">
      <form class="login-card" @submit.prevent="submit">
        <h1>Вход в РМК</h1>
        <p>Учётная запись кассира или менеджера</p>
        <div class="field">
          <label for="rmk-login">Логин</label>
          <input
            id="rmk-login"
            v-model="loginName"
            autocomplete="username"
            required
            autofocus
          />
        </div>
        <div class="field">
          <label for="rmk-password">Пароль</label>
          <div class="password-field">
            <input
              id="rmk-password"
              v-model="password"
              :type="showPassword ? 'text' : 'password'"
              autocomplete="current-password"
              :aria-invalid="Boolean(error)"
              :aria-describedby="error ? 'rmk-login-error' : undefined"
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
        <div v-if="error" id="rmk-login-error" class="error-note" role="alert">
          <AppIcon name="alert" :size="15" />
          {{ error }}
        </div>
        <button type="submit" :disabled="busy">
          {{ busy ? 'Входим…' : 'Войти в РМК' }}
          <AppIcon v-if="!busy" name="chevronRight" :size="16" />
        </button>
      </form>
    </div>
  </div>
</template>
