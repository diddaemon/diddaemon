import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  root: "web",
  plugins: [react()],
  resolve: { alias: { cesr: "cesr-ts" } },
  build: {
    outDir: "dist",
    // Fonts and SVGs stay files under /assets/, never data: URIs.
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: {
        index: fileURLToPath(new URL("./index.html", import.meta.url)),
        landing: fileURLToPath(new URL("./landing/index.html", import.meta.url)),
      },
    },
  },
  server: { proxy: { "/v1": "http://127.0.0.1:8000", "/__test": "http://127.0.0.1:8000" } },
});
