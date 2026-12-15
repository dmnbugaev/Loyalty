import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";

export default defineConfig({
  plugins: [vue()],
  server: {
    port: 5173,
    proxy: {
      // Local dev usually runs the API on 3000; override when the port is
      // taken or a second instance is up: API_PROXY_TARGET=http://localhost:3210
      "/v1": process.env.API_PROXY_TARGET ?? "http://localhost:3000",
      "/health": process.env.API_PROXY_TARGET ?? "http://localhost:3000",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
