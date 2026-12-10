import { defineConfig } from "vite";
import solid from "vite-plugin-solid";

// Dev: Vite serves the app on 5173 and proxies the API to the Bun server on 8788.
// Prod: `vite build` → dist/, `bun server.ts` serves dist/ + /api.
export default defineConfig({
  plugins: [solid()],
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:8788",
    },
  },
  build: {
    target: "esnext",
    outDir: "dist",
  },
});
