import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { createApp } from "vue";
import App from "./App.vue";
import { router } from "./router.js";
import "./styles.css";

createApp(App).use(router).mount("#app");
