import "@fontsource-variable/golos-text";
import { createApp } from "vue";
import App from "./App.vue";
import { router } from "./router.js";
import "./styles.css";

createApp(App).use(router).mount("#app");
