<script setup lang="ts">
import { onMounted } from "vue";
import { auth, initAuth } from "./auth.js";
import { router } from "./router.js";

onMounted(async () => {
  await initAuth();
  if (!auth.user && router.currentRoute.value.path !== "/login") {
    void router.push("/login");
  }
});
</script>

<template>
  <router-view v-if="auth.ready" />
</template>
