// StageMics screens: the operator app (index.html), the backstage phone page (backstage.html) and the mic
// chart (micchart.html, also hosted on Firebase Hosting), the green room TV, the cast photos phone page (castphotos.html, at /photos) and the backstage
// notes page (backstagenote.html, at /backstageNote).
// Built into app/dist/, which the service serves. `pnpm ui:dev` serves them with hot reload on 1452
// and forwards the API and WebSocket to a running service (pnpm serve).
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const here = import.meta.dirname;
const service = `http://127.0.0.1:${process.env.SOUND_HTTP_PORT ?? 1450}`;

export default defineConfig({
  root: here,
  base: "./",
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1452,
    strictPort: true,
    proxy: { "/api": service, "/photos": service, "/ws": { target: service.replace("http", "ws"), ws: true } },
  },
  build: {
    outDir: path.resolve(here, "../dist"),
    emptyOutDir: true,
    target: "es2022",
    rollupOptions: { input: { index: path.resolve(here, "index.html"), backstage: path.resolve(here, "backstage.html"), micchart: path.resolve(here, "micchart.html"), greenroom: path.resolve(here, "greenroom.html"), castphotos: path.resolve(here, "castphotos.html"), backstagenote: path.resolve(here, "backstagenote.html") } },
  },
});
