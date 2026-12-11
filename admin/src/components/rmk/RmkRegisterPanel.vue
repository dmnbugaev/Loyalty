<script setup lang="ts">
import { ref } from 'vue';
import AppIcon from '../AppIcon.vue';
import { api } from '../../api.js';
import type { Card } from '../../pages/rmk/types.js';
import { clientName } from '../../pages/rmk/types.js';

/**
 * «Новый клиент» mode of the РМК desktop: cashier-side registration (no SMS
 * code — the cashier confirms the identity in person). After creation the
 * cashier can jump straight into a sale for the new buyer.
 */
const emit = defineEmits<{ sell: [card: Card] }>();

const newPhone = ref('');
const newLastName = ref('');
const newFirstName = ref('');
const creating = ref(false);
const createError = ref('');
const created = ref<Card | null>(null);
const welcome = ref(0);

async function createClient(): Promise<void> {
  createError.value = '';
  creating.value = true;
  created.value = null;
  welcome.value = 0;
  try {
    const result = await api.post<Card>('/v1/members', {
      phone: newPhone.value,
      ...(newFirstName.value.trim()
        ? { firstName: newFirstName.value.trim() }
        : {}),
      ...(newLastName.value.trim()
        ? { lastName: newLastName.value.trim() }
        : {}),
    });
    created.value = await api.get<Card>(`/v1/members/${result.member.id}`);
    welcome.value = created.value.account.balancePoints;
    newPhone.value = '';
    newLastName.value = '';
    newFirstName.value = '';
  } catch (e) {
    createError.value = e instanceof Error ? e.message : 'Ошибка регистрации';
  } finally {
    creating.value = false;
  }
}

function registerMore(): void {
  created.value = null;
  welcome.value = 0;
  createError.value = '';
}

function sellTo(): void {
  if (created.value) emit('sell', created.value);
}
</script>

<template>
  <div class="register">
    <form
      v-if="!created"
      class="panel register-form"
      @submit.prevent="createClient"
    >
      <div class="panel-head">
        <div>
          <h2>Регистрация покупателя</h2>
          <p>личность подтверждает кассир — код по СМС не требуется</p>
        </div>
      </div>
      <div class="grid-2">
        <div class="field">
          <label for="c-last">Фамилия</label>
          <input id="c-last" v-model="newLastName" autocomplete="off" />
        </div>
        <div class="field">
          <label for="c-first">Имя</label>
          <input id="c-first" v-model="newFirstName" autocomplete="off" />
        </div>
      </div>
      <div class="field">
        <label for="c-phone">Телефон</label>
        <input
          id="c-phone"
          v-model="newPhone"
          placeholder="+7 900 000-00-00"
          required
          autofocus
        />
      </div>
      <div v-if="createError" class="error-note" role="alert">
        {{ createError }}
      </div>
      <button
        type="submit"
        class="register-submit"
        :disabled="creating || !newPhone"
      >
        {{ creating ? 'Создаём…' : 'Создать' }}
      </button>
    </form>

    <section
      v-else
      class="panel register-done"
      aria-label="Покупатель зарегистрирован"
    >
      <span class="done-badge" aria-hidden="true"
        ><AppIcon name="check" :size="22"
      /></span>
      <h2>Покупатель зарегистрирован</h2>
      <p class="muted done-who">
        {{ clientName(created) }} ·
        <span class="mono">{{ created.member.phone }}</span>
      </p>
      <div class="balance-hero done-balance">
        {{ created.account.balancePoints.toLocaleString('ru-RU') }}
      </div>
      <p class="muted done-note">
        баллов на счёте
        <template v-if="welcome > 0"
          >— приветственные бонусы начислены</template
        >
      </p>
      <div class="done-actions">
        <button type="button" class="done-sell" @click="sellTo">
          <AppIcon name="wallet" :size="15" />
          Провести продажу
        </button>
        <button type="button" class="ghost" @click="registerMore">
          Зарегистрировать ещё
        </button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.register {
  display: grid;
  gap: 16px;
  width: 100%;
  max-width: 520px;
  margin: 0 auto;
}

.register-submit {
  width: 100%;
  min-height: 44px;
}

.register-done {
  text-align: center;
}

.done-badge {
  display: inline-grid;
  place-items: center;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  background: var(--ok-soft);
  color: var(--ok);
  border: 1px solid var(--separator);
  margin-bottom: 10px;
}

.done-who {
  margin: 6px 0 14px;
  font-size: 13.5px;
}

.done-balance {
  font-size: 34px;
}

.done-note {
  font-size: 13px;
  margin: 2px 0 0;
}

.done-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 18px;
}
.done-sell {
  flex: 1 1 auto;
  min-height: 44px;
}
</style>
