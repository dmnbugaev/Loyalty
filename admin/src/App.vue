<script setup lang="ts">
import { onMounted } from "vue";
import { auth, initAuth } from "./auth.js";
import { router } from "./router.js";

onMounted(async () => {
  await initAuth();
  const path = router.currentRoute.value.path;
  if (!auth.user && path !== "/login" && path !== "/rmk/login") {
    void router.push("/login");
  }
  // The router guard runs before initAuth() resolves on a full page load,
  // so a signed-in user can land on a login screen — send them to where
  // they aimed (the guard records it in the back query).
  if (auth.user && (path === "/login" || path === "/rmk/login")) {
    const back = router.currentRoute.value.query.back;
    const fallback = path === "/rmk/login" ? "/rmk" : "/";
    void router.push(typeof back === "string" && back.startsWith("/") ? back : fallback);
  }
});
</script>

<template>
  <router-view v-if="auth.ready" />
</template>
